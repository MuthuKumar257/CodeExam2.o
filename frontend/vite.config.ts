import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';

const configDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, configDir, '');

  const apiTarget =
    env.VITE_API_URL || 'http://127.0.0.1:5000';

  return {
    plugins: [react(), tailwindcss()],

    base: '/',

    resolve: {
      alias: {
        '@': configDir,
      },
    },

    server: {
      host: '0.0.0.0',
      port: 5173,

      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
        },

        '/socket.io': {
          target: env.VITE_SOCKET_URL || apiTarget,
          ws: true,
          changeOrigin: true,
        },
      },

      hmr: env.DISABLE_HMR !== 'true',
      watch: env.DISABLE_HMR === 'true' ? null : {},
    },

    build: {
      outDir: 'dist',
      assetsDir: 'assets',
      emptyOutDir: true,
      sourcemap: false,
    },
  };
});