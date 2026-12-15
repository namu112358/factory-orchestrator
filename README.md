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
| `src/index.ts`          | Worker の入り口（`GET /health`・`POST /github`・`POST /signal`・`GET /state`・毎時の Cron）。`Director` を書き出す             |
| `src/ingest.ts`         | 受け口。署名と鍵を確かめ、出来事と知らせを D1 に入れる                                                                         |
| `src/forward.ts`        | 受け箱（`director_inbox`）に入れた出来事を指揮へ渡し、渡せた印を付ける。毎時、渡せていないものを渡し直す                       |
| `src/director.ts`       | 指揮の Durable Object（`Director`）。Issue ごとの番と期限を SQLite に持ち、関門とアラームを回す。判定は `src/core/` を呼ぶだけ |
| `src/dispatch.ts`       | 影でないときに「すること」を送る口（`sendActions`）。中身は次の PR                                                             |
| `src/state.ts`          | `GET /state`。読むだけの鍵を確かめ、Issue ごとの番と期限を返す                                                                 |
| `src/core/`             | 番の移り（`turn.ts`）・期限切れ（`deadline.ts`）・空きの枠の関門（`gate.ts`）を決める関数。Cloudflare にも GitHub にも触らない |
| `src/core/github.ts`    | GitHub の出来事から残す項目を取り出し、番の出来事（`TurnEvent`）に直す関数                                                     |
| `src/core/signal.ts`    | フックの知らせを確かめ、番の出来事に直す関数                                                                                   |
| `test/core/*.test.ts`   | `src/core/` のテスト。Node の `node:test` で動かし、依存を使わない                                                             |
| `test/worker/*.test.ts` | Worker のテスト。Vitest で、Worker の実行環境（workerd）の中で動かす                                                           |
| `queries/`              | 集計の SQL（1 つの問いに 1 ファイル）                                                                                          |
| `migrations/`           | D1 のマイグレーション。`0001_ingest.sql` が出来事・知らせ・タスクの表、`0002_director.sql` が受け箱・移り・することの表を作る  |

### 受け口

どちらも、本文そのもの（Issue・PR の本文、コメントの文、タイトル）は残さず、番号・種類・時刻だけを D1 に残します。時刻は UNIX 時刻のミリ秒です。

| 道             | 確かめること                                                                      | 残す先                                         |
| -------------- | --------------------------------------------------------------------------------- | ---------------------------------------------- |
| `POST /github` | `X-Hub-Signature-256`（`GITHUB_WEBHOOK_SECRET` の HMAC-SHA256）。合わなければ 401 | `github_events`・`tasks`（Issue の出来事だけ） |
| `POST /signal` | `Authorization: Bearer <鍵>`（`SIGNAL_KEY`）。合わなければ 401                    | `session_signals`                              |

- `POST /github` は、`X-GitHub-Delivery`（配送の ID）と `X-GitHub-Event`（出来事の種類）を読みます。同じ配送の ID が 2 回届いたら、2 回めは入れずに 200（`{"stored":false,"duplicate":true}`）を返します。本文は JSON（`application/json`）と form（`payload=`）のどちらも受けます。
- `github_events` に残すのは、配送の ID・出来事の種類と action・Issue と PR の番号・ラベルの名前・チェックの名前と結論・レビューの種類・マージされたか・送った人のログイン名・受けた時刻です。
- `tasks` は、Issue の出来事を受けるたびに、その時点の `type:*`・`risk:*`・`difficulty:*` のラベルの値を写します。
- `POST /signal` の本文は、`.claude/hooks/notify.mjs` が送る JSON です。

```json
{
  "kind": "alive",
  "session_id": "<セッションの ID>",
  "hook": "PostToolUse",
  "tool": "Bash",
  "at": "2026-12-15T01:02:03.456Z",
  "issue": 7,
  "round": 2
}
```

`kind` と `hook` の組は、`alive`＝`PostToolUse`・`waiting`＝`Notification`・`denied`＝`PermissionDenied`・`stop`＝`Stop`・`end`＝`SessionEnd` です。`tool` は `PostToolUse` と `PermissionDenied` だけ、`issue`（1 以上）と `round`（0 以上）は Routine の環境に番号があるときだけ付きます。形が合わなければ 400 を返し、何も入れません。

- 受けた出来事のうち番の出来事に直せるもの（`src/core/github.ts` の `toTurnEvent`・`src/core/signal.ts` の `signalToTurnEvent`）は、出来事・知らせと同じ batch で受け箱（`director_inbox`）にも入れ、その後で指揮へ渡します。配送の ID は、GitHub は `X-GitHub-Delivery`、知らせは `signal:<session_signals の id>` です。
- 指揮へ渡せなかったら 500 を返し、受け箱の行は「渡せていない」（`forwarded_at` が NULL）のまま残ります。同じ配送の ID が送り直されたら、重複として 200 を返しつつ、まだ渡せていなければ渡し直します。送り直しが来なくても、毎時の Cron（`scheduled`）が、受けた順に渡し直します。指揮は配送の ID で重複を捨てるので、渡し直しても状態は 2 回変わりません。

### 指揮（影）

指揮（`Director`。名前 `main` の 1 つだけ）は、Issue ごとの状態（`src/core/types.ts` の `IssueState`）を SQLite に持ちます。判定は `src/core/` の関数を呼ぶだけです。

| 外に見せる口（RPC）                     | すること                                                                                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receive({ deliveryId, issue, event })` | 番の出来事（`TurnEvent`）を受け、`decide` で番を決め、関門（`admit`）を回し、アラームを掛け直す。答えは `{ duplicate, accepted }`。同じ `deliveryId` の 2 回めは何も変えない |
| `snapshot()`                            | Issue ごとの状態の一覧（`GET /state` が使う）                                                                                                                                |
| `alarm()`（Cloudflare が呼ぶ）          | 期限が来た Issue を `expire` し、関門を回す。例外はここで受け、必ず次のアラームを掛ける（失敗したときは 1 分後）                                                             |

- アラームは 1 つだけなので、いつも、いちばん近い期限（`nextAlarm`）に掛け直します。期限が無ければ外します。
- 番か回の番号が変わるたびに、移り（Issue・前の番・後の番・理由・回の番号・時刻）を D1 の `turn_transitions` に書きます。理由は、番の出来事の種類・`gate`（関門）・`expire`（期限切れ）です。
- core が返す「すること」（Routine の起動を頼む・ラベルを写す）は、D1 の `director_actions` に書きます。影の間（既定）は書くだけで、どこにも送りません（`shadow` = 1）。
- 影かどうかは、`wrangler.jsonc` の `vars` の `DIRECTOR_MODE` で切り替えます。`"live"` のときだけ、することを `src/dispatch.ts` の `sendActions` に渡します（中身は次の PR で、Queues に送る）。ほかの値は影です。
- 状態と書くはずの記録は、1 つのトランザクションで SQLite に入れてから D1 に書きます。D1 に書けなかった記録は SQLite に残り、1 分後のアラームか次の出来事で書き直します。

### `GET /state`

`Authorization: Bearer <鍵>`（`STATE_READ_KEY`）が合えば、Issue ごとの番・期限・回の番号を返します。合わなければ 401 です。時刻は UNIX 時刻のミリ秒です。

```json
{
  "issues": [
    {
      "issue": 7,
      "turn": "ai",
      "deadline": 1797303723456,
      "run": 1,
      "expired": 0,
      "claimed": true,
      "waitingSince": null
    }
  ]
}
```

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

指揮のアラームは、`cloudflare:test` の `runDurableObjectAlarm(stub)` ですぐに動かします。指揮の時計（`now()`）は、`runInDurableObject` で差し替えます（期限が過ぎたことにする）。差し替える時刻は今より後にします（前にすると、掛けたアラームが勝手に動く）。

D1 の表は、テストの前に作ります。`vitest.config.ts` で `@cloudflare/vitest-plugin` の `readD1Migrations` で読んでテスト用の結び付き（`TEST_MIGRATIONS`）に渡し、設定ファイル（`test/worker/setup.ts`）の中で `cloudflare:test` の `applyD1Migrations` で当てます。秘密の値（`GITHUB_WEBHOOK_SECRET`・`SIGNAL_KEY`・`STATE_READ_KEY`）は、`vitest.config.ts` でテストだけの値を渡します。

### 集計の問い合わせ（`queries/`）

`queries/` に、D1 の記録から集計を出す SQL を 1 つの問いに 1 つずつ置いています（SQLite の方言。各ファイルの先頭に、分かること・読み方・前提を書いています）。`wrangler d1 execute` で、そのまま流せます。

```bash
npx wrangler d1 execute routines-metrics --remote --file=queries/phase-durations.sql
```

- 手元の D1 に流すときは、`--remote` を `--local` に替えます（既定は手元です）。
- 問い合わせは `phase-durations`（フェーズ別の時間）・`phase-durations-by-task`（種類・リスク・難しさ別）・`double-launch`・`empty-launch-ratio`・`ready-to-launch`・`stop-reasons`・`inbox-backlog` です。結果の使い方は `docs/results/cloudflare-factory-poc.md` にあります。
- テストは `test/worker/queries.test.ts` で、同じ SQL のファイルを読んで、見本の行に流します。

### デプロイの前に人がすること

デプロイは人の作業です。今は、手元と CI のテストだけで確かめています。

#### `wrangler.jsonc` の仮の値を置き換える

| 項目                          | 今の値     | 置き換える値                                        |
| ----------------------------- | ---------- | --------------------------------------------------- |
| `account_id`                  | 0 が 32 個 | Cloudflare のアカウントの ID                        |
| `d1_databases[0].database_id` | 0 の UUID  | `npx wrangler d1 create routines-metrics` が返す ID |

Queues は、`npx wrangler queues create <名前>` で先に作ります。名前は `routines-metrics-fire`（起動の依頼）と `routines-metrics-github-sync`（GitHub への写し）です。

#### D1 の表を作る

`npx wrangler d1 migrations apply routines-metrics --remote` で、`migrations/` を当てます。

#### GitHub の Webhook を置く

リポジトリの Webhook の送り先を `https://<Worker の URL>/github`、Content type を `application/json`、Secret を `GITHUB_WEBHOOK_SECRET` と同じ値にします。出来事は、Issues・Pull requests・Pull request reviews・Issue comments・Check runs・Check suites を選びます。

#### 秘密の値を置く

秘密の値は、ファイルに書きません。`wrangler.jsonc` の `secrets.required` には名前だけを書きます。`npx wrangler secret put <名前>` で、Cloudflare の秘密の値の置き場に入れます。手元で試すときは `.dev.vars` に書きます（`.gitignore` 済み。commit しない）。

| 名前                    | 中身                                                                                                                       | 使い始める段階 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `GITHUB_WEBHOOK_SECRET` | GitHub の Webhook の秘密の値。署名（HMAC）を確かめる                                                                       | P1             |
| `SIGNAL_KEY`            | フックの知らせの鍵。Routine の環境にも同じ値を置く（フックは `FACTORY_SIGNAL_KEY` で読み、`Authorization: Bearer` で送る） | P1             |
| `STATE_READ_KEY`        | 今の番と期限を読むだけの鍵。`GET /state` に `Authorization: Bearer` で送る                                                 | P2             |
| `ROUTINE_FIRE_TOKEN`    | 実装の Routine を `/fire` で起動するトークン                                                                               | P3             |
| `GITHUB_TOKEN`          | GitHub へラベルとコメントを写すトークン                                                                                    | P3             |

#### フックの知らせを有効にする（持ち主の作業）

受け口をデプロイした後に、持ち主が行います。計画の文書は `docs/plans/cloudflare-factory-poc.md` です。

1. Routine の環境に、環境変数 `FACTORY_SIGNAL_URL`（受け口の URL）と `FACTORY_SIGNAL_KEY`（`SIGNAL_KEY` と同じ値）を置きます。任意で `FACTORY_ISSUE`・`FACTORY_ROUND` も置けます。
2. `.claude/settings.json` の `PostToolUse`・`Notification`・`Stop`・`SessionEnd` のそれぞれに、今ある `probe.mjs` のフックと並べて、次のコマンドのフック（`type` は `command`）を足します。

```text
node "$CLAUDE_PROJECT_DIR/.claude/hooks/notify.mjs"
```
