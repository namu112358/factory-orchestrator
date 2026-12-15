# poc-routines-metrics-20261215

Routine の中で、Claude Code のフックが呼ばれるかを確かめる試し用のリポジトリです。

- フックの設定は `.claude/settings.json`、呼ばれるスクリプトは `.claude/hooks/probe.mjs` にあります。
- フックが呼ばれるたびに、時刻とフックの名前が Issue #1 のコメントに 1 行ずつ付きます。道具を使った後のフック（PostToolUse）だけは、コンテナの中の `/tmp/probe.log` にだけ残します。

## Cloudflare 基盤の PoC

Issue の番（だれの番か）と期限を、Cloudflare（Worker・Durable Object・Queues・D1）に持てるかを確かめる PoC の土台です。計画は Issue #2（Epic）にあります。エージェント向けの決まりは `AGENTS.md` にあります。

### 置き場

| 場所                    | 置くもの                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `wrangler.jsonc`        | Worker・Durable Object（SQLite）・Queues・D1・Cron の設定                                                                      |
| `src/index.ts`          | Worker の入り口。今は `GET /health` に 200 を返すだけ。指揮の Durable Object（`Director`）の中身はまだ無い                     |
| `src/core/`             | 番の移り（`turn.ts`）・期限切れ（`deadline.ts`）・空きの枠の関門（`gate.ts`）を決める関数。Cloudflare にも GitHub にも触らない |
| `test/core/*.test.ts`   | `src/core/` のテスト。Node の `node:test` で動かし、依存を使わない                                                             |
| `test/worker/*.test.ts` | Worker のテスト。Vitest で、Worker の実行環境（workerd）の中で動かす                                                           |
| `migrations/`           | D1 のマイグレーション（使う Issue で足す）                                                                                     |

### コマンド

Node.js 22.19 以上で動かします。

```bash
npm ci
```

| コマンド               | すること                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| `npm run typecheck`    | 型チェック。先に `wrangler types` で、設定から Workers の型（`worker-configuration.d.ts`）を作る |
| `npm test`             | `test/core/` と `test/worker/` のテストを、この順に動かす                                        |
| `npm run format:check` | 整形の検査（Oxfmt。設定は既定のまま）。直すときは `npm run format`                               |
| `npm run lint`         | コードの検査（Oxlint。設定は既定のまま。警告も落とす）                                           |

- `worker-configuration.d.ts` は作られるファイルなので、commit しません。`wrangler.jsonc` を変えたら、`npm run types` で作り直します。
- Worker のテストは、Cloudflare に接続しません（`remoteBindings: false`）。Durable Object・D1・Queues は手元で模したものを使います。
- `.claude/` は、フックの試しに使っている設定なので、整形の対象から外しています（`.prettierignore`）。

### Worker のテストの書き方

`cloudflare:workers` の `exports` で Worker を呼び、`env` で設定の結び付き（`DIRECTOR`・`DB`・`FIRE_QUEUE`・`GITHUB_SYNC_QUEUE`）を使います。Durable Object の中を確かめるときは、`cloudflare:test` の `runInDurableObject` を使います。

```ts
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";

const response = await exports.default.fetch("https://worker.example/health");
const stub = env.DIRECTOR.getByName("main");
const one = await runInDurableObject(stub, (_instance, state) =>
  state.storage.sql.exec("SELECT 1 AS one").one(),
);
const row = await env.DB.prepare("SELECT 1 AS one").first();
```

D1 の表は、テストの前に作ります。`vitest.config.ts` で `@cloudflare/vitest-plugin` の `readD1Migrations` で読んでテスト用の結び付きに渡し、設定ファイル（`setupFiles`）の中で `cloudflare:test` の `applyD1Migrations` で当てます。

### デプロイの前に人がすること

デプロイは人の作業です。今は、手元と CI のテストだけで確かめています。

#### `wrangler.jsonc` の仮の値を置き換える

| 項目                          | 今の値     | 置き換える値                                        |
| ----------------------------- | ---------- | --------------------------------------------------- |
| `account_id`                  | 0 が 32 個 | Cloudflare のアカウントの ID                        |
| `d1_databases[0].database_id` | 0 の UUID  | `npx wrangler d1 create routines-metrics` が返す ID |

Queues は、`npx wrangler queues create <名前>` で先に作ります。名前は `routines-metrics-fire`（起動の依頼）と `routines-metrics-github-sync`（GitHub への写し）です。

#### 秘密の値を置く

秘密の値は、ファイルに書きません。`npx wrangler secret put <名前>` で、Cloudflare の秘密の値の置き場に入れます。手元で試すときは `.dev.vars` に書きます（`.gitignore` 済み。commit しない）。

| 名前                    | 中身                                                 | 使い始める段階 |
| ----------------------- | ---------------------------------------------------- | -------------- |
| `GITHUB_WEBHOOK_SECRET` | GitHub の Webhook の秘密の値。署名（HMAC）を確かめる | P1             |
| `SIGNAL_KEY`            | フックの知らせの鍵。Routine の環境にも同じ値を置く   | P1             |
| `STATE_READ_KEY`        | 今の番と期限を読むだけの鍵                           | P2             |
| `ROUTINE_FIRE_TOKEN`    | 実装の Routine を `/fire` で起動するトークン         | P3             |
| `GITHUB_TOKEN`          | GitHub へラベルとコメントを写すトークン              | P3             |
