# D1 の書き込みの量（1 日の上限に対する割合）

D1 に書く行を減らし、1 日の上限に対する割合を見えるようにした決めごとです（Issue #271）。

## 上限と数え方

- D1 の無料の枠は、1 日（UTC の 0 時から）に **10 万行** まで書けます。上限に当たると、その日の 0 時（UTC）まで書けません（受け口は、記録を指揮の送り待ちに積んで出来事を渡し続けます。Issue #249）。
- D1 は、**表の行に加えて、索引に書いた行も数えます**。主キーが `TEXT` の表（`otel_events` の `id` など）には、主キーの索引（`sqlite_autoindex_*`）がもう 1 つあります。1 行入れると、書いた行は「1 + その表の索引の数」です。
- 行を書き換える（`UPDATE`・`ON CONFLICT DO UPDATE`）と、書き換えた行と、値が変わった列を含む索引の行を数えます。

## 2026-12-16 の数と、減らした後の見積もり

Issue #271 の数（表の行）: `otel_events` 約 1 万・`github_events` 約 5 千・`director_inbox` 約 2 千・`plan_shadow` 約 1,400。この日は、表の作り直しのマイグレーション（6 万行の埋め直し）が重なって上限に当たりました。

索引を含めると、ふだんの分だけで上限の 9 割を超えていました。

| 表               | 表の行 | 索引（前 → 後）                                        | 1 行で書く行（前 → 後） | 前（索引を含む） | 後（索引を消した分だけ） | 後（書かない記録も減らした見込み） |
| ---------------- | -----: | ------------------------------------------------------ | ----------------------: | ---------------: | -----------------------: | ---------------------------------: |
| `otel_events`    | 10,000 | 主キー・`session`・`name`・`issue` → 主キー・`session` |                   5 → 3 |           50,000 |                   30,000 |              21,000（7,000 行 ×3） |
| `github_events`  |  5,000 | 主キー・`issue`・`pr`・`sha` → 主キー                  |                   5 → 2 |           25,000 |                   10,000 |               7,000（3,500 行 ×2） |
| `director_inbox` |  2,000 | 主キー・`pending`・`single`（＋渡せた印の書き換え 2）  |                       6 |           12,000 |                        0 |                                  0 |
| `plan_shadow`    |  1,400 | 主キー・`at`・`issue_at` → 主キー・`issue_at`          |                   4 → 3 |            5,600 |                    4,200 |                              4,200 |
| 合計             | 18,400 |                                                        |                         |       **92,600** |       **44,200（−52%）** |                 **32,200（−65%）** |

- 「後（索引を消した分だけ）」は、索引を消した分と、受け箱の分（下）だけを引いた数です。索引の数は決まっているので、記録の数が同じなら、この分は確かに減ります。
- 「後（書かない記録も減らした見込み）」は、次の 2 つの仮定を置いた数です。今の数は `queries/otel-events-by-name.sql`・`queries/d1-writes-by-day.sql` で確かめます。
  - `otel_events` の約 3 割が、断っていない許可の判定（`claude_code.tool_decision`）。道具を使うたびに、許可の判定と道具の結果（`tool_result`）が 1 つずつ届き、API の呼び出し（`api_request`）もほぼ同じ数届くため。
  - `github_events` の約 3 割が、番にも事実にもならない出来事（チェックの `created`・`in_progress`・`check_suite`・コメント）。
- `director_inbox`: 受け口は出来事を指揮へ直に渡し、受け箱に入れるのは指揮に届かなかったときだけです（Issue #249。2026-12-16 の途中で入った）。`src/forward.ts` の `handOver` は、指揮の `receive` が投げたときだけ `inboxStatement` を流します（`test/worker/ingest.test.ts` の「番の出来事を指揮へ直に渡す（受け箱には入れない）」）。ふだんの日は 0 行に近いとみなしました。
- 表にない書き込み（`sessions` の書き直し・`runs` などの指揮の記録・`tasks`）は、前も後も変えていません。

## 減らしたもの

| 何を                                                                                                                                                                                                                                        | どこで                                                             | その記録を使っていた問い合わせ・コードが無いことの確かめ                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 断っていない許可の判定（`claude_code.tool_decision` で `decision` が `reject` でないもの）を書かない                                                                                                                                        | `src/otlp.ts`（判定は `src/core/d1-writes.ts` の `keepOtelEvent`） | `tool_decision` を読むのは `queries/otel-stop-reasons.sql` の `denied`（`decision = 'reject'` だけ）。`run_costs`・`cost-by-job.sql`・`otel-cost-by-issue.sql`・`rebuild-sessions.sql` は `tool_result`・`api_request` と全部の種類の時刻・セッションを読む（`tool_decision` を数えない）。生存の印は、書くかに関わらず受けた記録すべてから作る |
| 番にも事実にもならず、Issue の出来事でもなく、捨てた理由も無い GitHub の出来事を書かない                                                                                                                                                    | `src/ingest.ts`（判定は `keepGithubEvent`）                        | `github_events` を読むのは `queries/rebuild-*.sql`（`fact` のある行）と `ignored-events.sql`（`ignored` のある行）だけ。`tasks` は Issue の出来事の配送の ID を参照するので、Issue の出来事は書く。Worker は `github_events` を読まない                                                                                                         |
| 索引を消す: `otel_events_name`・`otel_events_issue`・`otel_metrics_name`・`otel_metrics_issue`・`otel_spans_issue`・`otel_spans_trace`・`otel_spans_name`・`github_events_issue`・`github_events_pr`・`github_events_sha`・`plan_shadow_at` | `migrations/0029_fewer_writes.sql`                                 | ファイルの頭に、索引ごとの確かめを書いた。`otel_events_session`・`otel_spans_session`（セッションの行の書き直し・`run_costs`・`otel-spans-by-issue.sql` が引く）と `plan_shadow_issue_at` は残す                                                                                                                                                |

選ばなかったもの:

- **同じ回の細かい記録を、回ごとにまとめて 1 行にする（`otel_events`）**: `run_costs` と `cost-by-job.sql` は、`tool_result`・`api_request` の行の数を道具の数・API の数として数え、`api_request` ごとのモデルで回のモデルを決めます。まとめるとビューと問い合わせを作り直すことになり、まとめる前の行（今ある分）とまとめた行が混じる間の数え方も要ります。上の 2 つで 5 割を超えるので、今はしません。
- **`otel_metrics`・`otel_spans` を書かない**: どちらも Issue #271 の数に出てこない（送り手の設定で送っていない）ので、使わない索引を消すだけにしました。
- **`plan_shadow` を減らす**: 見直しの記録は分析に使う（工程の時間・見直しの時間・回の作り直し）ので、書く行は変えず、使わない索引だけを消しました。

## 今日の割合を見る（`GET /state` の `d1Writes`）

```json
{
  "d1Writes": {
    "since": 1797292800000,
    "rows": 5210,
    "writes": 14630,
    "limit": 100000,
    "ratio": 0.1463,
    "tables": [{ "table": "otel_events", "rows": 3000, "indexes": 2, "writes": 9000 }]
  }
}
```

- 毎時の突き合わせ（Cron）が、始めに表ごとの `rowid` の最大を読み、`reconcile_runs.d1_rowids` に残します（目印）。`GET /state` は、今日の 0 時（UTC）以前の最後の目印（無ければ今日の最初の目印）と今の `rowid` の差を、今日入れた行とみなし、「1 + 索引の数」を掛けて足します（`src/d1-usage.ts`・`src/core/d1-writes.ts`）。
- 読むのは `sqlite_master`・表ごとに 1 行・目印の数行だけで、行の多い表を数え直しません。
- `ratio` は `writes ÷ limit`（1 で上限）。上限は設定 `D1_DAILY_WRITE_LIMIT`（任意。無ければ 100000。有料の枠なら、その日の分に替える）。
- **少なめに出るもの**: 行の書き換え（`runs`・`pull_requests`・`sessions` の書き直し・受け箱の渡せた印など）と、マイグレーションの埋め直し（`UPDATE`）。**多めに出るもの**: 条件付きの索引（全部の行に書いたとみなす）。本当の数は Cloudflare のダッシュボードの D1 の Metrics（Rows written）で見ます。
- 目印がまだ無い（0029 を当てた直後で、毎時の突き合わせがまだ動いていない）間は、`since` が `null`・`ratio` が `null` です。
- 過ぎた日の分は `queries/d1-writes-by-day.sql` で見ます（表を全部読むので、1 日に何度も流さない）。

## マイグレーションの前に見積もる

表の作り直し・埋め直しは、1 つのマイグレーションで上限を使い切ることがあります（2026-12-16 の 0025 は約 6 万行）。当てる前に、次の順で見積もります。

1. 対象の表の行の数と索引の数を数える。

   ```bash
   npx wrangler d1 execute routines-metrics --remote --command="SELECT COUNT(*) FROM otel_events"
   npx wrangler d1 execute routines-metrics --remote --command="SELECT tbl_name, COUNT(*) FROM sqlite_master WHERE type = 'index' GROUP BY tbl_name"
   ```

2. 文ごとに、書く行を足す（N = 表の行の数）。

   | 文                                                   | 書く行の見積もり                                                   |
   | ---------------------------------------------------- | ------------------------------------------------------------------ |
   | 表の作り直し（`CREATE TABLE` → `INSERT ... SELECT`） | N ×（1 + 新しい表の、写す時にある索引の数）                        |
   | `CREATE INDEX`（行のある表）                         | N                                                                  |
   | `UPDATE`（埋め直し）                                 | 合う行の数 ×（1 + 書き換える列を含む索引の数）                     |
   | `ALTER TABLE ... ADD COLUMN`                         | ほぼ 0（今ある行を書き直さない）                                   |
   | `DROP INDEX`・`DROP TABLE`                           | ほぼ 0（ページを空きにする）。多めに見るなら、消す索引・表の行の数 |

3. `GET /state` の `d1Writes` で今日の残り（`limit − writes`。書き換えの分は入っていないので、2 割ほど余らせる）と比べる。足りなければ、0 時（UTC）の直後に当てるか、表の作り直しを避ける形（列を足す・索引を替える）にする。
4. マイグレーションのファイルの頭に「当てるときに書く行の見積もり」を書く（`migrations/0029_fewer_writes.sql` が例）。
5. 当てた後に、`GET /state` の `d1Writes`（目印の後に当てたなら、作り直した表は `rowid` が戻って 0 に見えることがある）と、ダッシュボードの Rows written で確かめる。
