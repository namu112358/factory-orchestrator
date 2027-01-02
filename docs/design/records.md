# D1 の記録と問い合わせ

集計のために D1 に残す表と、その作り直し方・問い合わせの流し方です。

## 起動・着手・終わりの記録（D1）

集計のために、オーケストレーターが次の表に書きます（`migrations/0004_dispatch.sql`。時刻は UNIX 時刻のミリ秒）。

| 表                      | 1 行になるとき                                                                                                                                                                                    | 列                                                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routine_fire_attempts` | `/fire` を 1 回呼ぶ前（429・失敗のやり直しも 1 回ずつ）。結果を受けたら同じ行に書く（`called_at` は、呼ぶ前は始めてよいと決めた時刻、結果を受けたら受け手が `/fire` を呼んだ時刻に書き直す。#96） | `issue`・`run`・`job`・`result`（`fired`・`rate-limited`・`error`・`fatal`・`dropped-shadow`。結果が分からなければ NULL。`migrations/0006_pre_live.sql`）・`http_status`・`retry_after_seconds`・`session_id`・`called_at`                                                               |
| `routine_fires`         | 起動の依頼が終わりの形になった（起動した・あきらめた）。0019 から書かない（`runs` に移した。行は残す）                                                                                            | `id`（`<issue>:<run>:<job>`）・`issue`・`run`・`job`・`status`（`fired`・`failed`）・`session_id`・`failures`・`at`                                                                                                                                                                      |
| `routine_claims`        | 鍵と本文の形が合った `/claim` を受けた（取れなかったものも）                                                                                                                                      | `issue`・`run`・`job`（取れなければ NULL）・`claimed`（1・0）・`session_id`（名乗ったセッションの ID。`0006_pre_live.sql`）・`paste`（貼った指示文の版。前の指示文は NULL。`0062_claim_paste.sql`）・`received_at`                                                                       |
| `routine_dones`         | 合言葉が合った `/done` を受けた                                                                                                                                                                   | `issue`・`run`・`outcome`・`result`（`accepted`・`duplicate`・`stale`・`conflict`）・`received_at`・push の前のレビュー（`prereview_rounds`・`prereview_rejections`・`prereview_result`・`prereview_blocking`。`/done` の任意の項目 `prereview` の形の合う値。無ければ NULL。Issue #68） |
| `pair_runs`             | `pair` の付いた `/done`（`pr-created`）を受けた（回ごとに 1 行。呼び直しでは増えない）                                                                                                            | `issue`・`run`・`result`・`reason`・`minutes`・`received_at`。PR へは `pr_revisions` の `(repository, issue, run)` でつなぐ（`queries/pair-quality.sql`）                                                                                                                                |

## GitHub への書き込みの結果（D1、#62）

写しのキューの受け手（`src/dispatch/github-sync.ts`・`src/dispatch/ready.ts`）は、ラベルの写し・PR を Ready にする書き込みを 1 回受け取るたびに、D1 の `github_writes`（`migrations/0012_github_writes.sql`）に 1 行を書きます。本文・秘密の値は残しません。記録は要の道に入れないので、D1 に書けなくても受け手は止まりません（ログだけ）。

| 列                                            | 中身                                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`                                        | `label`（番のラベルの写し）・`ready`（PR を Ready for Review にする）                                                                      |
| `seq`・`pr`・`sha`                            | 写しの番号（`label`）・PR の番号と頭の commit（`ready`）                                                                                   |
| `result`                                      | `written`（書いた）・`unchanged`（もう Ready）・`stale`（古い頼み・古い写し）・`retry`（上限・5xx で受け直す）・`gave-up`（あきらめた）    |
| `http_status`                                 | 最後に受けた GitHub の応答の状態（呼ぶ前に決まった・通信の失敗は NULL）                                                                    |
| `graphql_error_type`・`graphql_error_message` | Ready の GraphQL の答えの最初の誤りの `type` と、`message` の先頭 200 文字（200 でも誤りが返ることがある）                                 |
| `attempts`                                    | キューから受け取った回数。10 回め（`wrangler.jsonc` の `max_retries` と同じ）でまだ受け直すなら、キューが黙って捨てる前に `gave-up` にする |

- あきらめた Ready は、オーケストレーターに知らせ（`readyFailed`）、Ready の失敗の人待ちにして `state:needs-help` を書きます（Mergify は draft を入れないので、待ってもマージされない）。
- あきらめたラベルの写しは、`GET /state` の `labelGaveUp` に出します（人待ちにはしない。人待ちの写しも、同じ理由で書けないことが多いため）。

## PR・PR の版・チェック・レビュー（D1、#79）

PR とその版（頭の commit）を実体の表に、チェックとレビューを事実の表に持ちます（`migrations/0016_pr_entities.sql`。設計は Issue #67 のコメント）。取り出しは `src/github/core/pulls.ts`、書くのはオーケストレーターです。

- 受け口は、`pull_request`（どの action も）・`check_run` の `completed`・`pull_request_review` の `submitted` から事実（`PrFact`。本文は入れない）を取り出し、`github_events` の `fact` の列と、受け箱（`director_inbox.pull`）に入れます。番の出来事にならない出来事（commit を積んだ `synchronize`・数えないチェックなど）も、事実だけをオーケストレーターへ渡します（`event` は `null`、Issue を引けなければ `issue` は 0。オーケストレーターに届かなければ受け箱に入れる）。
- オーケストレーターは、事実を台帳（`pulls`・`pull_revisions`）に書いてから番を決め、D1 に書く記録を送り待ち（outbox）に積みます。送り待ちは 2 段で流します。まず、まだ送っていない「すること」（起動・ラベルの写し・Ready）を送り待ちの量に依らず全部送り、その後で記録を 50 件ずつ D1 に書きます。D1 に書けない間に記録が溜まっても、番の移り・起動・ラベルの写しは進み、記録は次の出来事かアラームで書き直します（送った「すること」は送り直さない）。
- 事実だけの出来事は、オーケストレーターへ渡せなくても受け箱に入れられれば、受け口は 200 を返します（番は動かさない。毎時の Cron が渡し直す）。番の出来事は、今までどおり 500 を返します。
- `github_events` には、出来事の commit（`sha`）と、`pull_request` の差分の大きさ（`additions`・`deletions`・`changed_files`）も残します。今ある行は NULL のままです。

| 表              | 1 行                        | 書き方                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pull_requests` | PR                          | 書き直す。今の姿は `updated_at` の新しい出来事だけで直す（順が入れ替わっても、閉じた PR を開き直さない）。`ready_at` は最初に Ready になった時刻・`merge_sha` はマージしたときだけ                                                                                                                                                                                                            |
| `pr_revisions`  | PR の版（PR と頭の commit） | オーケストレーターが最初に見たときに `seq`（この PR の何番めか）と `run`（その時、Issue の今の回が AI の番で取られていれば、その回。その回が `pr-created`・`fixed` で終わった後 10 分の内も、その回。ほかは NULL）を決める。差分の大きさは分かったときに埋める。`seq` はオーケストレーターが見た順で、積んだ順とは限らない（後の commit のチェックが `synchronize` より先に届くと入れ替わる） |
| `check_results` | 終わったチェック            | 足すだけ（主キーは GitHub のチェックの ID。同じ出来事が 2 回届いても 1 行）                                                                                                                                                                                                                                                                                                                   |
| `reviews`       | 出したレビュー              | 足すだけ（主キーは GitHub のレビューの ID）。Pullfrog のものだけ、止める指摘・止めない指摘の件数を本文から数える（読めない書式は件数 NULL・`parsed` 0。本文の無い返事は数えず `parsed` NULL）。本文は残さない                                                                                                                                                                                 |

- 外部キーの制約は付けません。チェックやレビューが PR の出来事より先に届くことがあり、制約があると書き込みが落ちる（D1 の batch が丸ごと止まる）ためです。表の間は `pr`・`(pr, sha)` で結びます。
- Pullfrog の本文の数え方: 頭の引用（`> `）の 1 行めの印が `✅`・`ℹ️`・`P2` なら止める指摘は 0、`[!IMPORTANT]`・`P0`・`P1` なら続く引用の行の数（`### Blocking` があればその項目の数）。止めない指摘は `### Non-blocking` の下の上の段の項目の数です。止める指摘の数は、要約の行の数で近く数えたもので、行の指摘（P1 など）そのものは数えません（要約 1 行に 2 つの指摘がまとまると、少なく出る）。
- 台帳の `pulls` は、PR ごとに Issue・頭の commit・開いているかを持ちます。Issue の今の PR は、いちばん新しい（番号の大きい）開いた PR です。マージせずに閉じた PR（`pr-closed`）が今の PR でなければ、番は動かしません（前の PR を人が閉じても、今の PR の番は止めない）。直しの回数・合否の通った commit は、まだ Issue の行にあります（移すのは別の Issue）。
- ビュー `review_rounds` は、1 行 = PR の版で、差分の大きさ・CI のチェック（`check`）の結論と時間（`check_ms`。検査をジョブに分けた後は、まとめのジョブだけの数秒なので、CI の時間には使わない）・Pullfrog の合否と指摘の件数を出します（同じ版で何度か終わったものは、いちばん後のもの）。
- 4 つの表は、`queries/rebuild-pull-requests.sql`・`rebuild-pr-revisions.sql`・`rebuild-check-results.sql`・`rebuild-reviews.sql` で `github_events` から作り直せます。読むのは `fact` の列なので、0016 を当てる前に受けた行からは作れません。`run` は台帳が無いので `routine_claims`・`turn_transitions` から近い値を出します（同じミリ秒の前後は見分けない）。

## マージした PR のその後（`pull_outcomes`。Issue #901）

自動の範囲（`flow.json` の `scope`）を広げてよいかを数字で決めるために、マージした PR が「戻された」か「直しを生んだ」かを残します。割合は `queries/pull-outcomes.sql`、PR ごとの費用・直しの回数と並べた台帳は `queries/pull-ledger.sql` で出します。まず測るだけで、この数字で起動や範囲を自動で変えることはしません。

- **本文が名指ししたものだけを結びます。** 触った行から推すと、機能の追加や書き直しも「直し」に数えうるためです。書き漏れがあるので、割合は下限として読みます。
- 戻された: 戻す PR の本文の `Reverts #<PR>`（GitHub の Revert のボタン）か `This reverts commit <sha>`（`git revert`）。直しを生んだ: 本文の `原因: #<PR>` の行。どちらも行の全体がこの形のときだけ読み、コードの囲みと隠しコメントの中は読みません。
- 読むのは、PR が土台にマージされたときと、Issue が済んで（completed）閉じたときの本文だけです。途中の見立てを残さないためです。fork の PR と、書き込みの権限があると分からない人の Issue は読みません（公開のリポジトリでは、誰でも書けるため）。
- **人と進めた PR も残します。** 自動の PR と比べるためです。人ごとの成績は出しません。
- 戻した PR をさらに戻しても、最初の PR は「戻された」のままです。

## マージした PR の KPI（`pull_facts`）

ファクトリーがうまく回っているかを、自動マージ率・着手からマージまで・突き返しで見ます。PR ごとの値は `queries/pull-kpi.sql` で出します。

- **自動マージ率と、作るところから無人の PR を分けます。** 自動マージは「人が承認もマージもしなかった」だけで、人と対話して作った PR も入ります。1 つの数字にすると、無人でこなした割合に読めます。
- **着手は、AI の回が作った PR では、その PR に commit を積んだ最初の回が仕事を受け取った時刻、ほかの PR では最初の commit の時刻です。** 人との対話が始まった時刻は、1 つの会話で PR をいくつも作るので使えません。commit の前に調べた時間は入らず、その分短く出ます。
- **突き返しは、レビューのチェックか SonarQube Cloud が不合格にした commit の数です。** レビューの「変更を求める」は数えません。Pullfrog は、コメントだけのレビューで止めることがあるためです。同じ commit が両方で落ちても、直すのは 1 回なので 1 と数えます。CI の不合格は入れません。
- **GitHub から読みます**（`src/reconcile/pull-facts.ts`）。だれがマージしたか・最初の commit・記録を始める前の PR は、D1 の記録に無いためです。毎時、まだ無い PR を少しずつ足すので、過去の分も自分で埋まります（1 時間に 60 件まで。Workers の無料の枠では、外への呼び出しが 1 回の起動で 50 回までなので、数件ずつになる）。1 度書いた行は、題を残す前のものに題を埋めるほかは直しません。force push で消えた commit の不合格は、届いた記録（`check_results`）にある分だけ数えます。

## CI の時間の合計（`check_day_totals`・`check_first_ends`・`check_totaled`）

30 日たった `check_results` の行を消しても、`queries/ci-runner-time.sql` の 8 週の答えが変わらないように、答えに要る分だけを D1 に残します（`migrations/20270101124736_check_totals.sql`）。毎日 0 時（UTC）の毎時の仕事が入れます（`src/reconcile/check-totals.ts`）。

| 表                 | 1 行                      | 何のためか                                                                                                 |
| ------------------ | ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `check_day_totals` | リポジトリ・PR・日（UTC） | ジョブの時間の合計（ミリ秒）                                                                               |
| `check_first_ends` | PR の版                   | 待ち時間の中央値・95 パーセンタイルと `no_check` は、合計からは出せないので、版ごとの最初の `check` を残す |
| `check_totaled`    | 合計に入れたチェックの ID | 同じ行を 2 回数えないための控え。遅れて届いた行は控えに無いので、次の回で入る                              |

- 問い合わせは、合計と、控えに無い `check_results` の行を足して読みます。入れるのが遅れても、入れた行がまだ残っていても、答えは同じです。
- 足すことと控えは 1 つの batch で決まります。やり直しても、D1 を共有する Worker が重なっても増えません。
- 数えるジョブの条件を変えても、もう入れた分は前の条件のままです。行を消した後は、数え直せません。

`check_results` の行を消す仕事が守ること:

- 消してよいのは、`check_totaled` に ID がある行か、数える対象でない行だけです。対象かどうかは `src/reconcile/core/check-totals.ts` の `COUNTED_CHECK` に `IS NOT TRUE` を付けて見ます。`app_slug` は NULL のことがあり、`NOT (条件)` だと NULL になって、どちらにも入りません。
- `check_results` を消した後も、3 つの表は消しません。控えを消すと、もう一度届いた行が 2 回数えられます。

## PR の段階（`queries/pull-stages.sql`・`queries/pull-timeline.sql`）

1 つの PR のどこに時間と費用がかかったかを、記録から出します。表やビューにはしません。段階の分け方を変えたとき、過去の分も同じ数え方で比べるためです。ビューにすると、1 件だけ見るときも、費用の記録を全部読みます。

## PR と Issue の結びと、見立てと実際の比べ（`pull_issues`。Issue #1103）

始める前の見立て（危険度・手間）と、終わった後の実際を比べるために、PR を Issue に結びます。仕事ごとに 1 行のビュー `work_results` を分析に使い、見立てごとにまとめた表は `queries/estimate-vs-actual.sql`、PR ごとの見立ては `queries/pull-ledger.sql` で出します。管理画面に集計の画面は足しません（分析は、D1 を直に引く道具でするため）。

- **本文の結びの行から引きます。** 人と進めた PR は、ブランチの名前に Issue の番号が無いためです。ブランチから引けた PR は、その Issue だけに結びます。`Closes` の Issue があればそれだけ、無ければ `Refs` です（`Refs` は、大きい Issue の一部という意味でも使うため）。
- **毎時の突き合わせが、マージした PR の一覧から読みます。** 受け口で読むと、記録を始める前の PR と、マージの後に直した本文が抜けるためです。直した本文を合わせ直すのは、マージから 67 日までです。
- **自動の回の費用の割り方は変えません。** PR の台帳では、本文で結んだ PR に、その Issue の自動の回の費用を割り振りません（今までの PR の額が変わるため）。仕事ごとの比べでは、Issue のすべての回と、結んだ PR のセッションの費用を足します。
- 1 つの仕事は 1 つの Issue と数えます。1 つの PR に Issue がいくつもあれば、費用と突き返しを等分します（合計が元の記録とそろうように）。PR の台帳の危険度と手間は、いちばん重いものです。
- 見立ては、最初に付いた値とマージの時点の値を分けて出します。`tasks` に出来事ごとのラベルが残るので、後で変えても最初の値は消えません。始めた後に埋めた見立ても最初の値に入るので、付いた時刻（`estimated_at`）で見分けます。着手の決め方は、上の KPI と同じです。

## 指摘の記録（`findings`。Issue #1096）

同じ種類の間違いを繰り返していないかを数え、検査・手順書・設計のどれを直すかを選ぶために、検査とレビューの指摘を残します。毎時の仕事（`src/reconcile/findings.ts`）が、GitHub と SonarQube Cloud から読んで足します。繰り返されたものは `queries/repeated-findings.sql` で出します。

- **指摘の文章は残しません。** 台帳にはほかのリポジトリもあり、文章にはコードや秘密の値が混ざりうるためです。残すのは、検査・種類・ファイル・止めるか・答え・場所の URL だけで、中身は URL から読みます。規則の名前に見えない題（テストの名前など）も残しません。
- 出どころは 4 つです。落ちたチェックの注釈（`ci`）、Pullfrog の行への指摘（`comment`）と止めない指摘（`review`）、SonarQube Cloud の PR の指摘（`sonar`）。
- **CI の注釈は、題で検査を見分けます**（`.github/workflows/ci.yml` の「落ちた検査をまとめる」と `fallow` の段、`scripts/annotations.ts` が付ける）。題を変えるときは `src/reconcile/core/finding.ts` の `toolOf` も合わせます。題の無い注釈（終わりの番号だけ）は数えません。
- **レビューの種類は、Pullfrog に書かせます**（`.pullfrog/review.md` の「種類を書く」）。文章から推すと、数えるたびに変わるためです。書かれていなければ種類は NULL で、繰り返しには数えません。
- 答え（`answer`）は、行への指摘に付いた返事から読みます。「誤検知」で始まる返事は `false-positive`、ほかは `answered` です。返事の無いまま直した指摘は NULL のままです。
- SonarQube Cloud は、マージした PR を 1 度だけ読みます。開いている間は、指摘も、直ったかも変わるためです。鍵を持たないので、非公開のプロジェクトは読めず、0 件になります。
- 始めた日に読むのは、過去 30 日の分だけです。1 時間に、出どころごとに 20 件（行への指摘は 100 件）ずつ、新しい順に埋めます。
- commit（`sha`）は、チェック・レビュー・コメントが見た commit です。手を打った前か後かを分けるために残します。SonarQube Cloud の答えには commit が無いので NULL です。
- push の前に手元で突き返された分は、ここには入りません（`local_findings`）。
- ここは記録と集計だけです。原因を調べて改善を選ぶのは、この記録を読む側の仕事です。
- PR の数は、マージの数で割っていません。月ごとのマージの数が大きく変わると、減った・増えたを読み違えます。

## 回とセッション（`runs`・`sessions`。Issue #96）

回（Issue の 1 回の仕事）とセッションを、実体の表に持ちます（`migrations/0019_runs.sql`。設計は Issue #67 のコメント。PR の表（#79）の次）。

| 表         | 1 行                               | 書き方                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`     | 回（`issue`・`run`）               | オーケストレーターが送り待ちを通して書き直す。`job`・`requested_at`（起動を決めた時刻）・`fired_at`（`/fire` が通った時刻）・`claimed_at`・`ended_at`・`end_kind`（`done`・`expired`・`fire-failed`・`superseded`）・`outcome`（`done` のときの `/done` の終わり方）・`fire_failures`・`session_id`（`/fire` が返したセッション）。終わりは先に書いたものを残す |
| `sessions` | セッション（OTel の `session.id`） | `POST /otlp/v1/logs` が、記録を入れるたびに、そのセッションの `otel_events` から書き直す。`issue`・`run`（resource の `factory.issue`・`factory.round`。無ければ NULL）・`ccr_session_id`・`model`（いちばん多く API を呼んだモデル）・`first_at`・`last_at`                                                                                                    |

- 終わり方: `/done` を受けた回は `done`。見直しが回を終えたときは、期限切れなら `expired`、起動をあきらめたら `fire-failed`、人が止めたら `superseded`（台帳の `stopped`）です（`src/director/plan.ts` の `END_KIND`）。前の決まりの終わり方を `turn_transitions` から作り直す `queries/rebuild-runs.sql` は、見直しが決めた終わり（`expired`・`fire-failed`・`superseded`）を作り直せません（Issue #154 の PR に書いた残り）。
- D1 に書けない間も、番の移り・起動・ラベルの写しは進みます（#79 の 2 段の送り待ち。回の行は記録と同じ batch で書く）。
- 外部キーの制約は付けません（#79 と同じ。`/claim`・`/done`・OTel の記録は起動の依頼より先に届くことがある）。
- `runs` は `queries/rebuild-runs.sql` で `director_actions`・`routine_fire_attempts`・`routine_claims`・`routine_dones`・`turn_transitions` から、`sessions` は `queries/rebuild-sessions.sql` で `otel_events` から作り直せます。0019 は、この 2 つと同じ文で今ある記録から埋め、`routine_fires` の行で足りない値を補います。
- ビュー `run_costs` は、1 行 = 回で、その回のセッションの道具の呼び出しの数・その失敗の数・API の呼び出しの数・トークン・費用（米ドル。Claude Code の見積もり）・いちばん多く API を呼んだモデルを足します。その回のセッションは、`sessions` の `issue`・`run` がその回のものと、`issue`・`run` の無いセッションを `/claim` で名乗った ID（`routine_claims.session_id`）で結んだものです。
- ビュー `turn_intervals` は、1 行 = 番の区間（同じ Issue の隣り合う 2 つの移り）で、`turn`・`run`・`from_at`・`to_at`・`ms`・入った理由（`enter_reason`）・出た理由（`exit_reason`）を出します。まだ出ていない区間は `to_at` が NULL です。
- 回の列の名前は、`session_signals`・`otel_events`・`otel_metrics`・`otel_spans` でも `run` にそろえました（行は保つ）。外から届く名前（resource の `factory.round`・フックの知らせの `round`・`/claim` と `/done` の本文の `run`）は変えず、受け口が `run` の列に入れます。
- 配る順: Worker を先に配り、その後で 0019 を当てます。新しい Worker は、当てる前の D1 では回の列を `round` として書き、`sessions` を書きません（`src/d1/run-column.ts`）。オーケストレーターの記録は当てるまで送り待ちに溜まり、当てた後に書きます。逆の順（先に当てる）だと、前の Worker の知らせと OTel の記録の書き込みが、配るまで落ちます。前の Worker の `/signal` と OTLP の logs は、記録と受け箱の INSERT を同じ batch で流すので batch ごと落ち、生存の知らせもオーケストレーターに届きません（AI の番の期限が延びず、作業中の回が期限切れで出し直されうる）。

## 集計の問い合わせ（`queries/`）

`queries/` に、D1 の記録から集計を出す SQL を 1 つの問いに 1 つずつ置いています（SQLite の方言。各ファイルの先頭に、分かること・読み方・前提を書いています）。`wrangler d1 execute` で、そのまま流せます。

```bash
npx wrangler d1 execute routines-metrics --remote --command="$(cat queries/phase-durations.sql)"
```

- `--file` は使いません。`--remote` と合わせると取り込みの API を使い、SELECT の行を返しません。
- 手元の D1 に流すときは、`--remote` を `--local` に替えます（既定は手元です）。
- 記録はリポジトリ（`repository`）ごとです。リポジトリで絞る・分ける形は `docs/design/repositories.md` の「問い合わせで絞る・分ける」にあります（#135）。結果の使い方は `docs/results/cloudflare-factory-poc.md` にあります。
- テストは `test/worker/*-queries.test.ts`（問いのまとまりごと。`launch`・`plan`・`phase-durations`・`shadow-writes`・`review-fix`・`human-waits`・`otel`）で、同じ SQL のファイルを読んで、見本の行に流します。
