# D1 の書き込みの量（1 日の上限に対する割合）

D1 に書く行を減らし、1 日の上限に対する割合を見えるようにした決めごとです（Issue #271）。

## 上限と数え方

- Workers Paid の D1 に日ごとの上限は無く、書いた行は **月 5,000 万行** まで込みで、超えた分は 100 万行あたり $1.00 です（読みは月 250 億行まで込み）。出どころ: <https://developers.cloudflare.com/d1/platform/pricing/>（2026-12-31 の版を、文書の元の原稿 `cloudflare/cloudflare-docs` の `210b004` で読んだ）。
- 1 日の見積もりの上限（`D1_DAILY_WRITE_LIMIT`）の既定は **150 万行** です（Issue #2338）。31 日続けても 4,650 万行で、込みの枠に収まります。割合の表示にだけ使い、書くのを止めません。今の量は 1 日 10 万行前後（月 約 300 万行）なので、追加の費用は見込みません。
- 無料の枠は 1 日（UTC の 0 時から）に 10 万行までで、当たるとその日は書けません（受け口は、記録をオーケストレーターの送り待ちに積んで出来事を渡し続けます。Issue #249）。下の 2026-12-16 の割合は、この枠に対するものです。
- オーケストレーターが D1 へ書く速さの上限（`D1_WRITE_ROWS_PER_HOUR`）の決め方は [director.md](director.md) の「書き戻しのペース」にあります。
- D1 は、**表の行に加えて、索引に書いた行も数えます**。主キーが `TEXT` の表（`otel_events` の `id` など）には、主キーの索引（`sqlite_autoindex_*`）がもう 1 つあります。1 行入れると、書いた行は「1 + その表の索引の数」です。
- 行を書き換える（`UPDATE`・`ON CONFLICT DO UPDATE`）と、書き換えた行と、値が変わった列を含む索引の行を数えます。

## 2026-12-16 の数と、減らした後の見積もり

Issue #271 の数（表の行）: `otel_events` 約 1 万・`github_events` 約 5 千・`director_inbox` 約 2 千・`plan_shadow` 約 1,400。この日は、表の作り直しのマイグレーション（6 万行の埋め直し）が重なって上限に当たりました。

索引を含めると、ふだんの分だけで上限の 9 割を超えていました。

| 表               | 表の行 | 索引（前 → 後）                                        | 1 行で書く行（前 → 後） | 前（索引を含む） | 後（索引を消した分だけ） | 後（書かない記録も減らした見込み） |
| ---------------- | -----: | ------------------------------------------------------ | ----------------------: | ---------------: | -----------------------: | ---------------------------------: |
| `otel_events`    | 10,000 | 主キー・`session`・`name`・`issue` → 主キー・`session` |                   5 → 3 |           50,000 |                   30,000 |              11,100（3,700 行 ×3） |
| `github_events`  |  5,000 | 主キー・`issue`・`pr`・`sha` → 主キー・`issue`         |                   5 → 3 |           25,000 |                   15,000 |              10,500（3,500 行 ×3） |
| `director_inbox` |  2,000 | 主キー・`pending`・`single`（＋渡せた印の書き換え 2）  |                       6 |           12,000 |                        0 |                                  0 |
| `plan_shadow`    |  1,400 | 主キー・`at`・`issue_at` → 主キー・`issue_at`          |                   4 → 3 |            5,600 |                    4,200 |                              4,200 |
| 合計             | 18,400 |                                                        |                         |       **92,600** |       **49,200（−47%）** |                 **25,800（−72%）** |

- 「後（索引を消した分だけ）」は、索引を消した分と、受け箱の分（下）だけを引いた数です。索引の数は決まっているので、記録の数が同じなら、この分は確かに減ります。
- 「後（書かない記録も減らした見込み）」は、次の仮定を置いた数です。今の数は `queries/otel-events-by-name.sql`・`queries/d1-writes-by-day.sql` で確かめます。
  - `otel_events` の約 45% が、フックの始まり・終わりの印（`claude_code.hook_execution_start`・`claude_code.hook_execution_complete`。本物の `otel_events` の名前ごとの数から）。
  - 残りの約 55% のうち約 3 分の 1（全体の約 18%）が、断っていない許可の判定（`claude_code.tool_decision`）。道具を使うたびに、許可の判定と道具の結果（`tool_result`）が 1 つずつ届き、API の呼び出し（`api_request`）もほぼ同じ数届くため。残すのは全体の約 37%（3,700 行）です。
  - `github_events` の約 3 割が、番にも事実にもならない出来事（チェックの `created`・`in_progress`・`check_suite`・コメント）。
- `director_inbox`: 受け口は出来事をオーケストレーターへ直に渡し、受け箱に入れるのは届かなかったときだけです（Issue #249。2026-12-16 の途中で入った）。`src/ingest/forward.ts` の `handOver` は、オーケストレーターの `receive` が投げたときだけ `inboxStatement` を流します（`test/worker/ingest.test.ts` の「番の出来事をオーケストレーターへ直に渡す（受け箱には入れない）」）。ふだんの日は 0 行に近いとみなしました。
- 表にない書き込み（`sessions` の書き直し・`runs` などのオーケストレーターの記録・`tasks`）は、前も後も変えていません。
- アカウントの使用量（`account_usages`。Issue #2194）は、この後に足した書き込みです。1 回の知らせで 2 行までを上書きします（主キーは変わらないので、索引は書かない。初めての行だけ、索引を含めて 1 行で 2 行）。行の書き換えなので、`GET /state` の `d1Writes` には入りません。

## 減らしたもの

| 何を                                                                                                                                                                                                                 | どこで                                                                          | その記録を使っていた問い合わせ・コードが無いことの確かめ                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 断っていない許可の判定（`claude_code.tool_decision` で `decision` が `reject` でないもの）を書かない                                                                                                                 | `src/telemetry/otlp.ts`（判定は `src/d1/core/d1-writes.ts` の `keepOtelEvent`） | `tool_decision` を読むのは `queries/otel-stop-reasons.sql` の `denied`（`decision = 'reject'` だけ）。`run_costs`・`cost-by-job.sql`・`otel-cost-by-issue.sql`・`rebuild-sessions.sql` は `tool_result`・`api_request` と全部の種類の時刻・セッションを読む（`tool_decision` を数えない）。生存の印は、書くかに関わらず受けた記録すべてから作る |
| フックの始まり・終わりの印（`claude_code.hook_execution_start`・`claude_code.hook_execution_complete`）を書かない                                                                                                    | 同上                                                                            | `queries/`・`src/`・マイグレーションのビューに、この 2 つの名前を読むものは無い。生存の印は `tool_result`・`api_request` だけから作り、セッションの回の問い合わせは受けた記録すべてから作る（書くかに関わらない）                                                                                                                               |
| 番にも事実にもならず、Issue の出来事でもなく、捨てた理由も無い GitHub の出来事を書かない                                                                                                                             | `src/ingest/ingest.ts`（判定は `keepGithubEvent`）                              | `github_events` を読むのは、毎時の突き合わせの網（`src/reconcile/reconcile.ts` の `readNetIssues`。Issue の出来事だけ）と、`queries/rebuild-*.sql`（`fact` のある行）・`ignored-events.sql`（`ignored` のある行）・`ready-to-launch.sql`（Issue の出来事）。`tasks` は Issue の出来事の配送の ID を参照するので、Issue の出来事は書く           |
| 索引を消す: `otel_events_name`・`otel_events_issue`・`otel_metrics_name`・`otel_metrics_issue`・`otel_spans_issue`・`otel_spans_trace`・`otel_spans_name`・`github_events_pr`・`github_events_sha`・`plan_shadow_at` | `migrations/0029_fewer_writes.sql`                                              | 下の「索引を消した確かめ」                                                                                                                                                                                                                                                                                                                      |

### 索引を消した確かめ

全部のマイグレーション（0029 の前まで）を当てた SQLite で、`queries/` の全部の問い合わせと、Worker が流す問い合わせ（`src/` の SQL）を `EXPLAIN QUERY PLAN` にかけました。

- **Worker と Cron が流す問い合わせ**: 消す索引を使うのは、セッションの行の書き直し（`src/telemetry/otlp.ts` の `sessionStatement`。記録を受けるたび）の、モデルを決める副問い合わせだけです。`otel_events_name` で全部のセッションの `api_request` を読んでいたので、消すと `otel_events_session` で引き、読む行は減ります。
- **残す索引**: `github_events_issue`（毎時の突き合わせの網。`readNetIssues` が `repository`・`issue` で引く。消すと毎時 `github_events` を全部読む）・`otel_events_session`・`otel_spans_session`・`plan_shadow_issue_at`（網と見直しの記録を Issue で引く）。
- **手で流す問い合わせ**: 次のものは消す索引を使っていて、消した後は表を全部読む形になります（読む行が増えるだけで、答えは同じ。1 日に何度も流すものではない）。

  | 消す索引                                                                                                                  | 使っていた手で流す問い合わせ                                                                          |
  | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
  | `otel_events_name`                                                                                                        | `otel-cost-by-issue.sql`・`otel-stop-reasons.sql`・`cost-by-job.sql`・`rebuild-sessions.sql`          |
  | `otel_events_issue`                                                                                                       | `cost-by-job.sql`                                                                                     |
  | `github_events_pr`                                                                                                        | `rebuild-pull-requests.sql`・`rebuild-pr-revisions.sql`・`ignored-events.sql`・`d1-writes-by-day.sql` |
  | `plan_shadow_at`                                                                                                          | `d1-writes-by-day.sql`                                                                                |
  | `otel_metrics_name`・`otel_metrics_issue`・`otel_spans_issue`・`otel_spans_trace`・`otel_spans_name`・`github_events_sha` | どれも使っていない                                                                                    |

選ばなかったもの:

- **同じ回の細かい記録を、回ごとにまとめて 1 行にする（`otel_events`）**: `run_costs` と `cost-by-job.sql` は、`tool_result`・`api_request` の行の数を道具の数・API の数として数え、`api_request` ごとのモデルで回のモデルを決めます。まとめるとビューと問い合わせを作り直すことになり、まとめる前の行（今ある分）とまとめた行が混じる間の数え方も要ります。上の 2 つで 5 割を超えるので、今はしません。
- **`otel_metrics`・`otel_spans` を書かない**: どちらも Issue #271 の数に出てこない（送り手の設定で送っていない）ので、使わない索引を消すだけにしました。
- **`plan_shadow` を減らす**: 見直しの記録は分析に使う（工程の時間・見直しの時間・回の作り直し）ので、書く行は変えず、使わない索引だけを消しました。

## 利用記録の合計を入れる量（`otel_totals`。Issue #2366）

本番では測っていません。手元の D1 に、1 日 3,680 件（40 セッション × 92 件。上の見込みの約 3,700 行に合わせた）の作り物を 20 日分入れて数えました。

| 何を                  | 1 日分                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 書く行                | 約 400 行（合計 200 行 × 表と索引 1 つ）と、境目の 1 行。1 日の上限の約 0.4%。どのセッションも作業を 3 回伝え、PR を 3 つ作ると、約 1,840 行（合計 920 行）で約 1.8% |
| 読む行                | `otel_events` の全部と、約 4 万行（73,600 件の表で約 11 万行）                                                                                                       |
| 進める所の無い 1 時間 | 境目の 1 行を読むだけ                                                                                                                                                |

- 合計の行の数は、1 つのセッションが使ったモデル・サブエージェント・記録の種類の組で決まります。作り物では 1 セッションに 5 行です。API の呼び出しの分は、作業を伝えるか PR を作るたびに分かれます（後から作った PR にも結べるようにするため。[records.md](records.md) の「利用記録の合計」）。多めに見た 3 回と 3 つでも 1 セッションに 23 行で、元の記録の約 4 分の 1 です。
- **`received_at` に索引を足しません。** 足すと、記録 1 件ごとに書く行が 1 つ増えます（1 日に約 3,700 行）。全部を読むのは、追いついた後は 1 日 1 回だけです。30 日分だけが残るなら約 11 万行で、読む行の無料の枠（1 日 500 万行）の 3% ほどです。足りないのは書く行のほうです。
- 初めに溜まっている日数の分は、1 時間に 1 日分ずつ進めます。表が大きいまま追いつく間は、1 日に「表の行数 × 24」まで読みます（20 万行で約 480 万行）。ここに近づくほど表が大きければ、配る前に見直します。
- 費用の問い合わせは、ビューが合計と残った記録をつないでから結ぶので、読む行が増えます（同じ作り物で、`cost-by-model.sql` が約 2.2 倍、`cost-by-job.sql` が約 1.5 倍、`session-costs.sql` が約 1.2 倍。ほかは同じ）。手で流すものだけです。

## 今日の割合を見る（`GET /state` の `d1Writes`）

```json
{
  "d1Writes": {
    "since": 1797292800000,
    "rows": 5210,
    "writes": 14630,
    "limit": 1500000,
    "ratio": 0.0098,
    "tables": [{ "table": "otel_events", "rows": 3000, "indexes": 2, "writes": 9000 }],
    "uncounted": ["check_results", "check_totaled", "reviews"]
  }
}
```

- 毎時の突き合わせ（Cron）が、始めに表ごとの `rowid` の最大を読み、`reconcile_runs.d1_rowids` に残します（目印）。`GET /state` は、今日の 0 時（UTC）以前の最後の目印（無ければ今日の最初の目印）と今の `rowid` の差を、今日入れた行とみなし、「1 + 索引の数」を掛けて足します（`src/d1/d1-usage.ts`・`src/d1/core/d1-writes.ts`）。
- 読むのは `sqlite_master`・表ごとに 1 行・目印の数行だけで、行の多い表を数え直しません。
- `rowid` の差で数えられない表は `uncounted` に出し、`rows`・`writes` に入れません。`id INTEGER PRIMARY KEY`（`AUTOINCREMENT` なし）の表は `rowid` がその列の値になり、`check_results`・`check_totaled`・`reviews` は GitHub の ID（10^10 くらい）を入れるので、1 行で差が数百万になるためです（`src/d1/core/d1-writes.ts` の `ROWID_UNCOUNTED_TABLES`。全部のマイグレーションを当てたスキーマで、この形の表がこの 3 つだけであることを `test/worker/d1-writes.test.ts` が確かめる）。`check_results`・`reviews` の日ごとの数は `queries/d1-writes-by-day.sql` が時刻の列で数えます（`check_totaled` は時刻の列が無いので、数は下の「CI の時間の合計を入れる量」の見積もりで見る）。
- `GET /state` の `d1.writtenThisHour` も D1 の書き込みの数ですが、範囲と単位が違います（オーケストレーターが送り待ちからこの時間帯に流した文の数。`src/telemetry/state.ts` の説明）。
- `ratio` は `writes ÷ limit`（1 で上限）。上限は設定 `D1_DAILY_WRITE_LIMIT`（任意。無ければ 1500000。無料のプランなら 100000 に替える）。
- **少なめに出るもの**: 行の書き換え（`runs`・`pull_requests`・`sessions` の書き直し・受け箱の渡せた印など）と、マイグレーションの埋め直し（`UPDATE`）。**多めに出るもの**: 条件付きの索引（全部の行に書いたとみなす）。本当の数は Cloudflare のダッシュボードの D1 の Metrics（Rows written）で見ます。
- 目印がまだ無い（0029 を当てた直後で、毎時の突き合わせがまだ動いていない）間は、`since` が `null`・`ratio` が `null` です。0029 を当てる前に Worker を配った間は、毎時の突き合わせが `d1_rowids` の列を除いて記録を書くので（記録は落ちない）、目印が無いままです。
- 過ぎた日の分は `queries/d1-writes-by-day.sql` で見ます（表を全部読むので、1 日に何度も流さない）。

## CI の時間の合計を入れる量

毎日 0 時（UTC）の 1 回で、30 日たったチェックを合計に入れます（`src/reconcile/check-totals.ts`。表の意味は [records.md](records.md) の「CI の時間の合計」）。本番の D1 では測っていません。N は `check_results` の行、P はその日に 30 日たった対象の行です。

- **読む行**: `completed_at` の索引が無いので、3 つの文がそれぞれ `check_results` を主キーの順に全部読み、30 日たった対象の行ごとに控えを 1 行引きます。1 回で 3 ×（N + 30 日たった対象の行）まで、消す仕事が動いて 30 日分だけが残れば約 3N です。手元の D1 に 10 万行（30 日たった対象が約 4 万 6 千行）を入れて流すと、足すものが無い回で約 44 万行、1 つの文は 0.03 秒以内でした。索引を足すと、チェック 1 件ごとに書く行が増えるので足しません。1 日 1 回なら、読む行のほうが安く済みます。
- **書く行**: 控えに P 行、`check_day_totals` に PR と日の組ごとに 1 行、`check_first_ends` に版ごとに 1 行です。後の 2 つは主キーの索引があるので、新しい行は 2 行に数えます。1 つの版で 10 個のジョブが終わるなら、版ごとに 10 + 2 + 2 で 14 行まで、P の 1.4 倍です。
- **初めの分**: たまっている分は、1 回に 2 万行（5,000 行 × 4 つの batch）までで、残りは次の日に続けます。全部の行が別の PR の `check` という最悪でも 1 日 10 万行で、上の例なら約 2 万 8 千行です。

## 上限に当たった履歴を見る

自分で決めた書き込みの上限に、いつ当たり、何を絞り、いくつ捨てたかは、毎時の控えの `limitHits` で見ます（Issue #2338。残し方は [director.md](director.md) の「溜め置きの上限と書く量の絞り」）。

```sql
SELECT s.repository,
       json_extract(h.value, '$.day') AS day,
       json_extract(h.value, '$.limit') AS hit,
       datetime(json_extract(h.value, '$.at') / 1000, 'unixepoch') AS first_at_utc,
       json_extract(h.value, '$.effect') AS effect,
       json_extract(h.value, '$.targets') AS targets,
       json_extract(h.value, '$.dropped') AS dropped
FROM issue_snapshots s, json_each(s.snapshot, '$.limitHits') h
WHERE json_type(s.snapshot, '$.limitHits') = 'array'
ORDER BY day DESC, s.repository;
```

- `limit`（`hit`）は、`throttle`（1 日の書きの上限の 90% を超えて絞った）・`outbox`（溜め置きの上限）・`pace`（1 時間に D1 へ書く行の上限）です。`pace` は待たせただけなので、`effect` が `delayed`・`dropped` が 0 です。
- `dropped` は捨てた細かい記録の数です。絞っている間に書かなかった数え（`targets` の `sql-usage`）は、数えていないので入りません。
- `first_at_utc` が空の日は、時刻を残し始める前に捨てた日です。
- 行が出ないのは、当たった日が無いか、控えを置いた回に履歴を読めなかった（`limitHits` が `null`。次の毎時の控えで戻る）ときです。GitHub を読めない回は控えを置かないので、1 時間より遅れることがあります。

## マイグレーションの前に見積もる

当てる前に書く行の見積もりは、`scripts/estimate-d1-writes.ts` と `queries/table-row-counts.sql` で出します（Issue #299。手順は [setup.md](../runbooks/setup.md) の「D1 の表を作る」と `docs/runbooks/live.md`）。今日の残りは、`GET /state` の `d1Writes`（`limit − writes`。書き換えの分は入っていないので余らせる）か、Cloudflare のダッシュボードの D1 の Metrics（Rows written）で見ます。

`migrations/0029_fewer_writes.sql` は、先に当ててから Worker を配ります（書く行は数十行まで）。逆の順でも、配った Worker は `reconcile_runs` に `d1_rowids` の列が無ければその列を除いて毎時の記録を書くので、記録は落ちません（目印が無く、`d1Writes` の `since`・`ratio` が `null` のまま）。
