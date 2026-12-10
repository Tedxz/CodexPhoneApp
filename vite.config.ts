import { defineConfig } from 'vite';
export default defineConfig({
  root: 'web',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/'))
            return 'vendor-react';
          return 'vendor-markdown';
        },
      },
    },
  },
  server: { port: 5173, proxy: { '^/api/': { target: 'http://127.0.0.1:8787', ws: true } } },
});
