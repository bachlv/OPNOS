import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "third-party-notices",
      apply: "build",
      async generateBundle() {
        const noticesPath = path.resolve(__dirname, "../THIRD_PARTY_NOTICES.md");
        // Server releases publish content-hashed files from the assets directory.
        this.emitFile({
          type: "asset",
          name: "THIRD_PARTY_NOTICES.md",
          source: await readFile(noticesPath),
        });
      },
    },
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8090",
        changeOrigin: true,
      },
      "/ws": {
        target: "ws://127.0.0.1:8090",
        ws: true,
      },
    },
  },
});
