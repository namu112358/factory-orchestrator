# poc-routines-metrics-20261215

Routine の中で、Claude Code のフックが呼ばれるかを確かめる試し用のリポジトリです。

- フックの設定は `.claude/settings.json`、呼ばれるスクリプトは `.claude/hooks/probe.mjs` にあります。
- フックが呼ばれるたびに、時刻とフックの名前が Issue #1 のコメントに 1 行ずつ付きます。道具を使った後のフック（PostToolUse）だけは、コンテナの中の `/tmp/probe.log` にだけ残します。

## Cloudflare 基盤の PoC

Issue の番（だれの番か）と期限を、Cloudflare（Worker・Durable Object・Queues・D1）に持てるかを確かめる PoC の土台です。計画は Issue #2（Epic）にあります。エージェント向けの決まりは `AGENTS.md` にあります。

### 置き場

| 場所                     | 置くもの                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wrangler.jsonc`         | Worker・Durable Object（SQLite）・Queues・D1・Cron の設定                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/index.ts`           | Worker の入り口（`GET /health`・`POST /github`・`POST /signal`・`GET /state`・毎時の Cron）。`Director` を書き出す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/ingest.ts`          | 受け口。署名と鍵を確かめ、出来事と知らせを D1 に入れる                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `src/otlp.ts`            | OpenTelemetry（OTLP/HTTP の JSON）の受け口（ログ・メトリクス・トレース）。鍵を確かめ、記録を D1 に入れ、`tool_result` を生存として指揮へ渡す（形の直しは `src/core/otlp.ts`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `src/forward.ts`         | 受け箱（`director_inbox`）に入れた出来事を指揮へ渡し、渡せた印を付ける。毎時、渡せていないものを渡し直す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/reconcile.ts`       | 毎時の突き合わせ。GitHub の API を読み、指揮の番と食い違う所を出来事として渡し、D1 に書く                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/director.ts`        | 指揮の Durable Object（`Director`）。Issue ごとの番と期限を SQLite に持ち、関門とアラームを回す。判定は `src/core/` を呼ぶだけ                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `src/dispatch.ts`        | 影でないときに「すること」をキューに送る口（`sendActions`）と、キューの受け手（`/fire` を呼ぶ・GitHub のラベルを写す）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `src/routine.ts`         | `POST /claim`（Routine が回を取る）・`POST /done`（Routine が終わりを知らせる）・`POST /owner`（古い回か）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/state.ts`           | `GET /state`。読むだけの鍵を確かめ、Issue ごとの番と期限（とあきらめたラベルの写し）を返す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/core/`              | 番の移り（`turn.ts`）・期限切れ（`deadline.ts`）・空きの枠の関門（`gate.ts`）を決める関数。Cloudflare にも GitHub にも触らない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `src/core/github.ts`     | GitHub の出来事から残す項目を取り出し、番の出来事（`TurnEvent`）に直す関数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/core/signal.ts`     | フックの知らせを確かめ、番の出来事に直す関数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `src/core/order.ts`      | 出来事の順の決まり（Issue ごとの最後の時刻より古い出来事を捨てる）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/core/retry.ts`      | 渡し直しの失敗の回数と、1 回に渡す件数の上限                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `src/core/reconcile.ts`  | GitHub の今の姿と指揮の状態から、直す食い違い・記録だけにする食い違いを決める関数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `src/core/run.ts`        | 回を取る・終わりを受ける・起動できなかった・起動を遅らせた、を決める関数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/core/pulls.ts`      | PR・チェック・レビューの事実を出来事から取り出す・Pullfrog の指摘を数える・PR の版を積んだ回と今の PR を決める関数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/core/person.ts`     | 回の持ち主（だれの Routine に頼むか）を、Issue の出来事の人から決める関数（Issue #125）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `src/core/ports.ts`      | 人ごとの起動の口と枠の設定を読む・起動の口を決める・次の口に移る関数（口の種類 refine・implement も。Issue #125・#128・#129。`docs/routines.md`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `src/core/dispatch.ts`   | 起動の依頼とラベルの写しの形、`/fire` の本文、`/fire` と GitHub の応答の分け方、待つ秒数を決める関数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `docs/routine-prompt.md` | 実装の Routine の指示文の案（`/claim` → 作業 → `/done`）。影から live に替える手順は `docs/runbook-live.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `test/core/*.test.ts`    | `src/core/` のテスト。Node の `node:test` で動かし、依存を使わない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `test/worker/*.test.ts`  | Worker のテスト。Vitest で、Worker の実行環境（workerd）の中で動かす                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `test/worker/support/`   | テストの補助。偽の `/fire`（`fake-fire.ts`）と偽の GitHub（`fake-github.ts`。ラベルの書き込みと、突き合わせが読む Issue・PR）、壊す試験の台（`factory.ts`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `queries/`               | 集計の SQL（1 つの問いに 1 ファイル）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `migrations/`            | D1 のマイグレーション。`0001_ingest.sql` が出来事・知らせ・タスクの表、`0002_director.sql` が受け箱・移り・することの表、`0003_reconcile.sql` が古い出来事・突き合わせの表、`0004_dispatch.sql` が起動・着手・終わりの表、`0005_otel.sql` が OpenTelemetry の記録の表、`0008_otel_spans.sql` がトレースのスパンの表を作る。`0010_refine_job.sql` は `/done` の終わり方 `refined` と番の移りの次の仕事を足す。`0014_label_set.sql` は `/done` の終わり方 `refined-interactive` を足す。`0016_pr_entities.sql` は PR・PR の版・チェック・レビューの表とビュー `review_rounds` を作る。`0017_prereview.sql` は `routine_dones` に push の前のレビューの列を足す。`0019_runs.sql` は回とセッションの表（`runs`・`sessions`）とビュー `run_costs`・`turn_intervals` を作り、回の列を `run` にそろえる。`0025_repository.sql` は記録の表にリポジトリの列（`repository`）を足し、番号でぶつかる表の主キーにリポジトリを含める（`docs/repositories.md`）。`0027_fire_rate_limit.sql` は `routine_fire_attempts` に `/fire` の答えの上限のヘッダーの列を足す（#186。0026 は `migrations-next/` に取ってある） |

### 受け口

どちらも、本文そのもの（Issue・PR の本文、コメントの文、タイトル）は残さず、番号・種類・時刻だけを D1 に残します。時刻は UNIX 時刻のミリ秒です。

指揮へ渡す番の出来事の時刻（`at`）は、GitHub で起きた時刻（本文の `updated_at`・`closed_at`・`created_at`・`merged_at`・`completed_at`・`submitted_at`。`src/core/github.ts` の `githubEventTime`）です。読めなければ受けた時刻を使います。送り直し・届く順の入れ替わりでも前後が変わらないようにするためです（下の「古い出来事」）。`github_events` などの `received_at` は、受けた時刻のままです。

| 道             | 確かめること                                                                                          | 残す先                                         |
| -------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `POST /github` | `X-Hub-Signature-256`（`GITHUB_WEBHOOK_SECRET` の HMAC-SHA256）。合わなければ 401                     | `github_events`・`tasks`（Issue の出来事だけ） |
| `POST /signal` | `X-Factory-Signal-Key: <鍵>`（`SIGNAL_KEY`。無ければ `Authorization: Bearer <鍵>`）。合わなければ 401 | `session_signals`                              |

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
- 他人が番を動かせないよう、次のものは番の出来事にしません（#62）: fork から出た PR の出来事・チェック（PR の頭と元のリポジトリが違う）、書き込みの権限の無い人の「変更を求める」レビュー（Pullfrog の `pullfrog[bot]` は数える。`author_association` が `OWNER`・`MEMBER`・`COLLABORATOR` でない書き手は、受け口が GitHub に書き込みの権限を聞き（`GET /repos/{owner}/{repo}/collaborators/{username}/permission`。読み取りのトークン `GITHUB_READ_TOKEN` を使い、答えは指揮が人ごとに 1 時間覚える）、`write` 以上なら数える。聞けなかったときは数えず、`github_events.permission_check` を `unverified` にする。#118）、対象の commit が PR の頭でないレビュー。
- `author_association` で数えず `unverified`（聞けなかった）になったレビューは、GitHub の画面から送り直しても数え直しません（同じ配送の ID は重複として捨てる）。新しいレビューで出し直してください（#118）。
- マージせずに閉じた PR は `pr-closed`、CI か Pullfrog の合否が `cancelled`・`action_required` で終わったチェックは `check-halted` にし、外の番なら人の番にして `needs:help` を写します（閉じた PR は、直しの AI の番でも人の番へ。レビューの起こし直しは起動しない）。`neutral`・`skipped` は直しません（失敗ではなく、通ってもいないので Mergify は入れない。外の番の期限で起こし直した後、人の番になる）。
- 指揮へ渡せなかったら 500 を返し、受け箱の行は「渡せていない」（`forwarded_at` が NULL）のまま残ります。同じ配送の ID が送り直されたら、重複として 200 を返しつつ、まだ渡せていなければ渡し直します。送り直しが来なくても、毎時の Cron（`scheduled`）が、受けた順に渡し直します。指揮は配送の ID で重複を捨てるので、渡し直しても状態は 2 回変わりません。
- 毎時の渡し直しは、1 つ渡せなくても止めずに次へ進みます。失敗した行は失敗の回数（`attempts`）と理由（`last_error`）を数え、5 回（`src/core/retry.ts`）続いたら飛ばして印（`skipped_at`）を付けます。100 行ずつ読み進め、1 回に試すのは 1000 行までです（残りは次の回）。
- 受け口が断ったリクエスト（4xx）は、`rejected_requests`（`migrations/0007_rejections.sql`。口 `otlp-traces` は `0009_rejections_traces.sql`、口 `owner` は `0013_rejections_owner.sql` で足した）に、1 分ごと・口・メソッド・状態・理由（`no-key`・`bad-key`・`bad-signature`・`bad-body`・`bad-type`・`too-large` など。`src/core/rejection.ts`）・鍵の来方（専用のヘッダ・`Authorization: Bearer`・それ以外・無し）ごとの数として残します。ヘッダ・鍵・本文・クエリ・IP・User-Agent の値は残さず、書き込みに失敗しても応答は変えません。内訳は `queries/rejections.sql` で見ます（テストは `test/worker/rejections.test.ts`）。

### 古い出来事

指揮は、Issue ごとに「最後に受けた、順に意味のある出来事の時刻」を持ち、それより古い出来事は状態を変えずに D1 の `director_stale_events` に記録だけ残します（`src/core/order.ts`）。たとえば、`ready`（t0）を指揮へ渡せず 500 になり、`unready`（t1）が先に届いた後で、毎時の渡し直しが `ready` を渡しても、番は巻き戻りません。

- 生存の知らせ（`heartbeat`）と回を取る出来事（`claim`）は、順に依りません（回の番号で受けるかを決め、期限は縮めない）。古くても受け、最後の時刻も動かしません。
- 時刻が同じ出来事は古いとみなさず、届いた順に判定します。

### 毎時の突き合わせ

毎時の Cron は、渡し直しの後で、GitHub の今の姿と指揮の番を突き合わせます（`src/reconcile.ts`。判定は `src/core/reconcile.ts`）。

- 読むもの: 開いている Issue のラベル（100 件ずつ 5 ページまで）、PR（更新の新しい順に 100 件。開いているか・draft・マージされたか）、外の番の Issue の開いた PR の CI のチェック（`check`）の結論（10 件まで）、開いている一覧に無い指揮の Issue の `state`（1 件ずつ `GET /issues/{n}`。20 件まで）、番のラベルが残った閉じた Issue（番のラベルごとに `GET /issues?state=closed&labels=<ラベル>` を 1 ページ 100 件。Issue #97）。本文・題は読みません。
- 「閉じた」は、開いている一覧に無いことだけを根拠にしません（ページ送りの途中で Issue が閉じると、後ろのページの 1 件が繰り上がり、どのページでも読まれないことがある）。1 件ずつ読み直して `state` が `closed` のものだけを直し、読み直せなかったものは直しません（上限に当たったときは、その回を諦める）。
- 一覧の答えが 200 でも配列でなければ、API の失敗としてその回を諦めます。
- 直すものは、ふだんの出来事と同じ口（受け箱 → 指揮）で、番の出来事として渡します。配送の ID は `reconcile:<時間帯>:<Issue>:<理由>` で、同じ時間帯（時）に同じ食い違いを 2 回直しません。
- 出来事の時刻は、GitHub を読み始めた時刻を秒に切り捨てた 1 秒前です。指揮の状態は GitHub を読んだ後に読むので、読んでいる間に指揮が受けた出来事のほうが新しく、突き合わせの出来事は古いとして捨てられます。
- 食い違い（Issue・前の番・後の番・理由）は D1 の `reconcile_fixes` に書きます。食い違いの無い Issue には書きません。1 回ごとの記録（状態・API を呼んだ回数・直した数・渡し直しの数）は `reconcile_runs` に書きます。
- GitHub の API が失敗した・上限に当たった（429、または 403 で `x-ratelimit-remaining` が 0）ときは、その回を諦め、指揮には何も渡しません（`reconcile_runs` の `status` が `failed`・`rate-limited`）。
- `GITHUB_READ_TOKEN` か `GITHUB_REPOSITORY` が無いときは、GitHub を読まずに飛ばし、`status` を `skipped` にして残します。
- 閉じた Issue に残った番のラベル（`refine`・`status:ready`・`status:in-progress`・`needs:answer`・`needs:help` と旧ラベル）は外します（Issue #97。`src/core/reconcile.ts` の `doneRelabels`。指揮が `done` と知っている Issue と、指揮の知らない Issue だけ。`implement:*` は残す。開いている Issue のラベルには触らない）。閉じた Issue を読めないときは、片付けだけを次の回に回します（突き合わせの回は諦めない）。

| 指揮の番                                   | GitHub の姿                                                                                               | 扱い     | 渡す出来事                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------- | -------- | --------------------------------- |
| 終わりでない（指揮が知っている Issue）     | 紐づく PR がマージされた                                                                                  | 直す     | `merged`                          |
| 終わりでない（指揮が知っている Issue）     | Issue が閉じた（1 件ずつ読み直して確かめたもの）                                                          | 直す     | `closed`                          |
| 待ち                                       | `needs:answer` がある                                                                                     | 直す     | `blocked`                         |
| 待ち                                       | `needs:help` がある                                                                                       | 直す     | `hold`                            |
| 待ち（実装・直し）                         | 着手の合図がそろっていない                                                                                | 直す     | `unready`                         |
| 待ち（整え）                               | `refine` が無い（指揮の写しを書き終えているとき）／着手の合図がそろっている                               | 直す     | `unrefine`／`ready`               |
| 人（一度も着手していない）・指揮が知らない | 着手の合図がそろい、開いた PR が無い                                                                      | 直す     | `ready`                           |
| 人（着手したことがある）                   | 着手の合図がそろい、開いた PR が無く、指揮のいちばん新しいラベルの写しを、GitHub を読む前に書き終えている | 直す     | `ready`（理由は `ready-again`）   |
| 人（着手したことがある・直し待ち）         | 着手の合図がそろっている（上のほか。影の間・写しを書き終える前）                                          | 記録だけ | —                                 |
| 人（整えが止まった後）                     | `refine` があり、`status:ready` も `needs:*` も開いた PR も無く、指揮のいちばん新しい写しを書き終えている | 直す     | `refine`（理由は `refine-again`） |
| 人・指揮が知らない・待ち                   | 着手の合図がそろい、開いた PR がある                                                                      | 記録だけ | —                                 |
| AI・外                                     | `needs:answer` がある                                                                                     | 記録だけ | —                                 |
| 外                                         | 開いた PR が無い／CI のチェックが失敗した                                                                 | 記録だけ | —                                 |
| 終わり                                     | Issue が開いている                                                                                        | 記録だけ | —                                 |

ラベルは Issue #66 の組で読みます（[docs/labels.md](docs/labels.md)。旧ラベル `refine:auto`・`status:blocked-question`・`status:needs-human` は新しいラベルとして読む）。着手の合図は、`status:ready` と `implement:auto` がそろい、`implement:interactive`・`needs:answer`・`needs:help` が無いことです。開いている Issue に残った旧ラベルは、突き合わせの後に新しいラベルに写します（番に合わないものは外すだけ。指揮のいちばん新しい写しを書き終えていない Issue は次の回に）。人が `needs:*` を外したこと（人の番の出口）は、ラベルの今の姿だけからは見分けられないので、突き合わせでは直しません（Webhook だけで動く）。

着手したことのある Issue の `status:ready` は、指揮の写し（どれも `status:ready` を外す）を書き終えた後に残っていれば、人が付け直したものです。そうでないもの（影の間はラベルを写さない・写しをまだ書けていない）は、前から残っているものと見分けられないので、記録だけにします。

AI の番・外の番は、GitHub の姿だけを根拠に巻き戻しません（指揮のほうが新しいことがあり、影の間は指揮がラベルを写さない）。直す出来事を `decide` が受けないときも、記録だけにします（理由に `:not-accepted` を付ける）。

### 指揮（影）

指揮（`Director`。名前 `main` の 1 つだけ）は、Issue ごとの状態（`src/core/types.ts` の `IssueState`）を SQLite に持ちます。判定は `src/core/` の関数を呼ぶだけです。

| 外に見せる口（RPC）                     | すること                                                                                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receive({ deliveryId, issue, event })` | 番の出来事（`TurnEvent`）を受け、`decide` で番を決め、関門（`admit`）を回し、アラームを掛け直す。答えは `{ duplicate, accepted }`。同じ `deliveryId` の 2 回めは何も変えない |
| `snapshot()`                            | Issue ごとの状態の一覧（`GET /state` が使う）                                                                                                                                |
| `alarm()`（Cloudflare が呼ぶ）          | 期限が来た Issue を `expire` し、関門を回す。例外はここで受け、必ず次のアラームを掛ける（失敗したときは 1 分後）                                                             |

- アラームは 1 つだけなので、いつも、いちばん近い期限（`nextAlarm`）に掛け直します。期限が無ければ外します。
- 期限切れ（AI の番・外の番）は、同じ仕事を回を上げて出し直します。期限切れは 2 つに分けて数え、どちらかが続けて 2 回になったら人の番にして `needs:help` を写します（`src/core/deadline.ts`）。
  - 着手しない期限切れ（着手までの 15 分・外の番の 4 時間）: `expired`。回を取ると 0 に戻ります（前の回が空振りでも、着手した回が後で黙ったときは出し直す）。
  - 着手した後に黙った期限切れ（回を取った後の 20 分。生存の知らせで延びる）: `stalled`。回を取っても 0 に戻りません（取っては黙る輪を、2 回で止める）。
  - どちらも、出来事で番が移ったら 0 に戻ります。
- 外の番の期限切れで、Pullfrog の合否がもう通っている（CI だけを待っている）ときは、レビューの起こし直し（`rereview`）は無駄なので起動せず、人の番にします。
- Approve 待ち（PR の頭の commit で `check` と `pullfrog-approval` が通り、Ready にした後。外の番で `passed`）は期限を持たず、人の番にしません（Issue #122）。入りと出は D1 の `approval_waits`（`migrations/0021_approval_waits.sql`）に残し、待ち時間は `queries/approval-waits.sql` で出します。Approve 待ちは関門の枠を使いません（枠は、人ごとの作業中（AI の番と、Approve 待ちでない外の番）を数える。Issue #125。`docs/routines.md`）。
- 係が期限切れで人の番にした Issue（台帳の `expiredHuman`）は、PR の頭の commit で両方が通ったら、係が `needs:help` を外して Approve 待ちに戻します。人が付けた `needs:*`・人が AI に任せないと決めた後（`implement:interactive` を付けた・`implement:auto` を外した）・ほかの理由の人の番は戻しません。台帳の列 `expired_human` を足す前から人の番にいる行は 0 のままで、係は戻しません（今までどおり人が `needs:help` を外す）。
- 番か回の番号が変わるたびに、移り（Issue・前の番・後の番・理由・回の番号・時刻）を D1 の `turn_transitions` に書きます。時刻は 2 つあります。`at` は出来事の時刻（関門・期限切れは指揮の時刻）、`processed_at` は指揮が処理した時刻（指揮の時計。`director_actions` にもある）です。受け箱から遅れて渡された出来事では `at` の並びが処理した順と食い違うので、処理した順に並べるときは `processed_at` を使います（`0003_reconcile.sql` より前の行は NULL）。理由は、番の出来事の種類・`gate`（関門）・`expire`（期限切れ）です。
- core が返す「すること」（Routine の起動を頼む・ラベルを写す）は、D1 の `director_actions` に書きます。影の間（既定）は書くだけで、どこにも送りません（`shadow` = 1）。
- 影かどうかは、`wrangler.jsonc` の `vars` の `DIRECTOR_MODE` で切り替えます。`"live"` のときだけ、することを `src/dispatch.ts` の `sendActions` に渡し、Queues に送ります。ほかの値は影です。
- 影かどうかは、**判定した時**に「すること」ごとに持ちます。送るのは、判定した時も送る時も `"live"` のものだけです。影の間に溜まった記録（D1 に書けずに残ったもの）は、`"live"` に替えた後に書き直しても送りません。`"live"` で判定した後に影へ戻したものも送りません（戻すときに止まるように）。
- キューの受け手も、届いた時に影かどうかを読みます。`"live"` の間にキューへ入り、429 などで遅れて届いた依頼でも、影へ戻した後なら `/fire` も GitHub も呼ばずに受け取ります（起動の依頼は `routine_fire_attempts` に `dropped-shadow` として残し、ラベルの写しはログに残す）。
- 状態と書くはずの記録は、1 つのトランザクションで SQLite に入れてから D1 に書きます。D1 に書けなかった記録は SQLite に残り、1 分後のアラームか次の出来事で書き直します。

### Routine の起動（`FIRE_QUEUE`）

`"live"` のときの「Routine の起動を頼む」は、起動のキュー（`routines-metrics-fire`）に `{ "issue": 7, "run": 2, "job": "implement" }` を入れます。受け手（`handleFireBatch`）は、指揮に始めてよいかを聞いてから `/fire` を呼びます。

- **依頼は Issue・回・仕事の 3 つで一意**です。指揮が依頼ごとに、起動したか・あきらめたか・セッションの ID を SQLite に持ち、終わりの形になったら D1 の回の行（`runs`）にも書きます（`routine_fires` には、0019 から書かない。表と前の行は残す）。もう起動した依頼・その回をもう待っていない依頼（回が進んだ・回が取られた）は、呼ばずに受け取ります。別の受け手が起動している間（2 分）と、429・失敗で遅らせて待っている間は、依頼に印を付けたままにし、同じ依頼が来たら印が切れる時刻まで後へ回します。だから、同じ依頼を 2 回受けても `/fire` は 1 回です（指揮が送る口に渡せず、同じ依頼をもう一度送ったときも同じ）。
- `/fire` の本文の `text` は、`{"issue":7,"run":2,"claim_url":"https://<Worker の URL>/claim"}` だけです。指示の文は入れません（起動したセッションでは、信頼できないデータとして扱われる。何をするかは Routine の指示文に書く。案は `docs/routine-prompt.md`）。
- ヘッダは `Authorization: Bearer <口のトークン>`・`anthropic-version: 2023-06-01`・`anthropic-beta: <ROUTINE_FIRE_BETA>`（空なら付けない）です。
- 起動の口は、回の持ち主の口の並び（人ごとの秘密の値 `ROUTINE_FIRE_PORTS_<ログイン名>` に登録のある人。1 人 3 つまで）か、既定の口の並び（`ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN` と `ROUTINE_FIRE_PORTS_DEFAULT`）です。指揮が始めてよいと答えるときに口の名前を決め、受け手がその口の URL とトークンを引きます。先頭の口が 429・やり直しても無駄な答え・続く 5xx を返したら、次の口で起動します。人の口がどれも使えなくても既定の口には移らず、どの口も使い切ったら人の番にします。429 は口ごとに数え、その口の依頼だけを待たせます。口の並びは、リファインメント（`refine`）と実装（`implement`。直し・レビューの起こし直しも）の種類ごとにも書け、書いていない種類の仕事は起動せずに人の番にします（Issue #125・#128・#129。`docs/routines.md`）。
- 指揮は、始めてよいと答えるときに、その試みを D1 の `routine_fire_attempts` に結果の分からない行（`result` が NULL）として書いてから返し、結果を受けたら同じ行に結果を書きます。`/fire` の後、結果を渡す前に受け手が落ちた試みは、NULL のまま残ります（空振りの割合で、起動に数える）。
- 以下の 429・5xx・4xx の扱いは、口ごとです。控えの口があれば、429・やり直しても無駄な答え・同じ口で 5 回続いた 5xx の後は、次の口に移ります（`docs/routines.md` の「次の口に移るとき」）。あきらめるのは、どの口も使い切ったときです。
- **429** は、その口を `Retry-After`（秒数か日付。無ければ 60 秒。24 時間まで）の間待たせます。どの口も待っていれば、いちばん早く空く時刻まで遅らせて受け直します。依頼は消しません。429 は失敗に数えません。
  - 待つ間に着手までの期限が切れて出し直さないよう、指揮が期限を「起動できる時刻 + 15 分」まで延ばします。
  - キューの受け直しがそれより遅れて期限が来ても、その回の起動を待っている（429・5xx で遅らせている）間は期限切れに数えず、期限を「次に試せる時刻（過ぎていれば今）+ 15 分」に延ばします（`director_actions`・`turn_transitions` の理由は `fire-wait`）。
  - 最初に起動を試みてから 1 時間（`MAX_FIRE_WAIT_MS`）を過ぎたら、起動をあきらめて人の番にし、`needs:help` を写します（理由は `fire-timeout`）。待つ間の期限は「最初の試み + 1 時間」で頭打ちにし、429 の結果を受けたとき・始めてよいかを聞かれたとき（`beginFire`）にも上限を見ます（Retry-After が長くても、上限の後には呼ばない）。
- 起動できたら、着手の期限（15 分）を、起動できた時刻から数え直します（起動が遅れた分だけ、セッションの持ち時間が減らないため）。
- **5xx・408・通信の失敗**は、30 秒から倍に延ばして（15 分まで）同じ口で受け直します。同じ口で 5 回続いたら、その口を使い切って次の口に移ります。ほかの 4xx（401 など）は、やり直しても無駄なので、その口をすぐに使い切ります。送り先・トークン・`WORKER_PUBLIC_URL` が置かれていないときも同じです。どの口も使い切ったら起動をあきらめ、指揮が人の番にして `needs:help` を写します（`director_actions` の理由は `fire-failed`）。
- 受け直すたびに Queues のやり直しの回数が増えるので、起動のキューの `max_retries` は上限の 100 にしています。

### GitHub への写し（`GITHUB_SYNC_QUEUE`）

`"live"` のときの「ラベルを写す」は、写しのキュー（`routines-metrics-github-sync`）に `{ "issue": 7, "add": [...], "remove": [...], "seq": 3 }` を入れます。受け手（`handleGithubSyncBatch`）は、GitHub の REST API で外してから付けます（`DELETE /repos/{owner}/{repo}/issues/{n}/labels/{name}` → `POST /repos/{owner}/{repo}/issues/{n}/labels`）。

- 写しは、いつも「この Issue の番のラベルはこれ 1 つ」という形です（付ける 1 つのほかの `refine`・`status:ready`・`status:in-progress`・`needs:answer`・`needs:help` と旧ラベルを、すべて外す。`src/core/step.ts` の `statusAction`。整え終えたときだけ `implement:auto`・`implement:interactive` も一緒に付ける。`implement:*` は外さない）。だから、いちばん新しい写しだけを書けば足ります。付けるのが先、外すのが後です（Issue #66。外した瞬間に人の番のラベルが無くなると、こだまを見分ける前の出来事が、人が外したと読まれるため）。外すのは、付けた後の答え（POST が返すラベルの一覧）でまだ付いているものだけです。付けるものが無い写し（下の終わった Issue の写し）は、先に `GET /repos/{owner}/{repo}/issues/{n}/labels` で付いているラベルを読み、まだ付いているものだけを外します。
- 番が `done` に移るとき（PR のマージ・Issue を閉じた）は、番のラベルをすべて外す写しを出します（Issue #97。付けるものは無い。`src/core/step.ts` の `doneLabelsAction`）。`implement:auto`・`implement:interactive` は、どう作ったかの記録として残します。そのこだまは今までどおり中身で見分けて受け流し、`done` の Issue はどの出来事でも番を動かしません。
- `seq` は、指揮が Issue ごとに付ける写しの番号です。受け手は書く前に指揮に聞き（`beginLabel`）、もっと新しい写しがある・もう書いた写し・今の番に合わない写し（例: 人の番の写しが遅れている間に、人が付け直して AI の番になった）は捨てます（`src/core/run.ts` の `labelFits`）。同じ Issue の別の写しを書いている間（3 分）は、後で受け直します。書き終えたら（書けなくても）指揮に知らせます（`endLabel`）。5xx で遅れた古い写しが、新しい写しの後に GitHub を上書きすることはありません。

- 外すときの 404（もう付いていない）は成功に数え、付けるのは付いていても同じ結果なので、同じ写しを 2 回受けても結果は同じです。
- 上限（429、または残りが 0 か `Retry-After` 付きの 403）は `Retry-After` か上限が戻る時刻まで、5xx は間を空けて受け直します。ほかの失敗は記録して受け取ります。`max_retries` は 10 です。
- 受け取るたびに、結果を D1 の `github_writes` に残します（下の「GitHub への書き込みの結果」）。
- トークンは `GITHUB_WRITE_TOKEN`（書き込みの権限が要るのはここだけ）。リポジトリは `vars` の `GITHUB_REPOSITORY`（`owner/repo`）です。

### だれの操作か・係の書き込みのこだま（Issue #70）

この PoC では、持ち主（人）・Routine のセッション・係の書き込みが同じ GitHub のアカウントで動きます。出来事の送り手（`sender`）は 3 つとも同じなので、送り手では出来事を捨てません（捨てると、人の操作まで捨てる）。前の設定 `GITHUB_WRITE_LOGIN`（送り手が書き込みのアカウントなら、係が書くラベルの出来事を捨てた）は、人と同じアカウントを入れると人の指示を捨てる形しか作れないので、無くしました。

- 係の書き込みのこだまは、中身で見分けます（`src/core/echo.ts`）。写しの受け手が書き始めるとき（`beginLabel`）に、指揮が「どの Issue に・どのラベルを・付けるか外すか・いつ」を覚えます。届いたラベルの出来事が、覚えた変更と同じ Issue・ラベル・向きで、書いている間（前後に 1 分のずれ）に GitHub で起きたものなら、こだまとして受け流します（1 つの変更で 1 つの出来事だけ。番も、順の決まりの時刻も動かさない）。
- 指揮は、届いたラベルの出来事の `issue.labels` から、Issue に付いているラベルの一覧を覚え（Durable Object の `issue_labels`。Issue ごとに 1 行で、消さない。小さいので残す）、付いていると知っているラベルを付ける写しはこだまを覚えません。人の操作として通した出来事と同じラベルで向きの逆の覚えは、間をその出来事の時刻までに縮めます（こだまが遅れた・落ちた後の、人の付け直しを取り違えない）。
- 書き終えたら（`endLabel`）、受け手が本当に外したラベルを知らせ、外すと覚えたのに外していない（付いていなかった）ラベルの覚えを消し、認める間を書き終えた 1 分後までに縮めます。
- 向きの逆の操作（係が付けた `status:ready` を人が外した、など）は、こだまと重なっても人の操作として扱います。人が係より先に同じラベルを付けたときは、係の書き込みが GitHub を変えないので、こだまは来ません（2 重に数えない）。
- 時刻は GitHub で起きた時刻（`githubEventTime`）で比べるので、受け箱の渡し直しで遅れて届いたこだまも見分けます。
- 捨てた出来事は、`github_events.ignored` に理由を残します（`migrations/0015_actor.sql`）。`echo`（こだま。指揮が後から埋める）・`no-permission`（書き込みの権限の無い人の、変更を求めるレビュー）・`fork`（fork から出た PR）・`wrong-app`（合否のチェックの名前でも、決めた App のものでない）。理由ごとの数は `queries/ignored-events.sql` で見ます。テストは `test/worker/actor.test.ts`（送り手はすべて同じログイン名）です。
- 送り手を見ないまま残る見分け: PR を Ready にした `ready_for_review` のこだまは、Approve 待ちの印で受け流します（`src/core/turn.ts` の `onPrReady`）。Pullfrog のレビューの書き手は login（`pullfrog[bot]`）、合否のチェックは App の slug で見ます。`.mergify.yml` の `author=`（`ROUTINE_PR_AUTHOR`）は Mergify の条件で、係は出来事を捨てません。

### `POST /claim`・`POST /done`

起動した Routine のセッションが呼びます。手順の案は `docs/routine-prompt.md` にあります。

| 道            | 確かめること                                                               | 本文                                               |
| ------------- | -------------------------------------------------------------------------- | -------------------------------------------------- |
| `POST /claim` | `X-Factory-Claim-Key: <鍵>`（`ROUTINE_CLAIM_KEY`。時間の差が出ない比べ方） | `{ "issue": 7, "run": 2, "session_id": "<任意>" }` |
| `POST /done`  | `X-Factory-Done-Token: <合言葉>`（`/claim` が返した `token`）              | `{ "issue": 7, "run": 2, "outcome": "..." }`       |

- 3 つの口（`/claim`・`/done`・`/signal`）は、口ごとのヘッダがあれば、それだけで通す・断るを決めます。無いときだけ `Authorization: Bearer` を見ます。クラウドの環境では、ネットワークの秘密の値を置いたホストへの `Authorization` を、プロキシが OTLP の鍵で上書きするので、Routine のセッションとフックは口ごとのヘッダで送ります（`Authorization` に別の口の鍵が入っていても、口のヘッダだけで決まる）。
- `/claim` の `session_id` は任意です（Routine のセッションの ID。英数字と `_`・`-`・`.`・`:` の 200 文字まで。形が合わなければ 400）。`routine_claims.session_id` に残し、OpenTelemetry の記録（`otel_events.session_id`）を Issue と回に結ぶのに使います。

`/claim` は、その回を取れたのが先の 1 つなら、仕事の中身（`job`・ブランチの名前 `branch`・PR の向き先 `base`。`docs/naming.md`）と、その回だけに効く合言葉を返します（指揮のトランザクションの中で、core の `claim` と、回ごとに 1 行の記録で決める）。取れなければ「何もせずに終える」を返します。どちらも 200 です。鍵が合わない・空なら 401、本文の形が合わなければ 400 です。

```json
{ "claimed": true, "action": "work", "issue": 7, "run": 2, "job": "implement", "token": "<43 文字>", "done_url": "https://<Worker の URL>/done" }
{ "claimed": false, "action": "exit" }
```

- 実装（`implement`）は AI の番で、まだ取られていない今の回だけが取れます。取ると `status:in-progress` を写し、期限を 20 分にします（生存の知らせが届くたびに、届いた時刻から 20 分に延ばす）。レビューの起こし直し（`rereview`）は外の番の今の回が取れます。
- 合言葉は 32 バイトの乱数（base64url）です。指揮は SHA-256 だけを持ちます。

`/done` の `outcome` は `pr-created`（PR を作った。まだ AI の番なら外の番にする）・`refined`（整え終え、AI の実装を勧める。`status:ready` と `implement:auto` を写して実装の待ち）・`refined-interactive`（整え終え、人と対話するセッションで進める。`status:ready` と `implement:interactive` を写して人の番）・`fixed`（直し終えた）・`blocked`（確認事項で止まった。人の番にして `needs:answer`）・`failed`（失敗した。人の番にして `needs:help`）です。答えは 200 の `{ "done": true, "issue": 7, "run": 2, "outcome": "..." }` で、同じ `/done` を 2 回受けても答えも状態も同じです。合言葉が合わなければ 401、回が古い（期限切れで出し直した後）か前に違う終わり方を受けていれば 409、本文の形が合わなければ 400 です。

### `POST /owner`（古い回のセッションが降りる。Issue #65）

`.claude/hooks/owner-guard.mjs`（PreToolUse の Bash）が、外へ送るコマンド（`git push`・PR を作る・変える `gh pr`・書き込みの `gh api`）の前に呼びます。鍵は `/claim` と同じ（`X-Factory-Claim-Key`）。本文は `{ "session_id": "...", "env_session_id": "<任意>" }`（形は `/claim` の `session_id` と同じ。合わなければ 400）。`/claim` で名乗った ID で引き、読むだけで番は動かしません。答えは 200 の `{ "owner": "current" | "stale" | "unknown" }` です（判定は `src/core/owner.ts`）。

- `current`: その ID がいちばん新しく取った回の終わりをまだ受けておらず、回が今のもので、番が AI（取ったまま）か外（PR を作った後、`/done` の前）。
- `stale`: その ID は回を取ったが、回が進んだ（出し直した）・終わりを受けた・人の番や待ちや終わりに戻った。
- `unknown`: その ID は回を取ったことが無い。ID が 2 つ来たら、どちらかが `current` なら `current`、次に `stale`。

フックは `stale` のときだけ、そのコマンドを断ります（標準出力に PreToolUse の `permissionDecision: "deny"` の JSON、終了コード 2）。環境変数（`FACTORY_WORKER_URL`・`FACTORY_CLAIM_KEY`）が無い・係に届かない・答えが遅い（2 秒）ときは通し、届かなかったことを標準エラーに 1 行出します。断られたセッションの終わり方は `docs/jobs/README.md` にあります。断った要求（401・400）は、口 `owner` として `rejected_requests` に残します（`migrations/0013_rejections_owner.sql`）。

### 起動・着手・終わりの記録（D1）

集計のために、指揮が次の表に書きます（`migrations/0004_dispatch.sql`。時刻は UNIX 時刻のミリ秒）。

| 表                      | 1 行になるとき                                                                                                                                                                                    | 列                                                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routine_fire_attempts` | `/fire` を 1 回呼ぶ前（429・失敗のやり直しも 1 回ずつ）。結果を受けたら同じ行に書く（`called_at` は、呼ぶ前は始めてよいと決めた時刻、結果を受けたら受け手が `/fire` を呼んだ時刻に書き直す。#96） | `issue`・`run`・`job`・`result`（`fired`・`rate-limited`・`error`・`fatal`・`dropped-shadow`。結果が分からなければ NULL。`migrations/0006_pre_live.sql`）・`http_status`・`retry_after_seconds`・`session_id`・`called_at`                                                               |
| `routine_fires`         | 起動の依頼が終わりの形になった（起動した・あきらめた）。0019 から書かない（`runs` に移した。行は残す）                                                                                            | `id`（`<issue>:<run>:<job>`）・`issue`・`run`・`job`・`status`（`fired`・`failed`）・`session_id`・`failures`・`at`                                                                                                                                                                      |
| `routine_claims`        | 鍵と本文の形が合った `/claim` を受けた（取れなかったものも）                                                                                                                                      | `issue`・`run`・`job`（取れなければ NULL）・`claimed`（1・0）・`session_id`（名乗ったセッションの ID。`0006_pre_live.sql`）・`received_at`                                                                                                                                               |
| `routine_dones`         | 合言葉が合った `/done` を受けた                                                                                                                                                                   | `issue`・`run`・`outcome`・`result`（`accepted`・`duplicate`・`stale`・`conflict`）・`received_at`・push の前のレビュー（`prereview_rounds`・`prereview_rejections`・`prereview_result`・`prereview_blocking`。`/done` の任意の項目 `prereview` の形の合う値。無ければ NULL。Issue #68） |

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
      "waitingSince": null,
      "labelGaveUp": null
    }
  ]
}
```

`labelGaveUp` は、ラベルの写しの受け手が書くのをあきらめ、まだ後の写しで書き直していない写しの番号と時刻（`{ "seq": 3, "at": 1797303723456 }`）です。GitHub のラベルが、指揮の番と食い違っているかもしれない印です。

### GitHub への書き込みの結果（D1、#62）

写しのキューの受け手（`src/dispatch.ts`）は、ラベルの写し・PR を Ready にする書き込みを 1 回受け取るたびに、D1 の `github_writes`（`migrations/0012_github_writes.sql`）に 1 行を書きます。本文・秘密の値は残しません。記録は要の道に入れないので、D1 に書けなくても受け手は止まりません（ログだけ）。

| 列                                            | 中身                                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`                                        | `label`（番のラベルの写し）・`ready`（PR を Ready for Review にする）                                                                      |
| `seq`・`pr`・`sha`                            | 写しの番号（`label`）・PR の番号と頭の commit（`ready`）                                                                                   |
| `result`                                      | `written`（書いた）・`unchanged`（もう Ready）・`stale`（古い頼み・古い写し）・`retry`（上限・5xx で受け直す）・`gave-up`（あきらめた）    |
| `http_status`                                 | 最後に受けた GitHub の応答の状態（呼ぶ前に決まった・通信の失敗は NULL）                                                                    |
| `graphql_error_type`・`graphql_error_message` | Ready の GraphQL の答えの最初の誤りの `type` と、`message` の先頭 200 文字（200 でも誤りが返ることがある）                                 |
| `attempts`                                    | キューから受け取った回数。10 回め（`wrangler.jsonc` の `max_retries` と同じ）でまだ受け直すなら、キューが黙って捨てる前に `gave-up` にする |

- あきらめた Ready は、指揮に知らせ（`readyFailed`）、Approve 待ちでその commit を待っていれば人の番にして `needs:help` を写します（Mergify は draft を入れないので、待ってもマージされない）。
- あきらめたラベルの写しは、番を動かさず、`GET /state` の `labelGaveUp` に出します（人の番の写しも、同じ理由で書けないことが多いため）。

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

`cloudflare:workers` の `exports` で Worker を呼び、`env` で設定の結び付き（`DIRECTOR`・`DB`・`FIRE_QUEUE`・`GITHUB_SYNC_QUEUE`）を使います。キューの受け手は、`cloudflare:test` の `createMessageBatch` で作った batch を `handleFireBatch`・`handleGithubSyncBatch` に渡し、`getQueueResult` で受け取り・受け直しを確かめます（遅らせる秒数は `getQueueResult` に出ないので、テストの中で `retry` の引数を控える）。外への呼び出しは、`deps.fetch` に偽の `/fire`（`test/worker/support/fake-fire.ts` の `FakeFire`）か偽の GitHub（`fake-github.ts`）を渡し、外へは出しません。`FakeFire` は答え方（`ok`・`rate-limited`・`rate-limited-once`・`server-error`・`network-error`）を途中で切り替えられ、`handle(request)` はそのまま偽の Worker の `fetch` にも使えます。Durable Object の中を確かめるときは、`cloudflare:test` の `runInDurableObject` を使います。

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

D1 の表は、テストの前に作ります。`vitest.config.ts` で `@cloudflare/vitest-plugin` の `readD1Migrations` で読んでテスト用の結び付き（`TEST_MIGRATIONS`）に渡し、設定ファイル（`test/worker/setup.ts`）の中で `cloudflare:test` の `applyD1Migrations` で当てます。秘密の値（`GITHUB_WEBHOOK_SECRET`・`SIGNAL_KEY`・`STATE_READ_KEY`・`ROUTINE_FIRE_TOKEN`・`ROUTINE_CLAIM_KEY`・`GITHUB_WRITE_TOKEN`）は、`vitest.config.ts` でテストだけの値を渡します。`ROUTINE_FIRE_URL`・`GITHUB_API_URL` も、届かない名前（`.invalid`）に向けています。

壊す試験（`test/worker/chaos.test.ts`）は、`test/worker/support/factory.ts` の台（`Factory`）で、受け口・指揮・キューの受け手・`/claim`・`/done`・毎時の Cron（渡し直しと突き合わせ）を、本物の関数のまま端から端まで流します。指揮は試験ごとに別の名前にし、受け口などが使う `DIRECTOR` をその指揮に向けます。指揮が送る「すること」は、台の箱（本物のキューの代わり）に入れ、`pump()` で本物の受け手に渡します。外は偽の `/fire` と偽の GitHub だけです。時刻は Vitest の偽の時計（`vi.useFakeTimers({ toFake: ["Date"] })`・`vi.setSystemTime`）で進めます。Worker の `Date.now()` も指揮の `now()` も同じ時計を読むので、テストのための口は足していません。アラームは、`advanceTo()` が、掛かっている時刻が来た順に `runDurableObjectAlarm` で鳴らします（偽の時計は、workerd が自分でアラームを鳴らさないよう、遠い先の時刻から始めます）。

突き合わせのテスト（`test/worker/reconcile.test.ts`）は、`runReconcile` の第 3 引数に偽の `fetch` を渡し、GitHub の API を偽の応答にします（外へは出ない）。Cron の入り口（`scheduled`）は、`cloudflare:test` の `createScheduledController` で呼びます（テストでは `GITHUB_READ_TOKEN` を置かないので、突き合わせは飛ばす）。

### PR・PR の版・チェック・レビュー（D1、#79）

PR とその版（頭の commit）を実体の表に、チェックとレビューを事実の表に持ちます（`migrations/0016_pr_entities.sql`。設計は Issue #67 のコメント）。取り出しは `src/core/pulls.ts`、書くのは指揮です。

- 受け口は、`pull_request`（どの action も）・`check_run` の `completed`・`pull_request_review` の `submitted` から事実（`PrFact`。本文は入れない）を取り出し、`github_events` の `fact` の列と、受け箱（`director_inbox.pull`）に入れます。番の出来事にならない出来事（commit を積んだ `synchronize`・数えないチェックなど）も、事実だけを受け箱に入れます（`event` は `null`、Issue を引けなければ `issue` は 0）。
- 指揮は、事実を台帳（`pulls`・`pull_revisions`）に書いてから番を決め、D1 に書く記録を送り待ち（outbox）に積みます。送り待ちは 2 段で流します。まず、まだ送っていない「すること」（起動・ラベルの写し・Ready）を送り待ちの量に依らず全部送り、その後で記録を 50 件ずつ D1 に書きます。D1 に書けない間に記録が溜まっても、番の移り・起動・ラベルの写しは進み、記録は次の出来事かアラームで書き直します（送った「すること」は送り直さない）。
- 事実だけの出来事は、指揮へ渡せなくても受け口は 200 を返します（番は動かさない。受け箱に残り、毎時の Cron が渡し直す）。番の出来事は、今までどおり 500 を返します。
- `github_events` には、出来事の commit（`sha`）と、`pull_request` の差分の大きさ（`additions`・`deletions`・`changed_files`）も残します。今ある行は NULL のままです。

| 表              | 1 行                        | 書き方                                                                                                                                                                                                                                                                                                                                                            |
| --------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pull_requests` | PR                          | 書き直す。今の姿は `updated_at` の新しい出来事だけで直す（順が入れ替わっても、閉じた PR を開き直さない）。`ready_at` は最初に Ready になった時刻・`merge_sha` はマージしたときだけ                                                                                                                                                                                |
| `pr_revisions`  | PR の版（PR と頭の commit） | 指揮が最初に見たときに `seq`（この PR の何番めか）と `run`（その時、Issue の今の回が AI の番で取られていれば、その回。その回が `pr-created`・`fixed` で終わった後 10 分の内も、その回。ほかは NULL）を決める。差分の大きさは分かったときに埋める。`seq` は指揮が見た順で、積んだ順とは限らない（後の commit のチェックが `synchronize` より先に届くと入れ替わる） |
| `check_results` | 終わったチェック            | 足すだけ（主キーは GitHub のチェックの ID。同じ出来事が 2 回届いても 1 行）                                                                                                                                                                                                                                                                                       |
| `reviews`       | 出したレビュー              | 足すだけ（主キーは GitHub のレビューの ID）。Pullfrog のものだけ、止める指摘・止めない指摘の件数を本文から数える（読めない書式は件数 NULL・`parsed` 0。本文の無い返事は数えず `parsed` NULL）。本文は残さない                                                                                                                                                     |

- 外部キーの制約は付けません。チェックやレビューが PR の出来事より先に届くことがあり、制約があると書き込みが落ちる（D1 の batch が丸ごと止まる）ためです。表の間は `pr`・`(pr, sha)` で結びます。
- Pullfrog の本文の数え方: 頭の引用（`> `）の 1 行めが `✅`・`ℹ️` なら止める指摘は 0、`[!IMPORTANT]` なら続く引用の行の数（`### Blocking` があればその項目の数）。止めない指摘は `### Non-blocking` の下の上の段の項目の数です。止める指摘の数は、要約の行の数で近く数えたもので、行の指摘（P1 など）そのものは数えません（要約 1 行に 2 つの指摘がまとまると、少なく出る）。
- 台帳の `pulls` は、PR ごとに Issue・頭の commit・開いているかを持ちます。Issue の今の PR は、いちばん新しい（番号の大きい）開いた PR です。マージせずに閉じた PR（`pr-closed`）が今の PR でなければ、番は動かしません（前の PR を人が閉じても、今の PR の番は止めない）。直しの回数・合否の通った commit は、まだ Issue の行にあります（移すのは別の Issue）。
- ビュー `review_rounds` は、1 行 = PR の版で、差分の大きさ・CI のチェック（`check`）の結論と時間（`check_ms`）・Pullfrog の合否と指摘の件数を出します（同じ版で何度か終わったものは、いちばん後のもの）。
- 4 つの表は、`queries/rebuild-pull-requests.sql`・`rebuild-pr-revisions.sql`・`rebuild-check-results.sql`・`rebuild-reviews.sql` で `github_events` から作り直せます。読むのは `fact` の列なので、0016 を当てる前に受けた行からは作れません。`run` は台帳が無いので `routine_claims`・`turn_transitions` から近い値を出します（同じミリ秒の前後は見分けない）。

### 回とセッション（`runs`・`sessions`。Issue #96）

回（Issue の 1 回の仕事）とセッションを、実体の表に持ちます（`migrations/0019_runs.sql`。設計は Issue #67 のコメント。PR の表（#79）の次）。

| 表         | 1 行                               | 書き方                                                                                                                                                                                                                                                                                                                                            |
| ---------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`     | 回（`issue`・`run`）               | 指揮が送り待ちを通して書き直す。`job`・`requested_at`（起動を決めた時刻）・`fired_at`（`/fire` が通った時刻）・`claimed_at`・`ended_at`・`end_kind`（`done`・`expired`・`fire-failed`・`superseded`）・`outcome`（`done` のときの `/done` の終わり方）・`fire_failures`・`session_id`（`/fire` が返したセッション）。終わりは先に書いたものを残す |
| `sessions` | セッション（OTel の `session.id`） | `POST /otlp/v1/logs` が、記録を入れるたびに、そのセッションの `otel_events` から書き直す。`issue`・`run`（resource の `factory.issue`・`factory.round`。無ければ NULL）・`ccr_session_id`・`model`（いちばん多く API を呼んだモデル）・`first_at`・`last_at`                                                                                      |

- 終わり方: `/done` を受けた回は `done`。番の移りで、AI の番か外の番の回が、回の番号が変わったか人の番・待ちの番・終わりの番に移ったときに終わります。`expire` なら `expired`、起動をあきらめた移り（`fire-failed`・`fire-timeout`）なら `fire-failed`、ほか（人の操作・次の回が始まった・マージ）は `superseded` です（`src/core/runs.ts` の `runEnd`）。PR ができて外の番に移るだけでは終わりません（`/done` が後で届く）。
- D1 に書けない間も、番の移り・起動・ラベルの写しは進みます（#79 の 2 段の送り待ち。回の行は記録と同じ batch で書く）。
- 外部キーの制約は付けません（#79 と同じ。`/claim`・`/done`・OTel の記録は起動の依頼より先に届くことがある）。
- `runs` は `queries/rebuild-runs.sql` で `director_actions`・`routine_fire_attempts`・`routine_claims`・`routine_dones`・`turn_transitions` から、`sessions` は `queries/rebuild-sessions.sql` で `otel_events` から作り直せます。0019 は、この 2 つと同じ文で今ある記録から埋め、`routine_fires` の行で足りない値を補います。
- ビュー `run_costs` は、1 行 = 回で、その回のセッションの道具の呼び出しの数・その失敗の数・API の呼び出しの数・トークン・費用（米ドル。Claude Code の見積もり）・いちばん多く API を呼んだモデルを足します。その回のセッションは、`sessions` の `issue`・`run` がその回のものと、`issue`・`run` の無いセッションを `/claim` で名乗った ID（`routine_claims.session_id`）で結んだものです。
- ビュー `turn_intervals` は、1 行 = 番の区間（同じ Issue の隣り合う 2 つの移り）で、`turn`・`run`・`from_at`・`to_at`・`ms`・入った理由（`enter_reason`）・出た理由（`exit_reason`）を出します。まだ出ていない区間は `to_at` が NULL です。
- 回の列の名前は、`session_signals`・`otel_events`・`otel_metrics`・`otel_spans` でも `run` にそろえました（行は保つ）。外から届く名前（resource の `factory.round`・フックの知らせの `round`・`/claim` と `/done` の本文の `run`）は変えず、受け口が `run` の列に入れます。
- 配る順: Worker を先に配り、その後で 0019 を当てます。新しい Worker は、当てる前の D1 では回の列を `round` として書き、`sessions` を書きません（`src/run-column.ts`）。指揮の記録は当てるまで送り待ちに溜まり、当てた後に書きます。逆の順（先に当てる）だと、前の Worker の知らせと OTel の記録の書き込みが、配るまで落ちます。前の Worker の `/signal` と OTLP の logs は、記録と受け箱の INSERT を同じ batch で流すので batch ごと落ち、生存の知らせも指揮に届きません（AI の番の期限が延びず、作業中の回が期限切れで出し直されうる）。

### 集計の問い合わせ（`queries/`）

`queries/` に、D1 の記録から集計を出す SQL を 1 つの問いに 1 つずつ置いています（SQLite の方言。各ファイルの先頭に、分かること・読み方・前提を書いています）。`wrangler d1 execute` で、そのまま流せます。

```bash
npx wrangler d1 execute routines-metrics --remote --file=queries/phase-durations.sql
```

- 手元の D1 に流すときは、`--remote` を `--local` に替えます（既定は手元です）。
- 問い合わせは `phase-durations`（フェーズ別の時間）・`phase-durations-by-task`（種類・リスク・難しさ別）・`double-launch`・`empty-launch-ratio`・`ready-to-launch`・`stop-reasons`・`inbox-backlog`・`rejections`（断ったリクエストの、口・状態・理由ごとの回数）・`ignored-events`（だれの操作かで捨てた出来事の、理由ごとの数。#70）・`approval-waits`（Approve 待ちの入りごとの待ち時間。#122）・`plan-durations-by-issue`・`plan-durations-by-phase`（plan の記録からの、Issue ごと・状態ごとの工程の時間。#173。`docs/plan-durations.md`）・`rebuild-*`（PR・PR の版・チェック・レビューの表を `github_events` から作り直す。#79。回とセッションの表を記録から作り直す。#96）・`backfill-repository`（0025 の前の行のリポジトリの列を埋める。#135）・`repository-precheck`・`repository-values`（0025 を当てる前と埋めた後の確かめ。#135）・`fire-rate-limit`（1 時間ごとの `/fire` を呼んだ数・起動・429 と、答えのヘッダーから読んだいちばん小さい残り。#186）です。
- 記録はリポジトリ（`repository`）ごとです。リポジトリで絞る・分ける形は `docs/repositories.md` の「問い合わせで絞る・分ける」にあります（#135）。結果の使い方は `docs/results/cloudflare-factory-poc.md` にあります。
- テストは `test/worker/queries.test.ts` で、同じ SQL のファイルを読んで、見本の行に流します。

### デプロイの前に人がすること

デプロイは人の作業です。今は、手元と CI のテストだけで確かめています。

#### `wrangler.jsonc` の仮の値を置き換える

| 項目                          | 今の値                | 置き換える値                                                         |
| ----------------------------- | --------------------- | -------------------------------------------------------------------- |
| `account_id`                  | 0 が 32 個            | Cloudflare のアカウントの ID                                         |
| `d1_databases[0].database_id` | 0 の UUID             | `npx wrangler d1 create routines-metrics` が返す ID                  |
| `vars.ROUTINE_FIRE_URL`       | `trig_` の後ろが 0    | 実装の Routine の `/fire` の URL（壊す試験では偽の `/fire` の URL）  |
| `vars.WORKER_PUBLIC_URL`      | `example.workers.dev` | この Worker の URL（`/fire` の本文に `/claim` の送り先として入れる） |
| `vars.GITHUB_REPOSITORY`      | 空                    | 突き合わせで読み、ラベルを写すリポジトリ（`owner/name`）             |

`vars.ROUTINE_FIRE_BETA`（`/fire` に付ける beta のヘッダ。空にすると付けない）と `vars.GITHUB_API_URL` は、そのままで使えます。

PR のブランチの形・PR を作るアカウント・元のブランチ・CI のチェックの名前（`ISSUE_BRANCH`・`ROUTINE_PR_AUTHOR`・`BASE_BRANCH`・`CI_CHECK_NAMES`）は、任意の設定の値です。無ければ今の値で動きます。一覧と入れ方は `docs/naming.md` にあります（Issue #121）。

並行の上限（人ごとの作業中の上限 `WIP_LIMIT_PER_OWNER`。既定 3・人ごとのリファインメントの上限 `WIP_LIMIT_REFINE_PER_OWNER`。既定 3（Issue #204）・全体の上限 `WIP_LIMIT_TOTAL`。既定は無し）も、任意の設定の値です。人ごとの起動の口（人ごとの秘密の値 `ROUTINE_FIRE_PORTS_<ログイン名>`・1 人の口の数の上限 `FIRE_PORTS_PER_OWNER`。どれも任意）の登録の手順と、回の持ち主の決め方は `docs/routines.md` にあります（Issue #125・#128）。

Queues は、`npx wrangler queues create <名前>` で先に作ります。名前は `routines-metrics-fire`（起動の依頼）と `routines-metrics-github-sync`（GitHub への写し）と `routines-metrics-slack`（人の番の Slack の知らせ）です。

人の番の Slack の知らせ（DM と毎時のまとめ。Issue #71）の App の作り方・`SLACK_BOT_TOKEN`・`SLACK_USERS`・`SLACK_DIGEST_CHANNEL`（どれも秘密の値）の入れ方は、`docs/slack.md` にあります。トークンが無い間は Slack を呼ばず、送るはずだった中身を D1 の `slack_notices` に残します。

#### D1 の表を作る

`npx wrangler d1 migrations apply routines-metrics --remote` で、`migrations/` を当てます。初めて置くときは、Worker をデプロイする前に当てます（表が無いと、受け口が出来事・知らせ・記録を D1 に書けない）。動いている Worker に後から足したマイグレーションを当てるときは、そのファイルの頭に書いた配る順に従います（`0019_runs.sql` は **Worker を先に配り、その後で当てる**。先に当てると、配るまでの間、前の Worker の `/signal` が 500 を返し、OTel の記録の書き込みも 5xx で落ちる。`0022_owners.sql` は **先に当て、その後で Worker を配る**。逆にすると、受け箱（`director_inbox`）に新しい列で読み書きできず、受け箱に入れる GitHub の Webhook すべて・`/signal`・OTLP の記録・毎時の突き合わせと渡し直しが落ちる。`0025_repository.sql` は **`queries/repository-precheck.sql` で確かめてから当て、続けて `queries/backfill-repository.sql` を流し、すぐに Worker を配り、配った直後にもう 1 度 `backfill-repository.sql` を流す**。2 つめのリポジトリを配る前に `migrations-next/0026_repository_split.sql` を `migrations/` へ移して当てる。手順は `docs/repositories.md`。`0027_fire_rate_limit.sql` は **先に当て、その後で Worker を配る**。逆にすると、配った Worker の `routine_fire_attempts` への書き込みが無い列で落ちる）。

2 つめのリポジトリに分けて配る（D1 は共有する）ときの手順・設定の値・秘密の値・Webhook・キューの名前の付け方は、`docs/repositories.md` にあります（Issue #135）。

#### GitHub の Webhook を置く

リポジトリの Webhook の送り先を `https://<Worker の URL>/github`、Content type を `application/json`、Secret を `GITHUB_WEBHOOK_SECRET` と同じ値にします。出来事は、Issues・Pull requests・Pull request reviews・Issue comments・Check runs・Check suites を選びます。

#### 秘密の値を置く

秘密の値は、ファイルに書きません。`wrangler.jsonc` の `secrets.required` には名前だけを書きます。`npx wrangler secret put <名前>` で、Cloudflare の秘密の値の置き場に入れます。手元で試すときは `.dev.vars` に書きます（`.gitignore` 済み。commit しない）。

| 名前                              | 中身                                                                                                                                                                                                                                                | 使い始める段階 |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `GITHUB_WEBHOOK_SECRET`           | GitHub の Webhook の秘密の値。署名（HMAC）を確かめる                                                                                                                                                                                                | P1             |
| `SIGNAL_KEY`                      | フックの知らせの鍵。Routine の環境にも同じ値を置く（フックは `FACTORY_SIGNAL_KEY` で読み、`X-Factory-Signal-Key` で送る）                                                                                                                           | P1             |
| `STATE_READ_KEY`                  | 今の番と期限を読むだけの鍵。`GET /state` に `Authorization: Bearer` で送る                                                                                                                                                                          | P2             |
| `ROUTINE_FIRE_TOKEN`              | 実装の Routine を `/fire` で起動するトークン（Routine ごと）                                                                                                                                                                                        | P3             |
| `ROUTINE_CLAIM_KEY`               | `/claim` の鍵。Routine の環境にも同じ値を置く（指示文の案では `FACTORY_CLAIM_KEY` で読む）                                                                                                                                                          | P3             |
| `GITHUB_WRITE_TOKEN`              | GitHub へラベルを写し、draft の PR を Ready にするトークン（Issues と Pull requests の書き込み）。書き込みの権限が要るのはこれだけ。突き合わせ用の読むだけのトークンとは分ける                                                                      | P3             |
| `ROUTINE_FIRE_PORTS_<ログイン名>` | その人の Routine の起動の口の並び（JSON。トリガーの URL とトークン。試す順に 3 つまで）。人ごとに 1 つ。無い人は既定の口で起動する。既定の口の控えは `ROUTINE_FIRE_PORTS_DEFAULT`（任意なので `secrets.required` には書かない。`docs/routines.md`） | P3             |
| `GITHUB_READ_TOKEN`               | 毎時の突き合わせで GitHub を読むトークン。読むだけの権限で足りる（Issues・Pull requests・Checks の read）。無ければ突き合わせを飛ばす（任意なので `secrets.required` には書かない）                                                                 | P2             |

#### フックの知らせを有効にする（持ち主の作業）

受け口をデプロイした後に、持ち主が行います。計画の文書は `docs/plans/cloudflare-factory-poc.md` です。

1. Routine の環境に、環境変数 `FACTORY_SIGNAL_URL`（受け口の URL）と `FACTORY_SIGNAL_KEY`（`SIGNAL_KEY` と同じ値）を置きます。任意で `FACTORY_ISSUE`・`FACTORY_ROUND` も置けます。
2. `.claude/settings.json` の `PostToolUse`・`Notification`・`Stop`・`SessionEnd` のそれぞれに、今ある `probe.mjs` のフックと並べて、次のコマンドのフック（`type` は `command`）を足します。

```text
node "$CLAUDE_PROJECT_DIR/.claude/hooks/notify.mjs"
```

### OpenTelemetry の受け口（`POST /otlp/v1/logs`・`POST /otlp/v1/metrics`・`POST /otlp/v1/traces`）

Claude Code の OpenTelemetry（OTLP/HTTP の JSON）を受け、D1 に残します（Issue #10）。受け口は `src/otlp.ts`、形の直しと間引きは `src/core/otlp.ts`、表は `migrations/0005_otel.sql`（トレースは `migrations/0008_otel_spans.sql`。Issue #47）です。

| 道                      | 残す先         | 1 行の単位                                                                                               |
| ----------------------- | -------------- | -------------------------------------------------------------------------------------------------------- |
| `POST /otlp/v1/logs`    | `otel_events`  | イベント（記録）1 つ。主キーは `<セッションの ID>:<event.sequence>:<名前>`（無ければ残す項目の SHA-256） |
| `POST /otlp/v1/metrics` | `otel_metrics` | メトリクスの点 1 つ。主キーは残す項目の SHA-256。ヒストグラムなどは合計と件数だけ（粗く残す）            |
| `POST /otlp/v1/traces`  | `otel_spans`   | スパン 1 つ。主キーは `<traceId>:<spanId>`（形が合わなければ残す項目の SHA-256）                         |

- 鍵: `Authorization: Bearer <OTLP_KEY>`。合わない・無い・`OTLP_KEY` が置かれていないときは 401 です（`/signal` と同じ比べ方）。
- 本文: `application/json` だけを受けます。protobuf（`application/x-protobuf`）と圧縮（`Content-Encoding`）は 415、JSON でない・形が合わないものは 400、1 MiB を超えるもの・記録（点）が 2000 を超えるものは 413 です。受けたら 200 で `{}`（`ExportLogsServiceResponse`・`ExportMetricsServiceResponse`）を返します。
- 同じ記録を 2 回受けても行は増えません（OTLP の送り手の送り直しで数が狂わない）。時刻の無い記録・点は、受けた時刻を鍵に入れません。
- 残す属性は、許した名前だけです（`src/core/otlp.ts` の `EVENT_ATTRIBUTES`・`METRIC_ATTRIBUTES`・`RESOURCE_ATTRIBUTES`）。プロンプトの本文・道具の入力・API の本文・エラーの文は、届いても残しません。人と組織を指す属性（`user.*`・`organization.*`。`user.id`・`user.email`・`user.account_uuid`・`user.account_id`・`organization.id` など）は、値だけでなく属性の名前の一覧にも入れません。`anthropic.custom_base_url` は真偽値のときだけ残します（文字列なら URL や秘密の値になりうるので捨てる）。記録の本文（`body`）は、`claude_code.*` の形の名前のときだけ名前として読み、ほかは捨てます。
- 知らない名前のイベント・知らない属性でも落としません。許した属性の JSON（`attributes`）と、受けた属性の名前の一覧（`attribute_keys`・`resource_keys`。値は無し）を残すので、後から形を調べられます。名前は、記録の属性 `event.name`（試しでは接頭辞の無い `tool_result` などで届いた）などから読み、接頭辞の無い名前には `claude_code.` を付けてそろえます。名前の分からないイベントは `(unknown)` になります。数は、文字列でも数でも読みます。
- Issue と回は、`OTEL_RESOURCE_ATTRIBUTES` の `factory.issue`・`factory.round` で読みます（記録の属性を先に見て、無ければ resource の属性。文字列の数も受ける）。回は列 `run` に入れます（0019 より前は `round`）。記録を受けるたびに、届いたセッションの行（`sessions`）を書き直します。
- `claude_code.tool_result` のうち Issue と回の分かるものは、受け箱を通して指揮へ生存（`heartbeat`）として渡します（`/signal` の `alive` と同じ道）。Issue と回の属性が無いもの（Routine では起動ごとに付けられない）は、セッションの ID（`session.id`、次に `ccr.session.id`）で指揮に聞き（`sessionRun`）、`/claim` で名乗ったセッションが今その回を取っていれば、その回の生存にします。`/signal` の `alive` も、`issue`・`round` が無ければ同じに結びます。配送の ID は `otlp:<Issue>:<回>:<受けた分>` で、Issue と回ごとに 1 分に 1 回までに間引きます。指揮へ渡せなければ 503 を返します（記録は残り、送り直しと毎時の Cron で渡し直す）。
- トレース（`claude_code.interaction`・`claude_code.llm_request`・`claude_code.tool`・`claude_code.tool.blocked_on_user`・`claude_code.tool.execution`）は、鍵・本文の種類・大きさをログと同じに確かめ、スパンが 2000 を超えれば 413、受けたら 200 で `{}`（`ExportTraceServiceResponse`）を返します。列は、トレースの ID・スパンの ID・親のスパンの ID・名前・始まり（`start_at`）と終わり（`end_at`）・かかった時間（`duration_ms`。終わり − 始まり）・状態（`status`。`unset`・`ok`・`error`。状態のメッセージは残さない）・セッションの ID・Issue と回・道具の名前・モデル・トークン 4 種・成功か（`success`）です。
- スパンで残す属性は `SPAN_ATTRIBUTES`（`model`・トークン・`stop_reason`・`ttft_ms`・`success`・`tool_name`・`duration_ms`・`error_class`・`user_prompt_length` など）だけです。本文に当たる属性（`user_prompt`・`tool_input`・`full_command`・`file_path` など）と知らない属性は、名前だけを `attribute_keys` に残します。スパンの events（道具の出力が入りうる）は、名前だけを `event_names` に残し、events の属性は値も名前も残しません。スパンからは、指揮へ生存を渡しません（生存はログから渡す）。
- 問い合わせは `queries/otel-stop-reasons.sql`（道具の失敗・断られた操作・API の失敗・拒否を、Issue・回・セッションごとに）と `queries/otel-cost-by-issue.sql`（Issue と回ごとの費用とトークン）、`queries/cost-by-job.sql`（仕事ごとの費用とトークンと、どの回にも結べなかったセッションの「その他」。#187）、`queries/otel-spans-by-issue.sql`（スパンを `routine_claims.session_id` に結び、Issue・回・名前ごとに）です。テストは `test/worker/otel-queries.test.ts`・`test/worker/otlp-traces.test.ts` です。費用の問い合わせとビュー `run_costs` の使い分けは `docs/otel-costs.md` にあります。

#### OTLP の受け口を使う（持ち主の作業）

1. `npx wrangler secret put OTLP_KEY` で鍵を置きます（任意の秘密の値なので `secrets.required` には書かない。置かなければ受け口はすべて断る）。
2. Routine の環境に、次の環境変数を置きます。

| 環境変数                              | 値                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_ENABLE_TELEMETRY`        | `1`                                                                                       |
| `OTEL_LOGS_EXPORTER`                  | `otlp`                                                                                    |
| `OTEL_METRICS_EXPORTER`               | `otlp`                                                                                    |
| `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` | `1`（トレースを出す。ベータ）                                                             |
| `OTEL_TRACES_EXPORTER`                | `otlp`（トレースを `/v1/traces` へ送る）                                                  |
| `OTEL_EXPORTER_OTLP_PROTOCOL`         | `http/json`                                                                               |
| `OTEL_EXPORTER_OTLP_ENDPOINT`         | `https://<Worker の URL>/otlp`（送り手が `/v1/logs`・`/v1/metrics`・`/v1/traces` を足す） |
| `OTEL_RESOURCE_ATTRIBUTES`            | 任意。`factory.issue=<Issue の番号>,factory.round=<回>`                                   |

3. 鍵は環境変数（`OTEL_EXPORTER_OTLP_HEADERS` など）に書きません。環境のネットワークの秘密の値として、Worker の URL のホストに `Authorization: Bearer <OTLP_KEY>` を置きます（ネットワークの代理が送るときに付ける）。Worker のホストをネットワークの許可にも足します。
