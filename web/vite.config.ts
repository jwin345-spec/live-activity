/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const serverUrl = env.LIVE_ACTIVITY_SERVER ?? 'http://127.0.0.1:8787';

  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      // Same origin in development: Vite forwards the WebSocket upgrade to the activity server.
      proxy: {
        '/ws': { target: serverUrl, ws: true, changeOrigin: true },
        '/healthz': { target: serverUrl, changeOrigin: true },
      },
    },
    build: {
      sourcemap: true,
      target: 'es2022',
    },
    test: {
      name: 'web',
      environment: 'jsdom',
      include: ['test/**/*.test.{ts,tsx}'],
      setupFiles: ['./test/setup.ts'],
      restoreMocks: true,
    },
  };
});
