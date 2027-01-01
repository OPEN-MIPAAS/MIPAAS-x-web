import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// Tauri expects a fixed dev port and must not open a browser.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  return {
    plugins: [react()],
    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      host: 'localhost',
      proxy: {
        '/api': {
          target: env.VITE_MIPAAS_SERVER_URL || 'http://127.0.0.1:8080',
          changeOrigin: true,
        },
      },
    },
    envPrefix: ['VITE_'],
    build: {
      target: 'es2022',
      sourcemap: false,
    },
  };
});
