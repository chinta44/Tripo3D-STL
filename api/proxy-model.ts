import { handleProxyModelRequest } from '../src/lib/proxyCore';

/**
 * Vercel serverless function for /api/proxy-model.
 * All proxy logic (host allowlist, timeout, size cap, Tripo/Hi3D extraction)
 * lives in src/lib/proxyCore.ts and is shared with the Vite dev server.
 */
export default async function handler(req: any, res: any) {
  // Enable CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const targetUrl = req.query?.url || '';
  const result = await handleProxyModelRequest(targetUrl);

  res.status(result.status);
  res.setHeader('Content-Type', result.contentType);
  if (typeof result.body === 'string') {
    res.end(result.body);
  } else {
    res.setHeader('Content-Length', result.body.byteLength.toString());
    res.end(Buffer.from(result.body));
  }
}
