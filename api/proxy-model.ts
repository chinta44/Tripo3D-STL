// NOTE: the explicit ".js" extension is required. package.json has
// "type": "module", so the compiled function runs as native ESM on Vercel
// and Node refuses extensionless relative imports (ERR_MODULE_NOT_FOUND),
// which crashed every invocation with FUNCTION_INVOCATION_FAILED.
import { handleProxyModelRequest } from '../src/lib/proxyCore.js';

/**
 * Vercel serverless function for /api/proxy-model.
 * All proxy logic (host allowlist, timeout, size cap, Tripo/Hi3D/Meshy
 * extraction) lives in src/lib/proxyCore.ts and is shared with the Vite
 * dev server.
 */
export default async function handler(req: any, res: any) {
  // Enable CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  try {
    const targetUrl = req.query?.url || '';
    const result = await handleProxyModelRequest(targetUrl, {
      range: typeof req.headers?.range === 'string' ? req.headers.range : undefined,
      resolveOnly: req.query?.resolve === '1',
    });

    res.status(result.status);
    res.setHeader('Content-Type', result.contentType);
    for (const [name, value] of Object.entries(result.headers || {})) {
      res.setHeader(name, value);
    }
    if (typeof result.body === 'string') {
      res.end(result.body);
    } else {
      res.setHeader('Content-Length', result.body.byteLength.toString());
      res.end(Buffer.from(result.body));
    }
  } catch (err: any) {
    // Never let an unexpected throw become an opaque platform 500 page;
    // return the reason as JSON so the client can show it.
    res.status(500);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: `プロキシ関数でエラーが発生しました: ${err?.message || err}` }));
  }
}
