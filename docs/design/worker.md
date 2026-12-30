# Worker の口と動き

Worker が外に見せる口（道）と、オーケストレーターから外へ出る仕事（起動・GitHub への写し）の約束です。決め方は [director.md](director.md)、記録の表は [records.md](records.md) にあります。

## 受け口

どちらも、本文そのもの（Issue・PR の本文、コメントの文、タイトル）は残さず、番号・種類・時刻だけを D1 に残します。時刻は UNIX 時刻のミリ秒です。

例外は 2 つです。大きい Issue を分ける案は、認めた後に書き換えられないよう、文も `issue_splits` に残します（[director.md](director.md) の「大きい Issue の分割」）。もう 1 つは push の前に手元で突き返された記録のコメント（`.claude/hooks/push-report.mjs` が PR に書くもの）で、検査の出力とレビュー役の返事の文も `local_findings` に残します。何を何回指摘されたかを、PR をまたいで数えるためです（中身を残すのは持ち主の判断）。公開のリポジトリでは誰でも同じ形のコメントを書けるので、書き込みの権限を確かめられない人の分は残しません。コメントを消しても行は残るので、消すときは人が D1 の行も消します。

オーケストレーターへ渡す番の出来事の時刻（`at`）は、GitHub で起きた時刻（本文の `updated_at`・`closed_at`・`created_at`・`merged_at`・`completed_at`・`submitted_at`。`src/github/core/github.ts` の `githubEventTime`）です。読めなければ受けた時刻を使います。送り直し・届く順の入れ替わりでも前後が変わらないようにするためです（下の「古い出来事」）。`github_events` などの `received_at` は、受けた時刻のままです。

| 道             | 確かめること                                                                                          | 残す先                                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /github` | `X-Hub-Signature-256`（`GITHUB_WEBHOOK_SECRET` の HMAC-SHA256）。合わなければ 401                     | `github_events`・`tasks`（Issue の出来事だけ）・`local_findings`・`local_checks`（手元の記録のコメントだけ）・`pull_outcomes`（マージした PR のその後。[records.md](records.md)） |
| `POST /signal` | `X-Factory-Signal-Key: <鍵>`（`SIGNAL_KEY`。無ければ `Authorization: Bearer <鍵>`）。合わなければ 401 | `session_signals`                                                                                                                                                                 |

- `POST /github` は、`X-GitHub-Delivery`（配送の ID）と `X-GitHub-Event`（出来事の種類）を読みます。同じ配送の ID が 2 回届いたら、2 回めは入れずに 200（`{"stored":false,"duplicate":true}`）を返します。本文は JSON（`application/json`）と form（`payload=`）のどちらも受けます。
- 番の出来事にも PR・チェック・レビューの事実にもならず、Issue の出来事でもなく、捨てた理由も無い出来事（コメント・チェックの `created`・`in_progress`・`check_suite` など）は、`github_events` に残さず `{ "stored": false, "skipped": true }` を返します（手元の記録のコメントは `local_findings` と `local_checks` に写したうえで、同じ答えを返す。D1 の 1 日の書き込みの上限のため。Issue #271。[docs/design/d1-writes.md](d1-writes.md)）。土台のブランチへの `push`（土台が進んだ合図。Issue #270）も残しませんが、オーケストレーターへは渡します。
- `github_events` に残すのは、配送の ID・出来事の種類と action・Issue と PR の番号・ラベルの名前・チェックの名前と結論・レビューの種類・マージされたか・送った人のログイン名・受けた時刻です。
- `tasks` は、Issue の出来事を受けるたびに、その時点の `type:*`・`risk:*`・`effort:*` のラベルの値を写します（`effort:*` は接頭辞ごと `effort:low` の形で列 `difficulty` に入り、前からの難しさの値と見分ける）。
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

- 受けた出来事のうち番の出来事に直せるもの（`src/github/core/github.ts` の `toTurnEvent`・`src/ingest/core/signal.ts` の `signalToTurnEvent`）は、出来事・知らせを D1 に書いた後で、オーケストレーターへ直に渡します（Issue #249。D1 に書けなくても渡す。`docs/design/director.md` の「D1 に書けないとき」）。配送の ID は、GitHub は `X-GitHub-Delivery`、知らせは `signal:<乱数>` です。
- 他人が番を動かせないよう、次のものは番の出来事にしません（#62）: fork から出た PR の出来事・チェック（PR の頭と元のリポジトリが違う）、書き込みの権限の無い人の「変更を求める」レビュー（Pullfrog の `pullfrog[bot]` は数える。`author_association` が `OWNER`・`MEMBER`・`COLLABORATOR` でない書き手は、受け口が GitHub に書き込みの権限を聞き（`GET /repos/{owner}/{repo}/collaborators/{username}/permission`。読み取りのトークン `GITHUB_READ_TOKEN` を使い、答えはオーケストレーターが人ごとに 1 時間覚える）、`write` 以上なら数える。聞けなかったときは数えず、`github_events.permission_check` を `unverified` にする。#118。答え待ちの Issue への答えのコメントも同じく聞く。ただし聞けなかった答えは、オーケストレーターが見直しのたびに聞き直し、権限があれば後で答えとして数える。#782）、対象の commit が PR の頭でないレビュー。
- `author_association` で数えず `unverified`（聞けなかった）になったレビューは、GitHub の画面から送り直しても数え直しません（同じ配送の ID は重複として捨てる）。新しいレビューで出し直してください（#118）。
- マージせずに閉じた PR は `pr-closed`、CI か Pullfrog の合否が `cancelled`・`action_required` で終わったチェックは `check-halted` にし、見直しの合図にします（Codacy の `action_required` は、直せば通る指摘なので `ci-failed`。`GATE_CHECKS` の `failsWith`）。見直しは、PR が閉じた・チェックが止まったことを今の姿で読み、人待ちにして `state:needs-help` を書きます（レビューの起こし直しは起動しない）。`neutral`・`skipped` は直しません（失敗ではなく、通ってもいないので Mergify は入れない。レビュー待ちの期限で起こし直した後、人待ちになる）。
- オーケストレーターへ渡せなかったら、受け箱（`director_inbox`）に「渡せていない」（`forwarded_at` が NULL）行を入れて 500 を返します。同じ配送の ID が送り直されたら、重複として 200 を返しつつ、オーケストレーターへ渡し直します。送り直しが来なくても、毎時の Cron（`scheduled`）が、受けた順に渡し直します。オーケストレーターは配送の ID で重複を捨てるので、渡し直しても状態は 2 回変わりません。
- 毎時の渡し直しは、1 つ渡せなくても止めずに次へ進みます。失敗した行は失敗の回数（`attempts`）と理由（`last_error`）を数え、5 回（`src/d1/core/retry.ts`）続いたら飛ばして印（`skipped_at`）を付けます。100 行ずつ読み進め、1 回に試すのは 1000 行までです（残りは次の回）。
- 受け口が断ったリクエスト（4xx）は、`rejected_requests`（`migrations/0007_rejections.sql`。口 `otlp-traces` は `0009_rejections_traces.sql`、口 `owner` は `0013_rejections_owner.sql` で足した）に、1 分ごと・口・メソッド・状態・理由（`no-key`・`bad-key`・`bad-signature`・`bad-body`・`bad-type`・`too-large` など。`src/ingest/core/rejection.ts`）・鍵の来方（専用のヘッダ・`Authorization: Bearer`・それ以外・無し）ごとの数として残します。ヘッダ・鍵・本文・クエリ・IP・User-Agent の値は残さず、書き込みに失敗しても応答は変えません。内訳は `queries/rejections.sql` で見ます（テストは `test/worker/rejections.test.ts`）。

## 毎時の突き合わせ

毎時の Cron は、渡し直しの後で、開いている Issue の一覧（100 件ずつ 5 ページまで）を読み、次の Issue をオーケストレーターの急がない見直しに積みます（`src/reconcile/reconcile.ts`。オーケストレーターの `planSweep`。[docs/design/director.md](director.md) の「毎時の突き合わせ」）。落ちた Webhook は、ここで拾います。

- 開いていて、合図のラベル（`next:refine`、または `next:implement`）か、自動で付けるラベル（`state:working`・`state:needs-*`）がある Issue。
- オーケストレーターの台帳に、終わっていない回・解いていない人待ちがある Issue と、前の見直しで終わり・人が進めている以外だった Issue。
- 一覧の答えが 200 でも配列でなければ、API の失敗としてその回を諦めます。GitHub の API が失敗した・上限に当たった（429、または 403 で `x-ratelimit-remaining` が `0`）ときも諦めますが、台帳の Issue は見直しに積みます（見直しが 1 本ずつ読む）。
- `GITHUB_READ_TOKEN` か `GITHUB_REPOSITORY` が無いときは、GitHub を読まずに飛ばし、`status` を `skipped` にして記録します。
- 1 回の突き合わせは、D1 の `reconcile_runs` に 1 行残します（`issues`・`api_calls`・渡し直しの数。前の決まりの `prs` は NULL、`fixes`・`records` は 0。`reconcile_fixes` には書きません）。

## 配った後の見張り

配布は人が始めるだけで、その後に失敗が増えても、誰も気付けませんでした。毎時の仕事の終わりに、動いている版が変わったかを見て（`deploy_watches`）、変わっていたら 24 時間、配る前の 7 日と比べます。はっきり悪くなったときだけ、まとめのチャンネルに 1 通出します（`src/reconcile/deploy-watch.ts`。しきい値は `src/reconcile/core/deploy-watch.ts`）。

- **戻すのは人です。** 失敗が増えた原因が GitHub や Claude の側にあると、戻しても直らないためです。
- 版は commit ではなく Cloudflare の版の ID で見ます。値だけを変えた配布（トークンの抜けなど）と、前の版に戻した配布にも気付くためです。戻した後の版も、新しい配布として見張ります。
- 比べるのは割合です。配る前の 7 日と配った後では長さが違い、数では比べられないためです。渡せなかった出来事（受け箱）だけは、渡せた数を残していないので、1 時間あたりの数で比べます。
- 記録が少ない・1 時間だけ・1 つの Issue だけの失敗では知らせません。外れの知らせが続くと、読まれなくなるためです。受け箱だけは、1 つの Issue の出来事でも数えます（渡せないのはオーケストレーターの側の不具合で、Issue によらないため）。そのぶん、起動や書き込みの少ない日の不具合には気付けないことがあります。毎時の突き合わせは仕事が無い日も動くので、トークンや D1 の読みの不具合は数時間で分かります。
- 使用量の上限（429）で待った起動は、配布と関係なく起きるので数えません。
- D1 を共有する別の Worker が受け持つリポジトリは数えません（毎時の仕事と同じ判定）。相手の側だけの失敗を、この配布のせいにしないためです。
- **毎時の仕事が動かない・D1 に書けない不具合には気付けません。** 見張り自身がその上で動くためです。

### 判定のチェックの見張り

PR の危なさを Claude に判定させるチェックは、API の上限やキーの失効で動かなくなると、判定の無い PR が人の確認に回るだけで、止まったことがだれにも届きません。毎時の仕事で D1 のチェックの記録（`check_results`）を読み、止まったときと直ったときに、まとめのチャンネルに出します（`src/reconcile/judge-watch.ts`。しきい値は `src/reconcile/core/judge-watch.ts`、見るチェックの名前は `src/flow/core/rules.ts` の `JUDGE_CHECK_NAMES`）。

- **見る名前のジョブの約束: 危ないという判定でも成功で終わり、判定できなかったときだけ失敗する。** 危ないという判定で失敗するチェックを足すと、外れの知らせが出ます。
- **判定する側とは別の所から見ます。** 丸ごと止まった側は、自分では知らせられないためです。代わりに、この Worker が止まっている・チェックの Webhook が届かない間は気付けません。
- 1 つの PR だけの失敗では知らせません。差分が大きすぎるなど、その PR だけの理由があるためです。
- **直ったと読むのは、落ちていた PR で通ったときだけです。** 依存の更新のように Claude に聞かずに決まる PR は、止まっている間も通るためです。落ちた PR を 1 つも流し直さないと、直った知らせは出ません。
- 3 日より長く間の空いた失敗は、別の止まりとして数え直します。落ちた PR を流し直さないまま直っていることもあるためです。直ったと読むのは、どの止まりで落ちた PR でもよく、知らせは 1 通にまとめます。
- 止まっている間は、新しい失敗のあった日に 1 通までです。印の表は持たず、知らせの ID で重なりを捨てます。

### 配布の記録

見張りが版の変わりに気付いたとき、D1 の `deploys` に 1 行足します。配布の前と後で数字が変わったかを、分析で比べるためです。

- **配りのワークフローではなく、動いている Worker が書きます。** 手で配った・Cloudflare の画面で戻した配布も残すためです。代わりに、毎時の仕事の間に 2 回配ると、後の 1 回だけが残ります（差分は、残っている前の行からつながる）。
- **入った PR は写しません。** 前の行の commit との差分を GitHub で見れば分かるためです。Cloudflare と GitHub にも配布の記録はありますが、Cloudflare の側には commit も手順書の違いもありません。
- **手順書の指紋を付けます。** `docs/jobs/` と `docs/routine/entry.md` は Worker に束ねて渡すので、マージではなく配布で切り替わります。手で貼る指示文（`docs/routine/prompt.md`）の貼り替えは残りません。
- 管理画面の Worker は、いつも本体と同じ commit で続けて配るので、別に残しません。

## オーケストレーター

オーケストレーター（`Director`。名前 `main` の 1 つだけ）は、GitHub の今の姿を読んで決めます。決め方・台帳・送る口・記録の表は [docs/design/director.md](director.md) にあります。

| 外に見せる口（RPC）                     | すること                                                                                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receive({ deliveryId, issue, event })` | 出来事を「この Issue を見直せ」という合図として受ける（PR・チェック・レビュー・人の事実は台帳と D1 に書く）。生存の知らせは、回の行に最後の生存の時刻を書くだけ |
| `planSnapshot()`                        | Issue ごとの見直しの答えの一覧（`GET /state` が使う）                                                                                                           |
| `planSweep(issues)`                     | 毎時の突き合わせ。渡された Issue と台帳の Issue を急がない見直しに積む                                                                                          |
| `restateStopped()`                      | 毎時の控えに動き出す時刻が無いときに呼ばれる。見直しが止まっている間だけ、その時刻を控えに書き直す                                                              |
| `alarm()`（Cloudflare が呼ぶ）          | 時刻の来た見直しを流す（読む → 決める → 台帳と差分を書く）。期限は「次に見直す時刻」として積んである                                                            |

- 影かどうかは、`wrangler.jsonc` の `vars` の `DIRECTOR_MODE` で切り替えます。`"live"` のときだけ、することを `src/dispatch/dispatch.ts` の `sendActions` に渡し、Queues に送ります。ほかの値は影で、することを D1 の `director_actions` に書くだけです（`shadow` = 1）。
- 影かどうかは、**決めた時**に「すること」ごとに持ちます。送るのは、決めた時も送る時も `"live"` のものだけです。影の間に溜まった記録は、`"live"` に替えた後に書き直しても送りません。`"live"` で決めた後に影へ戻したものも送りません（戻すときに止まるように）。
- キューの受け手も、届いた時に影かどうかを読みます。`"live"` の間にキューへ入り、429 などで遅れて届いた依頼でも、影へ戻した後なら `/fire` も GitHub も呼ばずに受け取ります（起動の依頼は `routine_fire_attempts` に `dropped-shadow` として残し、ラベルの写しはログに残す）。
- 台帳と書くはずの記録は、1 つのトランザクションで SQLite に入れてから D1 に書きます。D1 に書けなかった記録は SQLite に残り、1 分後のアラームか次の出来事で書き直します。
- 前の決まり（番の判定・期限切れ・関門の `admit`・こだまの見分け・古い出来事の決まり）と影（`PLAN_SHADOW`）は、Issue #154 で消しました。

## Routine の起動（`FIRE_QUEUE`）

`"live"` のときの「Routine の起動を頼む」は、起動のキュー（`routines-metrics-fire`）に `{ "issue": 7, "run": 2, "job": "implement" }` を入れます。受け手（`handleFireBatch`）は、オーケストレーターに始めてよいかを聞いてから `/fire` を呼びます。

- **依頼は Issue・回・仕事の 3 つで一意**です。オーケストレーターが依頼ごとに、起動したか・あきらめたか・セッションの ID を SQLite に持ち、終わりの形になったら D1 の回の行（`runs`）にも書きます（`routine_fires` には、0019 から書かない。表と前の行は残す）。もう起動した依頼・その回をもう待っていない依頼（回が進んだ・回が取られた）は、呼ばずに受け取ります。別の受け手が起動している間（2 分）と、429・失敗で遅らせて待っている間は、依頼に印を付けたままにし、同じ依頼が来たら印が切れる時刻まで後へ回します。だから、同じ依頼を 2 回受けても `/fire` は 1 回です（オーケストレーターが送る口に渡せず、同じ依頼をもう一度送ったときも同じ）。
- `/fire` の本文の `text` は、`issue`・`run`・`repository`・`claim_url`・`claim_token` だけの JSON です（形は `docs/routine/prompt.md` の「前提」）。指示の文は入れません（起動したセッションでは、信頼できないデータとして扱われる。何をするかは、Routine が Worker から取る手順に書く）。
- ヘッダは `Authorization: Bearer <口のトークン>`・`anthropic-version: 2023-06-01`・`anthropic-beta: <ROUTINE_FIRE_BETA>`（空なら付けない）です。
- 起動の口は、回の持ち主の口の並び（人ごとの秘密の値 `ROUTINE_FIRE_PORTS_<ログイン名>` に登録のある人。1 人 3 つまで）か、既定の口の並び（`ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN` と `ROUTINE_FIRE_PORTS_DEFAULT`）です。オーケストレーターが始めてよいと答えるときに口の名前を決め、受け手がその口の URL とトークンを引きます。先頭の口が 429・やり直しても無駄な答え・続く 5xx を返したら、次の口で起動します。人の口がどれも使えなくても既定の口には移らず、どの口も使い切ったら人待ち（起動の失敗）にします。429 は口ごとに数え、その口の依頼だけを待たせます。口の並びは、リファインメント（`next:refine`）と実装（`implement`。直し・レビューの起こし直しも）の種類ごとにも書け、書いていない種類の仕事は起動せずに人待ち（起動の失敗）にします（Issue #125・#128・#129。`docs/design/routines.md`）。
- オーケストレーターは、始めてよいと答えるときに、その試みを D1 の `routine_fire_attempts` に結果の分からない行（`result` が NULL）として書いてから返し、結果を受けたら同じ行に結果を書きます。`/fire` の後、結果を渡す前に受け手が落ちた試みは、NULL のまま残ります（空振りの割合で、起動に数える）。
- 以下の 429・5xx・4xx の扱いは、口ごとです。控えの口があれば、429・やり直しても無駄な答え・同じ口で 5 回続いた 5xx の後は、次の口に移ります（`docs/design/routines.md` の「次の口に移るとき」）。あきらめるのは、どの口も使い切ったときです。
- **429** は、その口を `Retry-After`（秒数か日付。無ければ 60 秒。24 時間まで）の間待たせます。どの口も待っていれば、いちばん早く空く時刻まで遅らせて受け直します。依頼は消しません。429 は失敗に数えません。
  - 待つ間は、取るまでの期限で出し直しません（起動を待つ回は、起動を待つ上限で見直す）。
  - 最初に起動を試みてから 1 時間（`MAX_FIRE_WAIT_MS`）を過ぎたら、起動をあきらめ、回を起動の失敗で終えて、見直しで人待ち（`state:needs-help`）にします。429 の結果を受けたとき・始めてよいかを聞かれたとき（`beginFire`）にも上限を見ます（Retry-After が長くても、上限の後には呼ばない）。
- 起動できたら、取るまでの期限（15 分）を、起動できた時刻から数えます（起動が遅れた分だけ、セッションの持ち時間が減らないため）。
- **5xx・408・通信の失敗**は、30 秒から倍に延ばして（15 分まで）同じ口で受け直します。同じ口で 5 回続いたら、その口を使い切って次の口に移ります。ほかの 4xx（401 など）は、やり直しても無駄なので、その口をすぐに使い切ります。送り先・トークン・`WORKER_PUBLIC_URL` が置かれていないときも同じです。どの口も使い切ったら起動をあきらめ、回を起動の失敗で終えて（`runs` の `end_kind` が `fire-failed`）、見直しで人待ちにして `state:needs-help` を書きます。
- 受け直すたびに Queues のやり直しの回数が増えるので、起動のキューの `max_retries` は上限の 100 にしています。

## GitHub への写し（`GITHUB_SYNC_QUEUE`）

`"live"` のときの「ラベルを写す」は、写しのキュー（`routines-metrics-github-sync`）に `{ "issue": 7, "add": [...], "remove": [...], "seq": 3 }` を入れます。受け手（`handleGithubSyncBatch`）は、GitHub の REST API で外してから付けます（`DELETE /repos/{owner}/{repo}/issues/{n}/labels/{name}` → `POST /repos/{owner}/{repo}/issues/{n}/labels`）。

- 写しは、見直しで決めた今の姿との差分です（`src/director/core/label-of.ts` の `writesOf`）。オーケストレーターが書くのは `state:working` と `state:needs-*` だけで、人の入力（`next:*`）は、決まった場面のほかは書きません（[docs/design/director.md](director.md) の「状態の名前とラベル」）。付けるのが先、外すのが後です（Issue #66）。外すのは、付けた後の答え（POST が返すラベルの一覧）でまだ付いているものだけです。付けるものが無い写しは、先に `GET /repos/{owner}/{repo}/issues/{n}/labels` で付いているラベルを読み、まだ付いているものだけを外します。
- `seq` は、オーケストレーターが Issue ごとに付ける写しの番号です。受け手は書く前にオーケストレーターに聞き（`beginLabel`）、もっと新しい写しがある・もう書いた写しは捨てます。同じ Issue の別の写しを書いている間（3 分）は、後で受け直します。書き終えたら（書けなくても）オーケストレーターに知らせます（`endLabel`）。5xx で遅れた古い写しが、新しい写しの後に GitHub を上書きすることはありません。書き終えないまま 10 分過ぎた写しは、次の見直しで送り直します。

- 外すときの 404（もう付いていない）は成功に数え、付けるのは付いていても同じ結果なので、同じ写しを 2 回受けても結果は同じです。
- 上限（429、または残りが 0 か `Retry-After` 付きの 403）は `Retry-After` か上限が戻る時刻まで、5xx は間を空けて受け直します。ほかの失敗は記録して受け取ります。`max_retries` は 10 です。
- 受け取るたびに、結果を D1 の `github_writes` に残します（[records.md](records.md) の「GitHub への書き込みの結果」）。
- トークンは、GitHub App（`GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`）があれば、使い道の権限に絞ったインストールのトークン、無ければ `GITHUB_WRITE_TOKEN` です（[setup.md](../runbooks/setup.md) の「秘密の値を置く」）。リポジトリは `vars` の `GITHUB_REPOSITORY`（`owner/repo`）です。

### 証拠が古くなった印

人が差分でなく証拠を見て承認できるように、証拠が今のコードのものかを見えるようにします。PR に commit が足されたときと Ready になったときに、受け口が写しのキューに頼みを積み、受け手（`src/dispatch/evidence.ts`）が、古ければ証拠の先頭に印を出します。

- どの commit の証拠かは、証拠の文に書かれた SHA から読みます。GitHub の `commit_oid` に結ぶと、次の push の後に既定の一覧から証拠ごと消えるためです。書かれた SHA が PR に無ければ、rebase で外れた commit とみて、GitHub に残っているものと比べます。
- 証拠の commit と頭を直に比べず、それぞれが土台に足した変更どうしを比べます。直に比べると、土台を取り込んだだけで、ほかの PR の変更まで数えます。それで違ったファイルも、2 つの commit で中身が同じなら外します（積む PR の下の層がマージされると、下の層の変更が土台の側に移るため）。
- 迷うときは「古い」に倒します。土台がすぐ近くの行を変えた後に commit も足したときと、GitHub が差分を省く大きいファイル（lockfile など）を土台も変えたときは、PR の中身が同じでも印が出ます。rebase で取り込んだとき（近くの行）と、積む PR の下の層と同じファイルをほかの PR も変えたときも同じです。
- 見落とすのは、手順書のように `.md` が動きを決めるときです。文書だけの変更で毎回置き直させないほうを取りました。
- 文書とテストだけの変更では印を出しません。動きに関わるかはファイルの名前だけで決めるので、振る舞いを変えない整理でも印が出ます。変わったファイルの名前を印に並べ、見る人が決められるようにします。
- 必須の検査にはしません。マージの条件は変わりません。
- PR のコメントでなく証拠そのものに書くのは、証拠だけを見る人が見落とさないためです。セッションが同時に置き直した証拠を上書きしないよう、書く直前に読み直します（読み直してから書くまでの一瞬は残る。上書きしても、GitHub に前の版が残る）。

### 承認の要否のチェック

PR が持ち主の Approve を待つか（[classify.md](../jobs/classify.md)）を、本体の Worker が判定し、App の名前のチェック `merge-approval` に書きます（`src/dispatch/approval-check.ts`）。Mergify（`.mergify.yml`）は、これが success でない PR を、持ち主の Approve まで列に入れません。

- Worker に置くのは、型（慎重型・自律型）をリポジトリごとの設定 `MERGE_MODE` から読めて、ほかのリポジトリでも、ワークフローを置かずに同じ判定を使えるためです。GitHub Actions で判定していたときと違い、判定に使うのは配った版だけで、PR の中身では変わりません。判定を変えた PR は、配ってから効きます。設定の無いリポジトリには書きません（台帳を読めない間と、`settings` が壊れて Merge Mode も読めないときの AI の回の PR を除く）。Worker に置いた値は、台帳に行の無い環境変数のリポジトリだけに効きます。行があれば行の設定だけを読むので、管理画面の表示とずれません。台帳を読めない間は、行の値が分からないので、慎重型で判定します。
- AI の回の PR が、リポジトリの設定 `PROTECTED_PATHS` のファイルを変えていれば、区分によらず待たせます（[repositories.md](repositories.md) の「AI の回に変えさせないファイル」）。
- その理由で待つ PR のレビューは、チェックを書いた後に、ここから回の持ち主に頼みます（Issue #1609）。Ready にする頼みから頼まないのは、差分と設定を読まないと分からず、Ready の後の push や、後から読めなくなった設定でも待つためです。頼むのは PR ごとに 1 回で、D1 の `pull_people_writes` で見分けます（`requested_reviewers` は、レビューが出ると消える）。記録を読めないときは頼まず、毎時の判定し直しに任せます。依頼に失敗しても、書いたチェックは変えません。
- 開いている PR は、毎時の突き合わせで判定し直します（`src/reconcile/approval-recheck.ts`）。型を替えたときは、PR に何も起きなくても答えが変わるためです。同じ答えがもう付いていれば書きません。
- App に Checks の Read and write が要ります。無ければチェックは付きません。付かない PR は持ち主を待ちます。本体の Worker が止まっている間も同じで、持ち主の Approve があればマージできます。

### マージの決まりのチェック（Trunk Merge Protection）

`.mergify.yml` の `merge_protections` を満たすか（[merge-protections.md](merge-protections.md)）を、本体の Worker が判定し、App の名前のチェック `Trunk Merge Protection` に書きます（`src/dispatch/merge-protections.ts`）。Trunk を使うリポジトリのための機能で、リポジトリの設定 `TRUNK_MERGE_PROTECTION` を `true` にしたときだけ動きます。Mergify を使うリポジトリは Mergify に任せ、移す前に答えを比べたいときだけ入れます（マージの条件は、必須チェックを人が替えるまで変わりません）。Merge Mode が決めるのは「人の承認が要るか」だけで、このチェックは、それも条件の 1 つとして読みます。設定に `auto_merge_conditions` があれば、自分で列に入れるはずの PR か（Trunk Auto Merge）も、チェックの中身に出します。条件に合うかで合否は変わりませんが、この条件を読めなければ、設定全体を読めないので通しません。

- 判定し直すのは、PR・レビュー・チェックの組の終わりの出来事と、毎時の突き合わせと、設定を変える PR がマージされたときです。commit status が付いたときと、PR を通さずに main の設定が替わったときは、次の毎時まで古い答えが残ります。同じ答えは書きません。
- 1 件の判定で GitHub を 12 回から 25 回ほど読みます。Workers の無料の枠は外への呼び出しが 1 回の起動で 50 回までなので、キューの 1 回の受け取りで判定するのは、リポジトリごとに 1 つの commit だけにし、ほかは 10 秒ずつ空けて積み直します。
- App の権限は承認の要否のチェックと同じです。非公開のリポジトリでは commit status とワークフローの実行を読めないので、「判定できない」になります。

### 自分で列に入れる（Trunk Auto Merge）

決まりをすべて満たし、`.mergify.yml` の `auto_merge_conditions` にも合う PR に、App が `/trunk merge` とコメントし、Trunk の列に入れます（`src/dispatch/trunk-enqueue.ts`）。リポジトリの設定 `TRUNK_AUTO_MERGE` と `TRUNK_MERGE_PROTECTION` が `true` で、`MERGE_QUEUE_CHECK` を `none` にしたときだけ動きます。Trunk は PR に列のチェックを付けないので `none` にし、既定（Mergify の列）のままなら、2 つの列に入れないように動きません。

- API でなくコメントにしたのは、API の鍵が Trunk の組織の全部のリポジトリに効くためです。Trunk は、許していない bot のコメントを断るので、先に Trunk の組織の設定の Bots で、この App の bot を許します（組織の管理者だけができる）。
- 頼むのは、頭の commit ごとに 1 回だけです。人が列から外した・列のテストで落ちた PR を、同じ commit のまま入れ直さないためです。もう一度入れるときは、人が `/trunk merge` と書くか、commit を足します。commit を足しても入れたくない PR は、draft にするか、決まりで止めます（会話で進めた bot の PR は、draft でも検査が通ると Ready になるので、`next:human` を付ける。`docs/design/director.md` の Issue #1596）。
- 頭の commit がほぼ同時に 2 回判定されると、コメントが 2 つ付くことがあります。その後は増えません。bot を許す前に断られた PR も、同じ commit では頼み直さないので、許した後に人が `/trunk merge` と書きます。
- 書く直前に、判定した commit のまま開いているかを確かめます。その後の push で、`auto_merge_conditions` にだけある条件から外れることは止められないので、必ず守る条件は `merge_protections` に書きます。
- 入れた後に決まりを満たさなくなった PR を止めるのは、Trunk の側です（必須チェックに `Trunk Merge Protection` を入れておく）。
- GitHub の Allow auto-merge は使いません。

## だれの操作か（Issue #70）

持ち主（人）・Routine のセッション・自動の書き込みが同じ GitHub のアカウントで動くことがあります。受け口は送り手（sender）で出来事を捨てません。オーケストレーターは出来事を見直しの合図にするだけで、自動の書き込みの Webhook も、見直しが今の姿を読み直すだけです（前の決まりの「こだまの見分け」は Issue #154 で消しました）。捨てた出来事は、`github_events.ignored` に理由（`no-permission`・`fork`・`wrong-app`）を残します（`migrations/0015_actor.sql`）。

## Issue のラベル付け

Issue が作られると、受け口がラベル付けのキュー（`routines-metrics-issue-label`）に番号を積み、受け手（`src/dispatch/issue-label.ts`）が、題と本文を AI に渡して、危険度・手間・優先度を 1 つずつ選ばせます。基準は `docs/jobs/assess.md` に、管理画面で足した指示を足したものです（[console.md](console.md) の「ラベル付けの指示」）。

- **登録があれば判定用の Routine にさせ、使えないときだけ Claude API に聞きます**（[routines.md](routines.md) の「判定用の Routine」）。請求を抑え、キーの無いアカウントでも付くようにし、片方が止まっても続けるためです。渡すもの（基準・題と本文）と答えの確かめは同じ関数で決め、どちらで選んだかを `source`（`routine`・`claude`）に残します。どちらの登録も無ければ、何もしません。
- **Routine を起動するのは、書き込みの権限がある人と、入れた GitHub App の bot が作った Issue だけ**です。公開のリポジトリではだれでも Issue を作れ、起動の上限と契約の枠を使い切られると、実装まで止まるためです。GitHub の `author_association` では、読むだけの協力者を見分けられないので、持ち主のほかは権限を聞きます。権限が無い・聞けないときは、キーがあればキーで見立てます。
- **Issue の多い時間に、キーに回るのはふつうの動き**です。起動は 1 つの Routine で 1 時間に 30 回までで、危なさの判定とも分け合います。
- **使う答えは、先に残した 1 つだけ**です。期限の間際に届いた Routine の答えと、重なった依頼の答えが、別々のラベルを付けないよう、D1 の行がまだ選ばれていないときだけ書き、負けたほうは、先に選ばれたものを使います。Routine の答えを受けたときに GitHub に書けなければ、期限に受け直した依頼が、聞き直さずに付けます。
- **答えを待つ間に、自動のリファインメントが、見立ての無いまま拾うことがあります**。待ちは 1 回の起動で最大 20 分（使えるキーが無ければ、起動し直す分だけ延びる）で、その間に毎時の突き合わせが来ると、範囲の外の枠と真ん中の並びで数えます。確定はリファインメントの回がするので、待たせません。
- **付けるのは仮の見立て**です。確定は、今までどおりリファインメントの回がします（[director.md](director.md) の「見立ての確定」）。書く直前にラベルを読み直し、まだ 1 つも付いていない種類だけに付けるので、人が付けたもの（`priority:p0` も）と確定した見立ては変わりません。
- **分割で作った子の Issue には付けません**。危険度と手間は案の中で決まっていて、優先度は、前提を結んだ後に付きます。
- **キューを分けた**のは、Claude API が遅い・止まっている間も、GitHub への写しを待たせないためです。
- **本文は、だれでも書けるデータ**として渡します。AI に道具は渡さず、答えは一覧の値だけに縛り、書く前にこちらでも確かめます。本文の指示に従ってしまっても、起きるのは、一覧の中の違うラベルが付くことまでです。書いた人の権限の確かめ（自動で拾うか）は、ラベルとは別に働きます。
- **既定では付けず、選んだものを記録するだけ**です。リポジトリの設定 `ISSUE_LABEL_WRITE` を `true` にし、動かし方が `live` のときだけ付けます（Pullfrog の見立てと比べてから入れるため）。`paused` では、Routine も Claude API も呼びません。
- **Claude API の費用の上限は、[Claude Console の月の上限](https://platform.claude.com/docs/en/manage-claude/workspaces#setting-workspace-limits)で持ちます**。付けられるのは組織か workspace で、キー 1 つずつには付けられないので、ほかの用途と分けるなら、ラベル付け用の workspace を作り、そのキーを登録します。こちらでは、呼ぶ回数に上限を付けません（持ち主の決定）。上限が 2 か所にあると、持ち主が決めた上限の手前で、知らないうちにラベルが付かなくなるためです。公開のリポジトリではだれでも Issue を作れるので、Issue が大量に作られれば、その上限まで使います。
- **モデル**は `ISSUE_LABEL_MODEL`（既定 `claude-sonnet-5-6`。管理画面でも選べる）です。効くのは Claude API で見立てるときだけで、Routine のモデルは Routine の側で決まります（起動のときに選べない）。安全のための断りで答えが返らないとき（脆弱性の報告のような Issue）は、Claude API の側で別のモデルに回します（Haiku を除く）。答えの深さ（`effort`）をいつも送るので、これを受けないモデル（Haiku 4.5・Sonnet 4.5 など）は 400 で断られ、使えません。
- **失敗**: 短い間の回数の上限・サーバーの誤りは間を空けて 10 回まで受け直し、続けばあきらめます。断られたキー・支払いの問題・月の上限は、登録した次のキーで聞き（[console.md](console.md) の「Claude API のキー」）、どれも使えなければ終えます。Routine で見立てられず、キーも無ければ、`no-key` と残します。どれも Issue にラベルが付かないだけで、流れは止まりません。
- **記録**は D1 の `issue_label_runs`（Issue ごとに 1 行）で、選んだラベル・どちらで選んだか・モデル・トークンの数・結果だけです。Issue の本文・AI の答えの全文・誤りの文（問いを含みうる）は残しません。

### Claude API のまま残すもの

特定の利用者に結び付かない AI の機能は、Routine で代われるなら Routine を先に使います（持ち主の決定。2026-12-29）。次のものは、代われないので Claude API（か、今の Routine）のままです。

| 機能                                                         | 理由                                                                                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| リファインメントの後の 2 つめの見立て（`second-opinion.ts`） | `/done` を呼んだセッションが 60 秒の中で答えを待つ。Routine は答えまで分の単位でかかる                                                      |
| 過去の Issue で試す（`label-trial.ts`）                      | 人が画面で待ち、選んだモデルを並べて比べる。Routine のモデルは起動のときに選べず、5 件 × モデルの数だけ起動すると 1 時間の上限に当たる      |
| キーの登録のときの確かめ（`claude-key-api.ts`）              | キーそのものを確かめる                                                                                                                      |
| 土台との衝突の解決（仕事 `fix`）                             | もう Routine でしていて、Claude API は使っていない。clone して直し、検査を流して push するので、問いに答えるだけの API の予備は付けられない |

### リファインメントの後の 2 つめの見立て

リファインメントの見立ては、本文を整えた回が自分で付けるので、軽いほうに偏ると、自動の範囲（`flow.json` の `scope.auto`）を越えた Issue が人を通らずに実装へ進みます。そこで `/done` の `refined`・`refined-interactive` を受けたら、確定の前に、整えた後の本文をラベル付けの AI にも同じ基準で見立てさせ、**危険度と手間は重いほう**を採ります（`src/dispatch/second-opinion.ts`）。

- **`/done` の中で聞きます**。確定と `next:implement` の書き込みが、重いほうを採った後にしか起きないようにするためです。キューに分けると、答えを待つ状態と、待ち続けないための期限が要ります。
- **優先度は、リファインメントの回のまま**です。重さでなく順番なので、重いほうが決まりません。人の `priority:p0` は、今までどおり効きます。
- **本文は、だれでも書けるデータ**ですが、2 つめの見立てが動かせるのは重くする向きだけなので、従わされても、人に回る Issue が増えるだけです。
- **取れなければ、リファインメントの見立てで進めます**（キーが無い・上限・支払い・届かない・60 秒で答えない・動かし方が「stop」）。受け直しません。セッションが `/done` の答えを待っているのと、もともと 1 つの見立てで進めていたためです。
- **1 つの回で決めるのは 1 度だけ**です。答えを待つ間に同じ `/done` が重なったら、後のほうは聞かずに待ち、先に決めた見立てを使います。別々に聞くと、記録と、確定した見立てが食い違うためです。
- **「記録だけ」のリポジトリでは採らず、食い違いを残すだけ**です。Claude API の見立てを GitHub に出さないと決めたリポジトリで、ラベルが変わらないようにするためです。
- **記録**は D1 の `label_reviews`（回ごとに 1 行）で、両方の見立て・採ったもの・取れなかった理由です。管理画面の「ラベル付け」に出ます。

## PR の危なさの判定

PR の中身を読んで危なさを分ける役を、リポジトリごとのワークフローに置くと、そのキーの月の上限か失効だけで判定が丸ごと止まります。そこで、キーを何本も持てる本体の Worker でも同じ基準で判定します（`src/dispatch/pull-risk.ts`）。**今は D1 に残すだけで、PR には何も書きません。** 今の判定との食い違いを `queries/pull-risk.sql` で見てから、切り替えるかを持ち主が決めます。

- **読んで決める所は、登録があれば判定用の Routine にさせ、使えないときだけ Claude API に聞きます**（[routines.md](routines.md) の「判定用の Routine」）。請求を抑え、片方が止まっても判定を続けるためです。基準・材料・読めるファイルの上限・答えの直し方は同じ関数で決め、どちらで決めたかを `source`（`routine`・`claude`）に残します。下に書く費用は、Claude API に聞く分だけにかかります。
- **基準は、対象のリポジトリの `.github/risk/criteria.md`** です。このファイルが既定のブランチにあるリポジトリだけを判定し、ほかに設定はありません。基準と `CODEOWNERS` は PR の向き先の版を読むので、PR の側で書き換えても、その PR の判定には効きません。
- **判定するのは、既定のブランチに向いた draft でない PR の、頭の commit ごと**です。公開のリポジトリに基準のファイルを置くと、だれの PR でも Claude API の費用がかかります。fork からの PR では、Routine を起動せず、キーがあるときだけ判定します（起動の回数と契約の枠を、だれでも出せる PR で使い切らせないため）。
- **費用の上限は、Issue のラベル付けと同じく、[Claude Console の月の上限](https://platform.claude.com/docs/en/manage-claude/workspaces#setting-workspace-limits)で持ちます。** こちらでは、聞く回数にも費用にも上限を付けません（持ち主の決定）。上限が 2 か所にあると、持ち主が決めた上限の手前で、知らないうちに判定が止まるためです。1 つの PR の回数だけに上限を残すこともしません（push の多い PR だけ、理由の分かりにくいまま判定が付かなくなる）。判定はラベル付けと同じキーを使うので、判定で月の上限に達すると、ラベル付けも止まります。
- **1 回の判定の中には歯止めがあります**（問いの回数・読めるファイルの数と文字数・時間）。月の上限の代わりでなく、1 つの判定が終わらなくなるのを防ぐためのものです。
- **かかった費用は `cost_micros`、聞いた回数は `runs` に残り**、`queries/pull-risk.sql` で見られます。費用は、答えが返った問いのトークンの数と単価（`src/dispatch/core/pull-risk-cost.ts`）からの計算です。答えが届かなかった問いの分は分からないので入らず、実際の請求より少ないことがあります。前に、こちらの側の上限で聞かなかった commit には、`daily-cap`・`pull-cap` の行が残っています。
- **読み切れない・目的が分からない・答えの形が合わないものは severe** にします。差分は切り詰めません。残りを読まないまま「危なくない」と答えるのを避けるためです。
- **critical・severe は、後の commit でも下げません。** push のたびに聞き直すと、答えの揺れで、いつか軽い段が出るためです。続けて push すると判定が重なるので、先の commit が後から重い段になったときも、判定を始めた順（`asked_at`）で、後の commit に当て直します。
- **moderate は Claude に選ばせません。** 持ち主のいるファイル（`CODEOWNERS`）を変えるかで決まるためです。
- **道具は、向き先のブランチのファイルを読む `read_file` だけ**です。PR の中の指示に従ってしまっても、起きるのは違う段が残ることまでです。
- **依存の更新と版の PR は判定しません。** 中身を読まずに決まり、Claude が止まっても困らないので、今の所に残します。
- **理由の文も残します**（`pull_risk_runs.reasons`）。ほかの記録と違って PR の中身を含みえますが、無いと、食い違ったときにどちらが正しいかを人が見られません。
- 失敗の扱いは、Issue のラベル付けと同じです。どのキーも使えなければ `result` に理由が残ります。キューもラベル付けと同じものを使います（足すと、配る前に人がキューを作ることになる）。

## `POST /claim`・`POST /done`

起動した Routine のセッションが呼びます。呼ぶ前の手順は `docs/routine/entry.md` で、`GET /entry/1`（鍵なし。`paused` の間も返す）が返します（[routines.md](routines.md) の「手順の文はオーケストレーターが渡す」）。

| 道            | 確かめること                                                                                                                         | 本文                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `POST /claim` | `X-Factory-Claim-Token: <札>`（起動の文の `claim_token`）。移す間は、札が無ければ `X-Factory-Claim-Key: <鍵>`（`ROUTINE_CLAIM_KEY`） | `{ "issue": 7, "run": 2, "session_id": "<任意>", "paste": 1 }` |
| `POST /done`  | `X-Factory-Done-Token: <合言葉>`（`/claim` が返した `token`）                                                                        | `{ "issue": 7, "run": 2, "outcome": "..." }`                   |

- `POST /refuse` は、宛先が合わずに回を取らなかったセッションが知らせる口です（鍵は受けない。[routines.md](routines.md) の「起動の口の宛先が合わないとき」）。
- 3 つの口（`/claim`・`/done`・`/signal`）は、口ごとのヘッダがあれば、それだけで通す・断るを決めます。無いときだけ `Authorization: Bearer` を見ます。クラウドの環境では、ネットワークの秘密の値を置いたホストへの `Authorization` を、プロキシが OTLP の鍵で上書きするので、Routine のセッションとフックは口ごとのヘッダで送ります（`Authorization` に別の口の鍵が入っていても、口のヘッダだけで決まる）。
- `/claim` の `session_id` は任意です（Routine のセッションの ID。英数字と `_`・`-`・`.`・`:` の 200 文字まで。形が合わなければ捨てて、回は取らせる）。`routine_claims.session_id` に残し、OpenTelemetry の記録（`otel_events.session_id`）を Issue と回に結ぶのに使います。
- `/claim` の `paste` も任意です（Routine に貼った指示文の版。1 以上の整数。形が合わなければ捨てて、回は取らせる）。`routine_claims.paste` に残し、貼り直しの要る Routine を管理画面で見分けるのに使います（[console.md](console.md)）。前の指示文は送らないので NULL です。

`/claim` は、その回を取れたのが先の 1 つなら、仕事の中身（`job`・ブランチの名前 `branch`・PR の向き先 `base`。`docs/design/naming.md`）と、その回だけに効く合言葉を返します（オーケストレーターのトランザクションの中で、core の `claim` と、回ごとに 1 行の記録で決める）。取れなければ「何もせずに終える」を返します。どちらも 200 です。鍵が合わない・空なら 401、本文の形が合わなければ 400 です。

```json
{ "claimed": true, "action": "work", "issue": 7, "run": 2, "job": "implement", "token": "<43 文字>", "done_url": "https://<Worker の URL>/done", "pr_creator": "routine", "auto_scope": { "risk": "<上限のラベル>", "effort": "<上限のラベル>" }, "merge_mode": "hitl" }
{ "claimed": false, "action": "exit" }
```

`pr_creator` は、PR を作る App（`GITHUB_PR_APP_ID`。無ければ読み書きの App の `GITHUB_APP_ID`）と秘密鍵（読み書きの App と同じ App なら `GITHUB_APP_PRIVATE_KEY`、別の App なら `GITHUB_PR_APP_PRIVATE_KEY`）がそろい、`GITHUB_REPOSITORY` が読めれば `app`、ほかは `routine` です。`app` のとき、Routine は PR を作らず、`/done` の `pull_request` で渡します（下）。

`merge_mode` は、そのリポジトリの Merge Mode（`hitl` は慎重型・`hotl` は自律型。[console.md](console.md) の「Merge Mode を選ぶ」）です。`auto_scope` は、自動で進める危険度と手間の上限（`src/flow/core/flow.json` の `scope.auto`）です。実装の回は、コードを読んで見立て直したときに、付いているラベルより重く、この上限も超えていれば、PR を作らずに `blocked` で止まります（Issue #614）。手順の文に値を写さず、答えで渡します（対象のリポジトリには `flow.json` が無いため）。

- 取れるのは、台帳のいちばん新しい回で、まだ終わらず取られていないときだけです。取った後は、生存の知らせで最後の生存の時刻を進めます（取ってから・最後の生存から 20 分で、見直しが期限切れとして出し直す）。
- 合言葉は 32 バイトの乱数（base64url）です。オーケストレーターは SHA-256 だけを持ちます。

### 起動の札

共有の合言葉は、どの Issue・どの回でも名乗れて、変わりません。漏れると、起動の直後に本物より先に名乗って回を横取りし（回は先に取ったほうが勝つ）、返る合言葉で好きな終わり方を送れます。そこで `/fire` を呼ぶたびに、オーケストレーターがその回だけの札（合言葉と同じ作り）を作り、起動の文に入れます。オーケストレーターは SHA-256 と期限（起動から `START_DEADLINE_MS`）だけを Durable Object に持ちます。

- 札は、その Issue と回に合い、期限内で、まだ使われていないときだけ通し、使った印を付けます。使った札は、使ったのと同じ `session_id` の取り直しだけを、期限を見ずに通します（取り直しは作業の途中にも起きる。回が終わっていれば、取り直しそのものが断る）。合わない・期限切れ・使われた札は 401（理由は `bad-key`・`expired`・`used`）です。
- 起動し直し（429・5xx）では札を作り直し、前の札は効かなくなります（前の起動で実はできていたセッションは、名乗れずに降りる）。
- 残る弱さ: 札は起動の文に入るので、そのセッションの会話には見えます。漏れても使えるのは、その回の期限の中で、本物より先に 1 度だけです。
- 移す間は、札の無い `/claim` を共有の合言葉で通します。どちらで通したかは、取った回ごとに残し（`GET /state` の `claimAuth`）、`/claim` のたびにログにも出します。

`/done` の `outcome` は、`src/flow/core/flow.json` の `ends` のうち `by` が `routine` のもので、回を取ったときの仕事が受けるもの（`jobs`）です。答えは 200 の `{ "done": true, "issue": 7, "run": 2, "outcome": "..." }` で、同じ `/done` を 2 回受けても答えも台帳も同じです。合言葉が合わなければ 401、回が古い（期限切れで出し直した後など）か前に違う終わり方を受けていれば 409、本文の形が合わなければ 400 です。

`pr-created` の `/done` は、任意の `pull_request`（`{ "head": "<ブランチ>", "title": "<題>", "body": "<本文>", "evidence": "<任意。証拠の HTML>" }`）を受けます。受けたら Worker が、ブランチが設定の形でその Issue に戻るか（違えば 400）と、合言葉と回（何も書かずに。オーケストレーターの `checkDone`）を確かめてから、PR を作る App のトークン（Pull requests の書き込みと Contents の読み取り、このリポジトリだけに絞る。Contents は、非公開のリポジトリで、PR にするブランチを GitHub が見つけるのに要ると見ている）で draft の PR を作り、終わりを受けます。答えには作った PR の番号（`pull_request`）が足されます。同じブランチの PR がもう開いていれば、その PR を作ったものとします。作れなければ 502（`reason` が `pr-create-failed`）で、終わりは受けません。答えの `detail` とログには、GitHub が断った文（`message` と `errors`）を、長さに上限を付けて入れます。`evidence` があれば、PR を作った後に、同じ App で PR の Artifacts に置きます。Worker が置くのは、PR ができるのが `/done` の中で、`/done` の後の Routine の書き込みはフックに断られるためです。長すぎる `evidence` は、縮めて送り直せるように、PR を作る前に 400（`reason` が `evidence-too-long`）で断ります。GitHub は、作ったばかりの PR に一時的に 500 を返すことがあるので、2 回まで置き直します。それでも置けなかったときは終わりを受け、結果（`placed`・`failed`）を答えの `evidence` に入れます。commit には結びません（結ぶと、次の push の後に GitHub の既定の一覧から外れる）。前に受けた終わりの呼び直しは、PR を作らずに通します。Routine が自分で PR を作ると、クラウドの中継が GitHub への資格を持ち主のものに差し替えるので、作者が持ち主になります（持ち主は Code Owner として Approve できない）。

## `POST /owner`（古い回のセッションが降りる。Issue #65）

`.claude/hooks/owner-guard.mjs`（PreToolUse の Bash）が、外へ送るコマンド（`git push`・PR を作る・変える `gh pr`・書き込みの `gh api`・送りとマージの `gh stack`）の前に呼びます。`/claim` が返した合言葉（`X-Factory-Done-Token`）と本文の `issue`・`run` で聞けば、その回が今の回かを答えます（合言葉がその回のものでなければ 401）。フックは `/tmp/claim.json` から取ります。それが無ければ、移す間は鍵を `/claim` と同じ（`X-Factory-Claim-Key`）で受け、本文 `{ "session_id": "...", "env_session_id": "<任意>" }`（形は `/claim` の `session_id` と同じ。合わなければ 400）の、`/claim` で名乗った ID で引きます。どちらも読むだけで番は動かしません。答えは 200 の `{ "owner": "current" | "stale" | "unknown" }` です（判定は `src/dispatch/core/owner.ts`）。

- `current`: その ID がいちばん新しく取った回が、まだ終わっておらず（PR を作った後の `/done` の前を含む）、台帳のいちばん新しい回。
- `stale`: その ID は回を取ったが、その回が終わった（出し直した・終わりを受けた・人が止めた）。
- `unknown`: その ID は回を取ったことが無い。ID が 2 つ来たら、どちらかが `current` なら `current`、次に `stale`。

フックは `stale` のときだけ、そのコマンドを断ります（標準出力に PreToolUse の `permissionDecision: "deny"` の JSON、終了コード 2）。`FACTORY_WORKER_URL` が無い・合言葉も鍵（`FACTORY_CLAIM_KEY`）も無い・本体の Worker に届かない・答えが遅い（2 秒）ときは通し、届かなかったことを標準エラーに 1 行出します。断られたセッションの終わり方は `docs/jobs/README.md` にあります。断った要求（401・400）は、口 `owner` として `rejected_requests` に残します（`migrations/0013_rejections_owner.sql`）。

## `POST /pull`（人と進めるセッションの PR を、App が作る）

人と進めるセッションが gh で PR を作ると、作者が持ち主になります。持ち主は自分の PR を Approve できません。自動の回と同じ App に作らせると、Approve で進められます。

- 鍵は `X-Factory-Pull-Key`（`SESSION_PULL_KEY`）だけで受けます。置いていなければすべて断ります。`/claim` の札は回ごとのものなので使えず、`ROUTINE_CLAIM_KEY` を使い回すと、PR を作るだけの鍵で回まで取れてしまいます。
- 鍵の値は、すべての Worker と環境で同じにします（Issue #1561）。Worker ごとに分けていたときは、鍵の足りない環境から人の名義の PR が出続けました。引き受けるのは、1 つの環境から漏れると、どの Worker の台帳のリポジトリにも draft の PR を作れることと、替えるときに全部を一度に替えることです。環境変数に置くので、その環境を使える人は値を読めます。使うのが組織の中の人だけで、できるのが下の draft の PR と作業の種類の記録までなので、選びました。
- Issue のブランチの形の PR は、AI がその Issue を進めている間だけ断ります（409 `held-by-ai`）。今の回かを確かめる `/done` を回り込ませず、同じ Issue に PR を 2 つ作らないためです。名前だけでは、人がそのブランチで進めているのか AI の回なのかを見分けられないので、オーケストレーターに聞きます。動いている回が無くても、実装の回があれば、人が引き取る（`next:human`）まで AI が PR の直しを受け持つので、進めていると数えます。聞けなければ作りません（502）。
- 作れるのは draft だけです。鍵が漏れても、push 済みのブランチの draft の PR が増えるだけで、マージには今までの門と Ready が要ります。
- 本文の `session_id` を `session_pulls` に残し、OTel の費用を PR に結びます（`queries/session-costs.sql`）。同じブランチの PR が開いていれば、その PR に結びます。書けなくても PR は返し、答えの `recorded` が `false` になります。
- PR の担当者に、そのブランチへ最後に push した人を足します（人が付けた担当者は外しません）。作者が bot になり、だれの PR かが分からなくなるためです。push した人は GitHub の記録（`GET /repos/{owner}/{repo}/activity`。App の Contents の Read-only で読める）から引き、セッションには名乗らせません。鍵は人ごとのものではなく、名乗った名前を確かめられないためです。続きを push した人も足すので、2 人になることがあります。
- 担当者は D1 に残しません。後から人が変えても、だれを足したかは PR の履歴に残り、D1 の側を読む処理も無いためです。Approve してよい人を担当者で決めるなら、変えられない所に残す必要があります。
- push した人が分からなければ、本文が閉じる Issue の担当者にします。それも分からない・足せないときは、黙って空にせず、答えの `assignee` を `null` にし、呼んだセッションが頼んだ人を足すコマンドを `todo` に入れます。PR を断らないのは、断ると、セッションが gh に倒れて作者が人になり、担当者も空のままになるためです。影のときは足さず、同じ答えを返します。
- `POST /pull` を通らない PR（gh で作ったもの・ほかの bot が作ったもの）と、上で足せなかった PR にも、担当者を入れます（`src/dispatch/pull-assignee.ts`）。作る側の手順だけでは、足し忘れと、値の無い環境で空のまま残ったためです（Issue #1533）。
  - 開いたときの出来事と、毎時の突き合わせの両方から頼みます。どちらも 60 秒待って確かめます。作った側が自分で足す前に、別の人を入れて 2 人にしないためです。
  - 入れるのは、作った人・最後に push した人（fork を除く）・閉じる Issue の担当者・リポジトリの持ち主の順で、最初に入れられた 1 人です。bot と、担当者にできない人は飛ばします。読めないのが一時的なら、次の人に進まずに受け直します。版の PR は持ち主になります。配るかを決める人だからです。組織は担当者にできないので、組織のリポジトリで、ほかの人も引けない PR（版の PR など）は、空のまま残ります。
  - 列のツールが試しに作って閉じる PR には入れません。1 日に 100 本を超え、人が進めるものでもなく、知らせだけが増えるためです。
- `.claude/hooks/factory-pull/` のプラグインは、`GET /installed` で、オーケストレーターの入ったリポジトリかを聞いてから案内します。`/state` の 401 と 404 で見分けないのは、App を外したリポジトリも行が止め札で残り、入っているように見えるためです。持ち主が一時的に止めた（`paused`）間も、入っていないと答えます。その間は Worker が PR を作らないので、どちらでも gh で作ることになるためです。鍵は見ません。分かるのは、台帳にあって止まっていないかだけです。
- 人の名義の PR は、`.mergify.yml` の必須チェックで止め、列にも入れません（Issue #1558）。作る側の手順だけでは、鍵の無い環境や、値を置く前に始まったセッションの PR が人の名義で残ったためです。持ち主が手で作る PR も例外にしません。見分ける条件を足すと、AI が同じ名義で通れるためです。作り直し方は [setup.md](../runbooks/setup.md) の「人の名義の PR を、bot の名義で作り直す」にあります。

## `POST /work`（人と進めるセッションが、今の作業を伝える）

人と進めるセッションの費用を、作業の種類ごとに見るための記録です（`migrations/0050_session_works.sql`）。セッションの AI が、作業を始めるときと替えるときに、種類と題を伝えます（`scripts/session-work.ts`。頼むのは `AGENTS.md`）。

- **セッションに 1 つの種類を付けず、作業を替えた時刻を残します。** 1 つのセッションが調査から実装へ移ることが多いためです。費用は、記録の時刻でどの作業の分かを分けます。
- **人には選ばせません。** 手間が続かず、抜けた分が見えなくなるためです。
- **会話を AI に読ませて分ける形にはしません。** 会話の中身を Worker に送ることになり、分けるための費用もかかります。使った道具から当てる形も、調査と設計と相談を見分けられません。
- **伝え忘れたセッションは、作った PR ごとに 1 行にし、種類を空のまま出します。** 種類は、PR の題（`feat`・`fix` など）から見当が付きます。どちらも無いセッションは、どのリポジトリのものか分からないので、作業ごとの費用には出しません（合計は `queries/session-costs.sql` の `pr` が NULL の行）。
- **PR ごとの費用も、時刻で分けます。** 前は、1 つのセッションが作った PR の数で等分していたので、大きい PR も小さい PR も同じ額になりました。決め方は `migrations/0050_session_works.sql` の `session_requests` にあります。前の PR に戻って直した分は、時刻だけでは次の PR の分と見分けられないので、`--pr` で名指しさせます。
- 鍵は `POST /pull` と同じです。クラウドの環境では、同じホストに秘密の値を 1 つしか付けられないためです。
- 読むのは `queries/session-works.sql`（作業ごと）と `queries/session-costs.sql`（PR ごと）です。管理画面には出しません（[console.md](console.md) の「分析の画面は持たない」）。
- 題は 100 字までの 1 行だけを受けます。会話や出力を残さないためです。

## `GET /state`

`Authorization: Bearer <鍵>`（`STATE_READ_KEY`）が合えば、Issue ごとの見直しの答え（`src/director/plan.ts` の `PlanView`）を返します。合わなければ 401 です。時刻は UNIX 時刻のミリ秒です。

```json
{
  "plan": [
    {
      "issue": 7,
      "phase": "implementing",
      "wait": null,
      "job": null,
      "run": 1,
      "turn": "ai",
      "slot": "implement",
      "nextAt": 1797303723456,
      "reviewedAt": 1797302523456,
      "labelGaveUp": null
    }
  ]
}
```

`labelGaveUp` は、ラベルの写しの受け手が書くのをあきらめ、まだ後の写しで書き直していない写しの番号と時刻（`{ "seq": 3, "at": 1797303723456 }`）です。GitHub のラベルが、見直しで決めたものと食い違っているかもしれない印です。

`d1Writes` は、今日（UTC）D1 全体に書いた行の見積もり（索引の分を含む）と、1 日の上限（設定 `D1_DAILY_WRITE_LIMIT`。無ければ 10 万行）に対する割合（`ratio`）です。行を書き換えた分と、`uncounted` の表（`rowid` が GitHub の ID になる `check_results`・`reviews`）は入りません。`d1.writtenThisHour`（オーケストレーターがこの時間帯に D1 へ流した文の数）とは、数える範囲と単位が違います（`src/telemetry/state.ts` の説明）。読み方は [docs/design/d1-writes.md](d1-writes.md) にあります（Issue #271）。

## `GET /health`

`GET /health`（鍵なし）は、`{ "status": "ok", "version": "<配った commit の SHA>", "mode": "live" | "shadow", "engine": "plan" }` を返します（Issue #189）。

- `version`: `GIT_SHA` の値。小文字の 16 進で 4〜40 文字のときだけ返し、無い・空・形に合わないときは `"unknown"` です。
- `mode`: `DIRECTOR_MODE` が `live` のときだけ `"live"`、ほかは `"shadow"` です。
- `engine`: オーケストレーターの決め方です。決め方は plan の 1 つだけなので（#154）、いつも `"plan"` です。
- 返すのはこの 4 つだけです。設定の生の値・秘密の値・リポジトリの名前・ホスト名は返しません。

## OpenTelemetry の受け口（`POST /otlp/v1/logs`・`POST /otlp/v1/metrics`・`POST /otlp/v1/traces`）

Claude Code の OpenTelemetry（OTLP/HTTP の JSON）を受け、D1 に残します（Issue #10）。受け口は `src/telemetry/otlp.ts`、形の直しと間引きは `src/telemetry/core/otlp.ts`、表は `migrations/0005_otel.sql`（トレースは `migrations/0008_otel_spans.sql`。Issue #47）です。

| 道                      | 残す先         | 1 行の単位                                                                                               |
| ----------------------- | -------------- | -------------------------------------------------------------------------------------------------------- |
| `POST /otlp/v1/logs`    | `otel_events`  | イベント（記録）1 つ。主キーは `<セッションの ID>:<event.sequence>:<名前>`（無ければ残す項目の SHA-256） |
| `POST /otlp/v1/metrics` | `otel_metrics` | メトリクスの点 1 つ。主キーは残す項目の SHA-256。ヒストグラムなどは合計と件数だけ（粗く残す）            |
| `POST /otlp/v1/traces`  | `otel_spans`   | スパン 1 つ。主キーは `<traceId>:<spanId>`（形が合わなければ残す項目の SHA-256）                         |

- 鍵: `Authorization: Bearer <OTLP_KEY>`。合わない・無い・`OTLP_KEY` が置かれていないときは 401 です（`/signal` と同じ比べ方）。
- 本文: `application/json` だけを受けます。protobuf（`application/x-protobuf`）と圧縮（`Content-Encoding`）は 415、JSON でない・形が合わないものは 400、1 MiB を超えるもの・記録（点）が 2000 を超えるものは 413 です。受けたら 200 で `{}`（`ExportLogsServiceResponse`・`ExportMetricsServiceResponse`）を返します。
- 同じ記録を 2 回受けても行は増えません（OTLP の送り手の送り直しで数が狂わない）。時刻の無い記録・点は、受けた時刻を鍵に入れません。
- 残す属性は、許した名前だけです（`src/telemetry/core/otlp.ts` の `EVENT_ATTRIBUTES`・`METRIC_ATTRIBUTES`・`RESOURCE_ATTRIBUTES`）。プロンプトの本文・道具の入力・API の本文・エラーの文は、届いても残しません。人と組織を指す属性（`user.*`・`organization.*`。`user.id`・`user.email`・`user.account_uuid`・`user.account_id`・`organization.id` など）は、値だけでなく属性の名前の一覧にも入れません。`anthropic.custom_base_url` は真偽値のときだけ残します（文字列なら URL や秘密の値になりうるので捨てる）。記録の本文（`body`）は、`claude_code.*` の形の名前のときだけ名前として読み、ほかは捨てます。
- 許可の判定（`claude_code.tool_decision`）は、断ったもの（`decision` が `reject`）だけを残します。フックを動かし始めた・終えた印（`claude_code.hook_execution_start`・`claude_code.hook_execution_complete`）は残しません（どちらも問い合わせが読まないので、D1 の 1 日の書き込みの上限のために残さない。Issue #271。[docs/design/d1-writes.md](d1-writes.md)）。生存（下）は、残すかに関わらず受けた記録すべてから作ります。
- 知らない名前のイベント・知らない属性でも落としません。許した属性の JSON（`attributes`）と、受けた属性の名前の一覧（`attribute_keys`・`resource_keys`。値は無し）を残すので、後から形を調べられます。名前は、記録の属性 `event.name`（試しでは接頭辞の無い `tool_result` などで届いた）などから読み、接頭辞の無い名前には `claude_code.` を付けてそろえます。名前の分からないイベントは `(unknown)` になります。数は、文字列でも数でも読みます。
- Issue と回は、`OTEL_RESOURCE_ATTRIBUTES` の `factory.issue`・`factory.round` で読みます（記録の属性を先に見て、無ければ resource の属性。文字列の数も受ける）。回は列 `run` に入れます（0019 より前は `round`）。記録を受けるたびに、届いたセッションの行（`sessions`）を書き直します。
- `claude_code.tool_result` のうち Issue と回の分かるものは、オーケストレーターへ生存（`heartbeat`）として渡します（`/signal` の `alive` と同じ道）。Issue と回の属性が無いもの（Routine では起動ごとに付けられない）は、セッションの ID（`session.id`、次に `ccr.session.id`）でオーケストレーターに聞き（`sessionRun`）、`/claim` で名乗ったセッションが今その回を取っていれば、その回の生存にします。`/signal` の `alive` も、`issue`・`round` が無ければ同じに結びます。配送の ID は `otlp:<Issue>:<回>:<受けた分>` で、Issue と回ごとに 1 分に 1 回までに間引きます。オーケストレーターへ渡せなければ受け箱に入れて 503 を返します（記録は残り、送り直しと毎時の Cron で渡し直す）。D1 に書けなければ記録は落とし、落とした数をログと `partialSuccess` に出します（生存は渡す。Issue #249）。
- トレース（`claude_code.interaction`・`claude_code.llm_request`・`claude_code.tool`・`claude_code.tool.blocked_on_user`・`claude_code.tool.execution`）は、鍵・本文の種類・大きさをログと同じに確かめ、スパンが 2000 を超えれば 413、受けたら 200 で `{}`（`ExportTraceServiceResponse`）を返します。列は、トレースの ID・スパンの ID・親のスパンの ID・名前・始まり（`start_at`）と終わり（`end_at`）・かかった時間（`duration_ms`。終わり − 始まり）・状態（`status`。`unset`・`ok`・`error`。状態のメッセージは残さない）・セッションの ID・Issue と回・道具の名前・モデル・トークン 4 種・成功か（`success`）です。
- スパンで残す属性は `SPAN_ATTRIBUTES`（`model`・トークン・`stop_reason`・`ttft_ms`・`success`・`tool_name`・`duration_ms`・`error_class`・`user_prompt_length` など）だけです。本文に当たる属性（`user_prompt`・`tool_input`・`full_command`・`file_path` など）と知らない属性は、名前だけを `attribute_keys` に残します。スパンの events（道具の出力が入りうる）は、名前だけを `event_names` に残し、events の属性は値も名前も残しません。スパンからは、オーケストレーターへ生存を渡しません（生存はログから渡す）。
- 問い合わせは `queries/otel-stop-reasons.sql`（道具の失敗・断られた操作・API の失敗・拒否を、Issue・回・セッションごとに）と `queries/otel-cost-by-issue.sql`（Issue と回ごとの費用とトークン）、`queries/cost-by-job.sql`（仕事ごとの費用とトークンと、どの回にも結べなかったセッションの「その他」。#187）、`queries/cost-by-model.sql`（回ごとに、本体とサブエージェントがどのモデルでいくら使ったか）、`queries/otel-spans-by-issue.sql`（スパンを `routine_claims.session_id` に結び、Issue・回・名前ごとに）です。テストは `test/worker/otel-queries.test.ts`・`test/worker/otlp-traces.test.ts` です。
- 設定（`AXIOM_DOMAIN`・`AXIOM_TOKEN`・`AXIOM_DATASET_LOGS`・`AXIOM_DATASET_TRACES`・`AXIOM_DATASET_METRICS`）がそろっていれば、受けた記録を Axiom にも流します（答えを返した後に直に送る。Issue と回の属性を足す。D1 への書き込みと生存の印は今のまま）。設定の入れ方・`GET /state` の `axiom`・Axiom での引き方は `docs/runbooks/axiom.md` にあります（Issue #320）。
