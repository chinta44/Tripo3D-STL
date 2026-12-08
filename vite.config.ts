import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, Plugin } from 'vite';
import { handleProxyModelRequest } from './src/lib/proxyCore';

/**
 * Dev-server stand-in for the /api/proxy-model Vercel function.
 * The actual proxy logic is shared with production via src/lib/proxyCore.ts
 * (host allowlist, timeout, size cap, Tripo/Hi3D extraction).
 */
const tripoProxyPlugin = (): Plugin => ({
  name: 'tripo-proxy-plugin',
  configureServer(server) {
    server.middlewares.use('/api/proxy-model', async (req, res) => {
      // Handle CORS preflight
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', '*');

      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      const parsed = new URL(req.url || '', 'http://localhost');
      const targetUrl = parsed.searchParams.get('url') || '';

      const result = await handleProxyModelRequest(targetUrl, {
        range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
        resolveOnly: parsed.searchParams.get('resolve') === '1',
      });
      res.statusCode = result.status;
      res.setHeader('Content-Type', result.contentType);
      for (const [name, value] of Object.entries(result.headers || {})) {
        res.setHeader(name, value);
      }
      if (typeof result.body !== 'string') {
        res.setHeader('Content-Length', result.body.byteLength.toString());
      }
      res.end(result.body);
    });
  }
});

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), tripoProxyPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
