import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';

const bridge = `http://127.0.0.1:${process.env.TETHER_PORT ?? 8787}`;

export default defineConfig({
  plugins: [preact()],
  server: {
    // Reachable from the phone over the tailnet during development (http only: no PWA install).
    host: true,
    port: 5173,
    proxy: {
      '/ws': { target: bridge, ws: true },
      '/media': { target: bridge },
      '/screenshots': { target: bridge },
      '/res': { target: bridge },
      '/bug-report': { target: bridge },
    },
  },
  build: { target: 'es2022', sourcemap: true },
});
