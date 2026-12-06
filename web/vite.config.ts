import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';

// The Rust server (Axum + socketioxide). In development Vite serves the client
// and forwards API and realtime traffic here; in production the binary serves both.
const SERVER = 'http://localhost:3000';

// Repository root: web/ reads shared files from it, notably
// fixtures/sync-vectors.json (TDD §3.6), which the sync tests import.
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: SERVER, changeOrigin: true },
      '/socket.io': { target: SERVER, changeOrigin: true, ws: true },
    },
    fs: {
      allow: [repoRoot],
    },
  },
  build: {
    // rust-embed bakes this directory into the server binary (task A5).
    outDir: 'dist',
    emptyOutDir: true,
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'node',
  },
});
