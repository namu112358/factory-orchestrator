# Routine の費用とトークン（集計の使い分け）

Claude Code の OpenTelemetry の記録（`otel_events`）から、Routine の費用（`cost_usd`）とトークンを出す方法です（Issue #187。#52 の続き）。記録の受け方は README の「OpenTelemetry」の節にあります。

## 使い分け

| 何を見たいか                               | 使うもの                         | 1 行                                                       | セッションの結び方                                                                                     |
| ------------------------------------------ | -------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 回ごとの費用（仕事・終わり方と並べて）     | ビュー `run_costs`               | 回（`repository`・`issue`・`run`）                         | `sessions` の `issue`・`run`（`factory.*`）と、`/claim` で名乗ったセッションの ID（`routine_claims`）  |
| Issue と回ごとの費用（`factory.*` だけで） | `queries/otel-cost-by-issue.sql` | `repository`・`issue`・`run`                               | 記録の `factory.issue`・`factory.round` だけ。届かなかった記録は `issue`・`run` が NULL の行にまとまる |
| 仕事ごとの費用と、どの回にも結べなかった分 | `queries/cost-by-job.sql`        | 仕事（`bucket` = `job`）と「その他」（`bucket` = `other`） | `run_costs` と同じ。結べなかったセッションと `session_id` の無い記録は「その他」                       |

- Routine は起動ごとに `OTEL_RESOURCE_ATTRIBUTES` を付けられないので、記録に `factory.*` が無いことが多いです。Routine の費用を Issue・回に結ぶには、`/claim` の `session_id` も使う `run_costs`（と、それを足し合わせる `cost-by-job.sql`）を使います。
- `otel-cost-by-issue.sql` の NULL の行は「`factory.*` が届かなかった記録」で、`/claim` で回に結べるものも入ります。「どの回にも結べなかった費用」を見るときは、`cost-by-job.sql` の「その他」の行を見ます。
- 「その他」に入るのは、`sessions` の `issue`・`run` が両方そろわず、`/claim`（`claimed = 1`）でも結べないセッションです。`issue` だけ分かって `run` が分からないセッションも、ここに入ります。結べても回の行（`runs`）が無いセッションも、`run_costs` のどの行にも出ないので、ここに入れます。

## 使い方

```bash
# 回ごと（ビュー）
npx wrangler d1 execute routines-metrics --remote --command="SELECT issue, run, job, sessions, api_requests, cost_usd FROM run_costs ORDER BY issue, run"

# Issue と回ごと（factory.* だけで結ぶ）
npx wrangler d1 execute routines-metrics --remote --file=queries/otel-cost-by-issue.sql

# 仕事ごと＋その他
npx wrangler d1 execute routines-metrics --remote --file=queries/cost-by-job.sql
```

手元の D1 に流すときは、`--remote` を `--local` に替えます。列の意味と前提は、各ファイルの頭（ビューは `migrations/0025_repository.sql` のコメント）に書いています。

## 読み方の注意

- **`cost_usd` は見積もり。** Claude Code が記録ごとに見積もった値で、請求の額とは違うことがあります。請求は Anthropic の管理画面で確かめます。メトリクス（`claude_code.cost.usage`）は、累積か差分かが送り手の設定で変わるので使いません。
- **2 つ以上の回を取ったセッションは、両方の回に足される。** `run_costs` は記録の時刻で回を分けないので、そうしたセッションがあると、`cost-by-job.sql` の全行の合計が `SELECT SUM(cost_usd) FROM otel_events` より大きくなります。各セッションが 1 つの回だけを取るなら、合計は元の表と合います（丸めの差を除く）。
- **`cost-by-job.sql` の `sessions` は回ごとの数の合計。** 同じセッションが同じ仕事の 2 つの回に入れば 2 と数えます。「その他」の行の `sessions` は `session_id` の数で、`session_id` の無い記録は数えません。
- 許可の判定（`claude_code.tool_decision`）は、断ったものだけを `otel_events` に残します。フックの始まり・終わりの印（`claude_code.hook_execution_start`・`claude_code.hook_execution_complete`）は残しません（Issue #271。[d1-writes.md](d1-writes.md)）。費用・トークン・道具の数に使う `api_request`・`tool_result` は、すべて残します。
- 「その他」の行は、リポジトリごとに 1 行です（D1 を複数のリポジトリで共有するため。[repositories.md](repositories.md)）。結べない記録が無ければ、行は出ません。
