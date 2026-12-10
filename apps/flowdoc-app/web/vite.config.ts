import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The SPA is served behind the Go BFF in every environment that matters:
// it talks to the BFF with same-origin /bff/* and /api/* paths, so the dev
// server forwards those prefixes to BFF_ORIGIN (localhost:8088 by default).
// /.well-known rides the same proxy so OIDC-style discovery traffic from
// browser debugging reaches the BFF too.
const bffOrigin = process.env.BFF_ORIGIN ?? 'http://localhost:8088';
const webPort = Number(process.env.WEB_PORT ?? 5173);

const bffProxy = { target: bffOrigin, changeOrigin: true };

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    // Workspace packages are rebuilt in place by the package scripts; a
    // pre-bundled copy would keep serving stale code (and stale viewer
    // behaviour) until the cache was cleared by hand.
    exclude: ['pdfium-wasm', 'flowdoc', 'flowdoc-pdf'],
  },
  server: {
    port: webPort,
    strictPort: true,
    proxy: {
      '/api': bffProxy,
      '/bff': bffProxy,
      '/.well-known': bffProxy,
    },
  },
});
