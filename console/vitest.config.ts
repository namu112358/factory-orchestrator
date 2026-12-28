import { join } from "node:path";

import viteReact from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

const root = join(import.meta.dirname, "..");

/** 画面のテスト（test/console/）。Worker の実行環境には DOM が無いので、vitest.config.ts とは分けて jsdom で流す */
export default defineConfig({
  root,
  resolve: { alias: { "@": join(import.meta.dirname, "src") } },
  plugins: [viteReact()],
  test: {
    include: ["test/console/**/*.test.tsx"],
    environment: "jsdom",
    environmentOptions: { jsdom: { url: "https://console.example/" } },
    // CI の check-node のジョブから Mergify Test Engine に送る（手元では何もしない）
    reporters: [...configDefaults.reporters, "@mergifyio/vitest"],
    coverage: {
      provider: "istanbul",
      include: ["console/src/**"],
      exclude: ["console/src/routeTree.gen.ts", "console/src/server.ts"],
      reporter: ["lcovonly"],
      reportsDirectory: "coverage/console",
    },
  },
});
