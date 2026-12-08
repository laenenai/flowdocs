import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The SPA is served behind the Go BFF in every environment that matters:
// it talks to the BFF with same-origin /bff/* and /api/* paths, so the dev
// server just forwards those prefixes to the BFF on localhost:8088.
// /.well-known rides the same proxy so OIDC-style discovery traffic from
// browser debugging reaches the BFF too.
const bffOrigin = 'http://localhost:8088';

const bffProxy = { target: bffOrigin, changeOrigin: true };

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': bffProxy,
      '/bff': bffProxy,
      '/.well-known': bffProxy,
    },
  },
});
