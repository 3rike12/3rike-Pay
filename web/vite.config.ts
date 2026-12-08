import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

function payRouteDevRewrites(): Plugin {
  return {
    name: "pay-route-dev-rewrites",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = req.url || "/";
        const queryAt = url.indexOf("?");
        const pathname = queryAt < 0 ? url : url.slice(0, queryAt);
        const query = queryAt < 0 ? "" : url.slice(queryAt);

        if (pathname === "/pay") req.url = `/pay-home.html${query}`;
        else if (pathname === "/pay/favicon.png") req.url = `/mark.png${query}`;
        else if (/^\/pay\/[^/]+$/.test(pathname)) req.url = `/pay.html${query}`;
        else if (/^\/verify\/[^/]+$/.test(pathname)) req.url = `/verify.html${query}`;
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), payRouteDevRewrites()],
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:3000",
      "/webhook": "http://localhost:3000",
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    // Do not gzip every chunk just to print its size: with the wallet libraries that is real build time.
    reportCompressedSize: false,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        pay: fileURLToPath(new URL("./pay.html", import.meta.url)),
        verify: fileURLToPath(new URL("./verify.html", import.meta.url)),
      },
    },
  },
});
