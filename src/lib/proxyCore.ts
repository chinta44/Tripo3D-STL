/**
 * Shared core of the /api/proxy-model endpoint.
 *
 * Used by both the Vercel serverless function (api/proxy-model.ts) and the
 * Vite dev-server middleware (vite.config.ts) so the production and
 * development proxies behave identically and are maintained in one place.
 *
 * Safety rails:
 * - Upstream hosts are restricted to an allowlist of 3D-model related
 *   domains (prevents the endpoint from being used as an open proxy / SSRF).
 * - Every upstream fetch has a timeout.
 * - Response bodies are read with a hard size cap.
 */

export interface ProxyResult {
  status: number;
  /** 'application/json' for errors, 'model/gltf-binary' for model data. */
  contentType: string;
  body: string | Uint8Array;
  /** Extra response headers to pass through (e.g. Content-Range). */
  headers?: Record<string, string>;
}

export interface ProxyOptions {
  /** HTTP Range header value to forward upstream (chunked relay). */
  range?: string;
  /** Resolve the model URL only and return it as JSON (no body relay). */
  resolveOnly?: boolean;
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

/** Hosts the proxy is allowed to fetch from (exact host or any subdomain). */
const ALLOWED_HOST_SUFFIXES = [
  'tripo3d.com', // Tripo CDN (tripo-data.rg1.data.tripo3d.com etc.)
  'hi3d.ai', // Hi3D pages & assets
  'meshy.ai', // Meshy assets (assets.meshy.ai)
  'zaohaowu.net', // Hi3D asset CDN
  'googleapis.com', // storage.googleapis.com (Tripo/Meshy asset storage)
  'githubusercontent.com', // raw.githubusercontent.com (user-hosted models)
];

const FETCH_TIMEOUT_MS = 30_000;
const MAX_MODEL_BYTES = 200 * 1024 * 1024; // 200MB hard cap for model bodies
const MAX_HTML_BYTES = 5 * 1024 * 1024; // 5MB cap for HTML pages we scan

function isAllowedUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function jsonError(status: number, message: string): ProxyResult {
  return { status, contentType: 'application/json', body: JSON.stringify({ error: message }) };
}

function modelOk(bytes: Uint8Array, status = 200, headers?: Record<string, string>): ProxyResult {
  return { status, contentType: 'model/gltf-binary', body: bytes, headers };
}

/** Pass through Content-Range when the upstream honored a Range request. */
function rangeHeaders(response: Response): Record<string, string> | undefined {
  const contentRange = response.headers.get('content-range');
  return contentRange ? { 'Content-Range': contentRange } : undefined;
}

/** Read a response body with a hard byte cap; throws when the cap is exceeded. */
async function readBodyCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    throw new Error(`上流のファイルサイズが上限（${Math.round(maxBytes / 1024 / 1024)}MB）を超えています。`);
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error('上流のファイルサイズが上限を超えています。');
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`上流のファイルサイズが上限（${Math.round(maxBytes / 1024 / 1024)}MB）を超えています。`);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface FetchedUpstream {
  response: Response;
  bytes: Uint8Array;
}

/** Fetch an allowlisted URL with timeout + size cap. Throws on any failure. */
async function fetchUpstream(url: string, maxBytes: number, range?: string): Promise<FetchedUpstream> {
  if (!isAllowedUrl(url)) {
    throw new Error('許可されていないドメインのURLです。Tripo3D / Hi3D / Meshy など対応サイトのURLを貼り付けてください。');
  }
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: '*/*', ...(range ? { Range: range } : {}) },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`上流サーバーエラー (HTTP ${response.status}): アクセスできないか、リンクの有効期限が切れています。`);
  }
  const bytes = await readBodyCapped(response, maxBytes);
  return { response, bytes };
}

/** Extract the task UUID from a Meshy model page URL, or null. */
function extractMeshyTaskId(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'meshy.ai' && !host.endsWith('.meshy.ai')) return null;
  if (host.startsWith('assets.') || host.startsWith('api.') || host.startsWith('cdn.')) return null;
  const match = parsed.pathname.match(
    /\/3d-models\/[^/]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i
  );
  return match ? match[1] : null;
}

/**
 * Resolve the signed GLB URL for a public Meshy model via the public task
 * API (no auth). Returns null when the model is not public or has no GLB.
 */
async function fetchMeshyPublicGlbUrl(taskId: string): Promise<string | null> {
  const apiUrl = `https://api.meshy.ai/web/public/tasks/${taskId}`;
  const { bytes } = await fetchUpstream(apiUrl, MAX_HTML_BYTES);
  const text = new TextDecoder().decode(bytes);
  try {
    const json = JSON.parse(text);
    const modelUrl = json?.result?.result?.modelUrl;
    if (typeof modelUrl === 'string' && /\.glb(\?|$)/i.test(modelUrl)) return modelUrl;
  } catch {
    // Fall through to regex extraction below.
  }
  const match = text.match(/https?:\/\/[^"'\s<>\\]+\.glb(?:\?[^"'\s<>\\]*)?/i);
  return match ? match[0].replace(/&amp;/g, '&') : null;
}

/**
 * Handle one proxy request. `targetUrl` is the raw user-supplied URL.
 * Never throws; failures are returned as JSON error results.
 */
export async function handleProxyModelRequest(targetUrl: string, options: ProxyOptions = {}): Promise<ProxyResult> {
  try {
    if (!targetUrl) {
      return jsonError(400, 'Target URL parameter is required');
    }

    if (!isAllowedUrl(targetUrl)) {
      return jsonError(
        403,
        '許可されていないドメインのURLです。Tripo3D（tripo3d.com）/ Hi3D（hi3d.ai）/ Meshy（meshy.ai）など対応サイトのURLを貼り付けてください。'
      );
    }

    // Check if user accidentally pasted a CSS or JS asset
    if (targetUrl.match(/\.(css|js)(\?|$)/i)) {
      return jsonError(
        400,
        '貼り付けられたURLは3Dモデルではなく『CSS（ウェブサイトのデザイン装飾ファイル）』です！ブラウザのアドレスバーにあるWebページのURL（https://www.hi3d.ai/...）をそのまま貼り付けてください。'
      );
    }

    // Attempt to auto-derive the actual Tripo GLB URL from the studio task UUID if WebP
    if (targetUrl.match(/\.(webp|png|jpg|jpeg)(\?|$)/i)) {
      const tripoMatch = targetUrl.match(/tripo-studio\/([^\/]+)\/([a-f0-9\-]+)\//i);
      if (tripoMatch) {
        const date = tripoMatch[1];
        const uuid = tripoMatch[2];
        const queryParams = targetUrl.includes('?') ? targetUrl.slice(targetUrl.indexOf('?')) : '';

        const candidateUrls = [
          `https://tripo-data.rg1.data.tripo3d.com/tripo-studio/${date}/${uuid}/tripo_pbr_model_${uuid}_meshopt.glb${queryParams}`,
          `https://tripo-data.rg1.data.tripo3d.com/tripo-studio/${date}/${uuid}/tripo_base_model_${uuid}_meshopt.glb${queryParams}`,
          `https://tripo-data.rg1.data.tripo3d.com/tripo-studio/${date}/${uuid}/tripo_draft_model_${uuid}_meshopt.glb${queryParams}`,
        ];

        for (const candUrl of candidateUrls) {
          try {
            const { bytes } = await fetchUpstream(candUrl, MAX_MODEL_BYTES);
            return modelOk(bytes);
          } catch {
            // Continue to next candidate
          }
        }
      }

      return jsonError(
        400,
        '貼り付けられたURLは3Dモデル（.glb）ではなく、サムネイル画像（.webp / 画像データ）です！Tripo3Dの3Dモデル本体（..._meshopt.glb）のURLを貼り付けてください。'
      );
    }

    // Dedicated support for Meshy model pages (meshy.ai/.../3d-models/<slug>-<taskId>).
    // The page itself is behind a Cloudflare bot challenge (HTTP 403 from
    // datacenter IPs), so resolve the GLB through Meshy's public task API,
    // which returns a signed assets.meshy.ai model.glb URL for public models.
    const meshyTaskId = extractMeshyTaskId(targetUrl);
    if (meshyTaskId) {
      const glbUrl = await fetchMeshyPublicGlbUrl(meshyTaskId).catch(() => null);
      if (glbUrl) {
        if (options.resolveOnly) {
          return {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ modelUrl: glbUrl }),
          };
        }
        const { response: modelResponse, bytes: modelBytes } = await fetchUpstream(
          glbUrl,
          MAX_MODEL_BYTES,
          options.range
        );
        return modelOk(modelBytes, modelResponse.status, rangeHeaders(modelResponse));
      }
      return jsonError(
        422,
        'Meshyの公開モデル情報を取得できませんでした。非公開モデルやログインが必要なモデルの場合は、Meshyの画面で「ワンクリック抽出ブックマーク」をお試しください。'
      );
    }

    // Fetch upstream resource
    const { response, bytes } = await fetchUpstream(targetUrl, MAX_MODEL_BYTES, options.range);
    const contentType = response.headers.get('content-type') || '';

    // If upstream returned an HTML page (like Hi3D, Tripo, or Meshy share page)
    if (contentType.includes('text/html')) {
      const htmlText = new TextDecoder().decode(bytes.slice(0, MAX_HTML_BYTES));

      // 1. Dedicated support for Hi3D (hi3d.ai)
      if (targetUrl.includes('hi3d.ai') || htmlText.includes('hi3d.ai') || htmlText.includes('__NUXT_DATA__')) {
        const nuxtMatch = htmlText.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
        if (nuxtMatch) {
          try {
            const arr = JSON.parse(nuxtMatch[1]);
            const smallGlb = arr.find(
              (item: any) => typeof item === 'string' && item.startsWith('http') && item.includes('SMALL0.glb')
            );
            const fullGlb = arr.find(
              (item: any) => typeof item === 'string' && item.startsWith('http') && item.includes('.glb')
            );
            const hi3dModelUrl = smallGlb || fullGlb;
            if (hi3dModelUrl) {
              const { bytes: modelBytes } = await fetchUpstream(hi3dModelUrl, MAX_MODEL_BYTES);
              return modelOk(modelBytes);
            }
          } catch (e) {
            console.warn('Hi3D Nuxt parsing error:', e);
          }
        }
      }

      // 2. Look for embedded 3D model URLs in HTML
      const glbMatches =
        htmlText.match(/https?:\/\/[^"'\s<>]+\.(?:glb|gltf)(?:\?[^"'\s<>]*)?/gi) ||
        htmlText.match(/https?:\/\/[^"'\s<>]*tripo-data[^"'\s<>]+/gi) ||
        htmlText.match(/https?:\/\/[^"'\s<>]*assets\.meshy\.ai[^"'\s<>]+/gi) ||
        htmlText.match(/https?:\/\/[^"'\s<>]*zaohaowu\.net[^"'\s<>]+/gi);

      if (glbMatches && glbMatches.length > 0) {
        const resolvedModelUrl = glbMatches[0].replace(/&amp;/g, '&');
        const { bytes: modelBytes } = await fetchUpstream(resolvedModelUrl, MAX_MODEL_BYTES);
        return modelOk(modelBytes);
      }

      return jsonError(
        422,
        '入力されたURLはWebページ画面（HTML）であり、3Dモデル本体データが含まれていませんでした。ログインが必要なプライベート画面の場合は、下の「ワンクリック抽出ブックマーク」をお試しください！'
      );
    }

    return modelOk(bytes, response.status, rangeHeaders(response));
  } catch (err: any) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return jsonError(504, '上流サーバーへの接続がタイムアウトしました。時間をおいて再試行してください。');
    }
    return jsonError(500, `プロキシ処理でエラーが発生しました: ${err?.message || 'Proxy server error'}`);
  }
}
