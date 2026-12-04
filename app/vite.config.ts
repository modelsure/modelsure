/// <reference types="vitest/config" />
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const fixtures = fileURLToPath(new URL('../fixtures', import.meta.url));
const brand = fileURLToPath(new URL('../brand', import.meta.url));
// `VITE_DATA=http pnpm dev` talks to a running `modelsure serve`; this is where it listens.
const api = process.env.MODELSURE_URL ?? 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@fixtures': fixtures, '@brand': brand },
  },
  server: {
    port: 5173,
    strictPort: true,
    fs: { allow: ['..'] },
    proxy: {
      '/api': { target: api, changeOrigin: true },
      '/healthz': { target: api, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    // fleet-cost.json and watch-release.json are about 1 MB each and load lazily, one per scenario.
    chunkSizeWarningLimit: 1600,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
