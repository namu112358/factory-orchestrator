import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** 配りは、値を差し込んだ設定（scripts/render-console-config.ts が作る）で組み立てる */
const configPath = process.env.CONSOLE_CONFIG ?? "wrangler.console.jsonc";

export default defineConfig({
  root: import.meta.dirname,
  resolve: { tsconfigPaths: true },
  plugins: [
    cloudflare({ configPath: `../${configPath}`, viteEnvironment: { name: "ssr" } }),
    tailwindcss(),
    // 既定の頭書きは、検査をその場で黙らせる注釈（AGENTS.md の決まりで使わない）
    tanstackStart({ router: { routeTreeFileHeader: [] } }),
    viteReact(),
  ],
});
