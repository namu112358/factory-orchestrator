# 複数のリポジトリに分けて配る（Issue #135）

同じコードを、リポジトリごとに分けて配ります。D1 は 1 つを共有し、記録の表にリポジトリの列（`repository`。`owner/name`）を足して、リポジトリをまたいで分析できるようにします。

この文書の値（リポジトリの名前・キューの名前・URL）は、どれも作り物です。本物の値は、リポジトリに書きません。

## 決めたこと

- コードは 1 つです。配るのはリポジトリごとで、Worker・Durable Object（指揮）・Queues を分けます。障害と秘密の値が、リポジトリの中に閉じます。台帳・枠・起動の口の決まりに、リポジトリの軸を足さずに済みます。
- D1 は 1 つを共有します。記録の表に `repository` の列を足し、書く所は、Worker の設定 `GITHUB_REPOSITORY` の値を入れます（`src/repository.ts`）。
- 1 つのリポジトリで動く今の配り方は、そのまま動きます（列が増えるだけ）。

## D1 のリポジトリの列（`migrations/0025_repository.sql`）

| 表                                                                                                                                                                                              | 直し方                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`                                                                                                                                                                                          | 主キーを `(repository, issue, run)` にして作り直す                                                                                                   |
| `pull_requests`・`pr_revisions`                                                                                                                                                                 | 主キーを `(repository, pr)`・`(repository, pr, sha)` にして作り直す                                                                                  |
| `director_inbox`                                                                                                                                                                                | 主キーを `(repository, delivery_id)` にして作り直す（突き合わせ・生存の知らせの配送の ID は Issue の番号から作るので、別のリポジトリとぶつかりうる） |
| `slack_notices`                                                                                                                                                                                 | 主キーを `(repository, id)` にして作り直す（毎時のまとめの ID は時間帯から作るので、ぶつかる）                                                       |
| `rejected_requests`                                                                                                                                                                             | 主キーの頭に `repository` を足して作り直す（分・口ごとの数が、リポジトリごとになる）                                                                 |
| ほかの記録の表（`github_events`・`turn_transitions`・`director_actions`・`routine_*`・`otel_*`・`sessions`・`check_results`・`reviews`・`approval_waits`・`plan_shadow`・`status_writes` など） | 列を足すだけ。ID が乱数・GitHub の ID・セッションの ID なので、リポジトリをまたいでもぶつからない                                                    |

- Issue の番号・PR の番号で引く索引は、リポジトリを頭に足した形に作り直しました。
- ビュー `review_rounds`・`run_costs`・`turn_intervals` は、リポジトリで結ぶ形に作り直し、出す列の頭に `repository` を足しました。
- 受け箱の渡し直し（毎時の Cron）は、自分のリポジトリの行だけを指揮に渡します。Slack の知らせの行も、自分のリポジトリの行だけを読み書きします。
- 前の決まりだけが書く表（`routine_fires`・`reconcile_fixes` など。Issue #154 で書く所が消える）は、列を足すだけにしました。`reconcile_fixes` の ID は Issue の番号から作るので、前の決まり（毎時の突き合わせの直し）を 2 つめのリポジトリで動かすと、同じ時間帯・Issue・理由の行は 1 つしか残りません。2 つめのリポジトリは、`DIRECTOR_ENGINE` を `plan` にして配ります。
- OpenTelemetry の記録（`otel_*`・`sessions`）のリポジトリは、記録を受けた Worker の `GITHUB_REPOSITORY` です。リポジトリごとの Worker の受け口へ送るように、Routine の環境を分けます。

### 今ある行の扱い

足した列の既定の値は空文字（`''`）です。実物のリポジトリの名前をマイグレーションに書かないため、マイグレーションでは埋めません。当てた直後に、`queries/backfill-repository.sql` を、今の `GITHUB_REPOSITORY` の値に置き換えて流します。

```bash
sed 's#__REPOSITORY__#owner/name#g' queries/backfill-repository.sql > /tmp/backfill.sql
npx wrangler d1 execute routines-metrics --remote --file /tmp/backfill.sql
```

- 埋めるのは `''` の行だけです。2 度流しても同じです。
- 埋める前でも、行は読めます（列が `''` なだけ）。ただし、Worker は自分のリポジトリの値で受け箱を絞るので、埋める前に残っていた渡し待ちの出来事は、埋めるまで指揮に渡りません。
- 2 つめのリポジトリの Worker を配る前に、必ず埋めます（後だと、どちらの行か見分けられない）。

### 当てる順

1. `npx wrangler d1 migrations apply routines-metrics --remote` で `0025_repository.sql` を当てます。
2. 続けて、上の `queries/backfill-repository.sql` を流します。
3. その後すぐに、今の Worker を配ります。
4. 配った直後に、`queries/backfill-repository.sql` をもう 1 度流します。当てた後・配る前の間に前の Worker が、列を足しただけの表（`otel_*`・`sessions`・`session_signals`・`github_events`・`tasks` など）に書いた行は、リポジトリが `''` のままなので、それを埋めます（埋めるのは `''` の行だけなので、2 度流しても安全です）。

新しい Worker を、当てる前の D1 に配ると、リポジトリの列が無いので、記録の書き込みと受け口が落ちます。当てた後・配る前の間は、前の Worker の、作り直した表への書き込み（`ON CONFLICT` の形が合わない）が落ちます（受け箱に入れる GitHub の Webhook・`/signal`・回・PR・Slack の知らせ・断ったリクエストの数）。この間を短くします。指揮の記録は送り待ちに残って、配った後に書けます。plan の指揮は GitHub の今の姿を読み直すので、落ちた出来事にも追いつきます。

### マイグレーションを流す責任

D1 は 1 つなので、マイグレーションも 1 度だけ流します（どの設定ファイルから流しても、D1 の中の `d1_migrations` の表で、当てたものは飛ばされます）。流すのは、1 つめのリポジトリの持ち主とします。マイグレーションの頭に書いた配る順は、D1 を使うすべてのリポジトリの Worker に当てはまります（「先に当て、その後で Worker を配る」なら、すべての Worker を続けて配る）。

## 2 つめのリポジトリに配る手順

### 設定のファイルを分ける（`env` は使わない）

`wrangler.jsonc` を写して、リポジトリごとの設定のファイルを作ります。名前は `wrangler.<短い名前>.local.jsonc` にします（`.gitignore` 済み。commit しない）。

`wrangler.jsonc` の環境（`env`）で分ける形は選びませんでした。理由は次のとおりです。

- 分けたいもの（Durable Object・Queues・D1・`vars`）は、どれも `env` に引き継がれない設定なので、`env` ごとに全部を書き直すことになり、ファイルが 1 つでも食い違いは減りません。
- `env` に書くと、リポジトリの名前・Worker の URL・キューの名前が、公開のリポジトリの `wrangler.jsonc` に入ります。ファイルを分ければ、本物の値を手元だけに置けます。
- 配る・秘密の値を置くコマンドが、`-c <ファイル>` で、どのリポジトリのものかがはっきりします。

### 写したファイルで変える値

| 設定                     | 値の例（作り物）                                       | 説明                                                                                                         |
| ------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `name`                   | `routines-metrics-second`                              | Worker の名前。リポジトリごとに別にする（Durable Object の指揮も別になる）                                   |
| `queues.producers`       | `routines-metrics-second-fire` など 3 つ               | キューの名前はアカウントの中で 1 つなので、頭を変える。**終わりは `-fire`・`-github-sync`・`-slack` のまま** |
| `queues.consumers`       | 上と同じ 3 つ                                          | 受け手は名前の終わりで見分ける（`src/core/queues.ts`）                                                       |
| `d1_databases`           | `wrangler.jsonc` と同じ `database_name`・`database_id` | D1 は共有する                                                                                                |
| `vars.GITHUB_REPOSITORY` | `example-owner/second-repo`                            | このリポジトリ。D1 の `repository` の列に入る                                                                |
| `vars.WORKER_PUBLIC_URL` | `https://routines-metrics-second.example.workers.dev`  | この Worker の URL                                                                                           |
| `vars.ROUTINE_FIRE_URL`  | このリポジトリの Routine の起動の URL                  | 起動する Routine                                                                                             |
| `vars.DIRECTOR_ENGINE`   | `plan`                                                 | 前の決まりは 2 つめのリポジトリでは動かさない（上の「D1 のリポジトリの列」）                                 |

キューを作ります（名前は作り物）。

```bash
npx wrangler queues create routines-metrics-second-fire
npx wrangler queues create routines-metrics-second-github-sync
npx wrangler queues create routines-metrics-second-slack
```

### 秘密の値

秘密の値は Worker ごとです。`secrets.required` の 6 つ（`GITHUB_WEBHOOK_SECRET`・`SIGNAL_KEY`・`STATE_READ_KEY`・`ROUTINE_FIRE_TOKEN`・`ROUTINE_CLAIM_KEY`・`GITHUB_WRITE_TOKEN`）と、使う任意の値（`GITHUB_READ_TOKEN`・`OTLP_KEY`・`ROUTINE_FIRE_PORTS_*`・Slack の値）を、写したファイルを指して入れます。鍵は、1 つめのリポジトリと別の値にします（片方が漏れても、もう片方に届かない）。

```bash
npx wrangler secret put GITHUB_WEBHOOK_SECRET -c wrangler.second.local.jsonc
```

GitHub のトークンは、そのリポジトリだけに権限のあるものにします。

### Webhook と Routine の環境

- 2 つめのリポジトリの Webhook の送り先を、2 つめの Worker の `/github` にします（Secret は、その Worker の `GITHUB_WEBHOOK_SECRET`）。出来事の選び方は README の「GitHub の Webhook を置く」と同じです。
- 2 つめのリポジトリの Routine の環境の `FACTORY_SIGNAL_URL`・`FACTORY_WORKER_URL`・鍵・OpenTelemetry の送り先を、2 つめの Worker に向けます。

### 配る

D1 のマイグレーションは、もう当ててあるので流しません（流しても、当てたものは飛ばされます）。配るのは人の作業です。

```bash
npx wrangler deploy -c wrangler.second.local.jsonc
```

## 問い合わせで絞る・分ける（`queries/`）

- 1 行が Issue・回・PR などの問い合わせ（`approval-waits`・`ignored-events`・`otel-*`・`plan-shadow`・`plan-durations-by-issue`・`rejections`・`rebuild-*`）は、出す列の頭に `repository` を足し、リポジトリごとに分けて出します。1 つのリポジトリだけを見るときは、`SELECT * FROM (問い合わせ) WHERE repository = 'owner/name'` で絞ります。
- 全体を 1 つの数にまとめる問い合わせ（`double-launch`・`empty-launch-ratio`・`inbox-backlog`・`phase-durations`・`phase-durations-by-task`・`plan-durations-by-phase`・`ready-to-launch`・`stop-reasons`）は、頭の `scope` の `'*'` を `'owner/name'` に替えると、そのリポジトリだけに絞ります（`'*'` のままなら全部）。Issue をまたいで数えるときも、Issue はリポジトリと組で数えます（別のリポジトリの同じ番号を 1 つにしない）。`phase-durations*`・`plan-durations-by-phase` は、いちばん長かった Issue のリポジトリ（`max_repository`）も出します。
