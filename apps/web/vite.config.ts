import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);

// Excalidraw 0.18.x ships its stylesheet through a *conditional* export
// (`development` / `production`) with no `default` fallback. Vite's CSS
// subpath resolver does not match those conditions, so the bare import
// `@excalidraw/excalidraw/index.css` fails to resolve ("Does the file
// exist?"). We map that subpath to the concrete dist file so the editor
// styles load reliably in both dev and build.
function resolveExcalidrawCss(): string | undefined {
  try {
    const entry = require.resolve('@excalidraw/excalidraw');
    const distDir = entry.replace(/dist\/(?:prod|dev)\/index\.js$/, 'dist');
    // Prefer dev, fall back to prod — works regardless of build vs serve.
    for (const variant of ['dev', 'prod']) {
      const cssPath = path.join(distDir, variant, 'index.css');
      if (fs.existsSync(cssPath)) return cssPath;
    }
  } catch {
    /* package not installed — nothing to alias */
  }
  return undefined;
}

export default defineConfig(() => {
  const excalidrawCss = resolveExcalidrawCss();
  const alias: Record<string, string> = excalidrawCss
    ? { '@excalidraw/excalidraw/index.css': excalidrawCss }
    : {};
  return {
    plugins: [react()],
    resolve: {
      alias
    },
    server: {
      port: 5173,
      host: '0.0.0.0',
      proxy: {
        '/api': { target: 'http://127.0.0.1:39280', changeOrigin: true },
        '/health': { target: 'http://127.0.0.1:39280', changeOrigin: true },
        '/mcp': { target: 'http://127.0.0.1:39280', changeOrigin: true },
        '/caldav': { target: 'http://127.0.0.1:39280', changeOrigin: true }
      }
    },
    // `vite preview` (production build) does NOT inherit `server.proxy`, so we
    // mirror it here. Without this the built web app can't reach the API.
    preview: {
      port: 4173,
      host: '0.0.0.0',
      proxy: {
        '/api': { target: 'http://127.0.0.1:39280', changeOrigin: true },
        '/health': { target: 'http://127.0.0.1:39280', changeOrigin: true },
        '/mcp': { target: 'http://127.0.0.1:39280', changeOrigin: true },
        '/caldav': { target: 'http://127.0.0.1:39280', changeOrigin: true }
      }
    },
    build: {
      // Phase J (S8): split stable vendor libs into separate chunks so app
      // code changes don't invalidate the cached vendor bundle, and the main
      // entry stays under the 500KB minified warning threshold.
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return;
            if (id.includes('@excalidraw')) return 'excalidraw-vendor';
            if (id.includes('mermaid')) return 'mermaid-vendor';
            if (id.includes('katex')) return 'katex-vendor';
            if (id.includes('pinyin-pro')) return 'pinyin-vendor';
            if (id.includes('@tiptap') || id.includes('prosemirror')) return 'tiptap-vendor';
            if (id.includes('@dnd-kit')) return 'dnd-vendor';
            if (id.includes('react-router') || id.includes('/react/') || id.includes('/react-dom/')) return 'react-vendor';
            if (id.includes('@tanstack')) return 'tanstack-vendor';
          }
        }
      }
    }
  };
});
