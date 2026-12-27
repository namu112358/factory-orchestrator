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
          // 人ごとの起動の口の値（Issue #128）。`ROUTINE_FIRE_PORTS_` で始まる値を env から全部読めることを確かめる
          // （test/worker/fire-ports.test.ts）。作り物のログイン名・URL・トークン
          ROUTINE_FIRE_PORTS_ENV_PROBE: JSON.stringify([
            { url: "https://probe.invalid/fire", token: "test-probe-token" },
          ]),
          GITHUB_REPOSITORY: "test-owner/test-repo",
          GITHUB_API_URL: "https://github.invalid",
        },
        // マイグレーションの前の行が、当てた後も読めることを確かめる、空の D1（test/worker/repositories.test.ts。Issue #135）
        d1Databases: ["MIGRATION_DB"],
      },
    })),
  ],
  test: {
    include: ["test/worker/**/*.test.ts"],
    setupFiles: ["./test/worker/setup.ts"],
    // CI の flaky-tests のジョブが Trunk に送る結果。テストの出したログは、送る先を増やさないように入れない。
    // reporters を書くと既定が消えるので、CI の既定の 2 つも並べる
    reporters:
      process.env.GITHUB_ACTIONS === "true"
        ? [
            "default",
            "github-actions",
            [
              "junit",
              {
                outputFile: "test-results/worker.xml",
                addFileAttribute: true,
                includeConsoleOutput: false,
              },
            ],
          ]
        : ["default"],
    // pnpm run test:coverage（CI）が SonarQube Cloud に送るカバレッジ。Workers の実行環境では v8 が使えないので istanbul。
    // coverage/ を消してから書くので、node:test の分（coverage/node.lcov）は後で足す
    coverage: {
      provider: "istanbul",
      include: ["src/**"],
      reporter: ["lcovonly"],
      reportsDirectory: "coverage",
    },
  },
});
