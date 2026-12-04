import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `npm run e2e` starts the web app on a dedicated port and points the dev
// proxy at its isolated API server. Normal development keeps the defaults.
const apiProxyTarget =
  process.env.VITE_API_PROXY_TARGET?.trim() || 'http://localhost:3000';
const webPort = Number(process.env.WEB_PORT ?? 5173);

export default defineConfig({
  plugins: [react()],
  server: {
    port: webPort,
    strictPort: process.env.WEB_PORT !== undefined,
    proxy: {
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
      },
    },
  },
});
