import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:7420",
        changeOrigin: true,
      },
      "/health": {
        target: "http://127.0.0.1:7420",
        changeOrigin: true,
      },
      "/ws": {
        target: "ws://127.0.0.1:7420",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
