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
          ROUTINE_FIRE_TOKEN: "test-routine-fire-token",
          ROUTINE_CLAIM_KEY: "test-routine-claim-key",
          GITHUB_WRITE_TOKEN: "test-github-write-token",
          // 外へ出ないよう、届かない名前に向ける（テストは偽の /fire・偽の GitHub を渡す）
          ROUTINE_FIRE_URL: "https://fire.invalid/v1/claude_code/routines/trig_test/fire",
          WORKER_PUBLIC_URL: "https://worker.example",
          GITHUB_REPOSITORY: "test-owner/test-repo",
          GITHUB_API_URL: "https://github.invalid",
        },
      },
    })),
  ],
  test: {
    include: ["test/worker/**/*.test.ts"],
    setupFiles: ["./test/worker/setup.ts"],
  },
});
