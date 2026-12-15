import { join } from "node:path";

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      // Cloudflare に接続しない（手元で模した Durable Object・D1・Queues だけを使う）
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // テストの前に当てる D1 のマイグレーション（test/worker/setup.ts）
          TEST_MIGRATIONS: await readD1Migrations(join(import.meta.dirname, "migrations")),
          // テストだけで使う値。本物の秘密の値ではない
          GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
          SIGNAL_KEY: "test-signal-key",
          STATE_READ_KEY: "test-state-read-key",
        },
      },
    })),
  ],
  test: {
    include: ["test/worker/**/*.test.ts"],
    setupFiles: ["./test/worker/setup.ts"],
  },
});
