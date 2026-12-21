# 指揮の決め方（今の姿を読んで決める形）

指揮（`src/director/director.ts`）は、GitHub の今の姿を読んで決めます（Issue #133 で試し、#136 で入れ、#154 で前の決まりと影を消して、この 1 つにしました）。

- 判定: `src/director/core/plan.ts`（決める）・`src/director/core/plan-ledger.ts`（台帳を書き換える・関門を含めて 1 つの Issue を決める）・`src/director/core/label-of.ts`（ラベルとステータスの差分）・`src/github/core/observe.ts`（読んだ答えを今の姿に直す）。
- 指揮の中の動き: `src/director/plan.ts`。GitHub を読む口: `src/github/observe.ts`。
- `DIRECTOR_MODE`（`live`・影）: 影なら、することを D1 の `director_actions` に残すだけで、起動・ラベル・Ready・ステータス・Slack は送りません。

## 形

出来事は「この Issue を見直せ」という合図としてだけ使います。見直すたびに、次の 3 つを順に行います。

1. **読む**（`src/github/core/observe.ts` の `observe`）: その Issue の今の姿を GitHub から読む。
2. **決める**（`src/director/core/plan.ts` の `plan`）: `plan(台帳, 今の姿, 今の時刻)` が、状態の名前・すること・次に見直す時刻を返す。環境変数も時計も読まない。
3. **差分だけ書く**（`src/director/core/label-of.ts` の `writesOf`）: 今の姿と、あるべき姿の差分だけを「すること」にする。

`plan` の決め方は、`src/director/core/plan.ts` の先頭に、上から順の 8 段で書いています。場面ごとの枝は持ちません。場面の表は、R1〜R8 が `test/core/plan-table-r.test.ts`、S1・S2・S5・P1〜P3・B3・E1・E2・T1・T2 が `test/core/plan-table-spbet.test.ts` にあります。

### 台帳（GitHub が知らないことだけ。時刻はどれも係の時計）

| 行               | 持つもの                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 回の行           | 回・仕事・持ち主・頼んだときの PR と頭の commit・頼んだ時刻・起動した時刻・取った時刻・最後の生存の時刻・終わり方と時刻・作った PR の番号                             |
| 人待ちの行       | 理由・入った時刻・係がラベルを書き終えた時刻・解いた時刻・係がラベルを外し終えた時刻・入ったときの回と PR の頭の commit・足りないものを知らせた時刻（解いた行も残す） |
| 頭の commit      | PR の頭の commit ごとに、係がその頭を最初に見た時刻（係の PR だけ）                                                                                                   |
| まとまりの終わり | 係が Issue が閉じたのを見た最後の時刻。台帳は、これより後のものだけを読む（開き直しは新しいまとまり）                                                                 |

持たないもの: 通った commit・Approve 待ちの印・前の仕事・期限・PR やラベルの写し。期限は回の行の時刻と `src/flow/core/rules.ts` の長さから毎回計算します。直しの回数は、今の PR に向いた直しの回の行を数えます（期限切れ・起動の失敗で出し直した回は数えない）。

GitHub の時刻（チェックの `completed_at` など）と係の時計は比べません。人待ちの理由ごとの原因・人がすること・係が解く条件・人がラベルを外して解けるかは、`src/flow/core/flow.json` の `waits` にあります（係が解く条件の述語は `plan.ts` の `UNLOCKS`）。

同じ理由・回・頭の commit で人が解いた人待ちは、係は出し直しません。同じ頭の commit に、直しを 2 度頼みません（回の行の頭の commit で見分ける）。レビュー待ちの「動かない」（4 時間で起こし直す）と、起こし直しの回数は、今の頭の commit について数えます。

### 状態の名前とラベル・ステータス

ラベルは 2 つの軸に分けます。`next:*` は人の指示（次にだれが何をするか）、`state:*` は係の表示（今どうなっているか）で、どちらも 1 つの Issue に 1 つだけ付けます（各リポジトリが Issue Type・Field に写せるように）。前の `status:ready`（整った）と `implement:auto`（AI に任せてよい）は、整えの回の終わりにいつも組で付けていたので `next:implement` 1 つにまとめました。「整ったが進め方は決めていない」の姿は持ちません。待ちの Issue に札は付けず、Issue のステータス（Backlog・Todo）で見せます（優先度の付いたバックログの大半に札が付き、付け外しと Webhook が増えるため）。

係が番として書くラベルは、`state:working` と `state:needs-*` だけです（`state:needs-*` は人と Routine も付け、人が外すと続く）。`next:*` は、ほかの場面では読むだけにします。例外は、整えの回が終わったら整えの回が決めた進め方（`refined` なら `next:implement`・`refined-interactive` なら `next:human`）を 1 度だけ書く（Issue #353）ことと、`next:refine` をリファインメントを始めたときに外す（頼みを受け取った印）ことと、Issue が閉じたら `next:*` を全部外す（仕事のまとまりの終わり。Issue #155）ことと、係の回が作った PR がマージされて Issue が開いたままなら `next:implement` を外す（人待ち `pr-merged` の間も外す。仕事のまとまりの終わり。Issue #147・#310）ことです。合図は今の姿のラベルだけで読みます。人が進め方を替えるときは、付けてから外します（外す → 付けるの順だと、間に合図の無い姿が見え、足りないものの人待ちになりうる）。`next:human` と `next:implement` が並んだら、人が進めるほうが勝ちます。

| 状態の名前（`Phase`）                | 番のラベル（`labelOf`）                            | ステータス（`statusOf`） |
| ------------------------------------ | -------------------------------------------------- | ------------------------ |
| リファインメントの待ち `refine-wait` | 係のラベルを外す                                   | Backlog                  |
| リファインメント中 `refining`        | `state:working`（`next:refine` を外す）            | Backlog                  |
| 実装の待ち `implement-wait`          | 係のラベルを外す                                   | Todo                     |
| 実装中 `implementing`                | `state:working`                                    | In progress              |
| レビュー待ち `review-wait`           | `state:working`                                    | In review                |
| Approve 待ち `approve-wait`          | `state:working`                                    | In review                |
| 直しの待ち `fix-wait`                | `state:working`                                    | In progress              |
| 直し中 `fixing`                      | `state:working`                                    | In progress              |
| 人待ち `human-wait`                  | 理由のラベル（人が止めた・足りないものは、下の注） | 書かない                 |
| 人が進めている `human-driven`        | 下の注                                             | 書かない                 |
| 終わり `done`                        | 係のラベルと人の入力のラベルを外す                 | 書かない                 |

注（Issue #147）: 理由のラベルを書かない人待ち（人が止めた・足りないもの）と人が進めているは、台帳にこの仕事のまとまりの回があれば、係が作業中に書いた `state:working` だけを外します（人が付けた `state:needs-*` や合図には触らない）。台帳にこのまとまりの回が無ければ（人が自分で進めている）、何も書きません（人が自分で付けた `state:working` に触らない）。外すのは今の姿との差分なので、外れた後の見直しでは、もう書きません。

係の回が作った PR がマージされ、Issue が開いたまま（PR の本文が `Refs` など）のときは、人が進めているとして起動せず、`state:working` と `next:implement` を外して、仕事のまとまりを終えます。Issue は閉じません。台帳のまとまりを閉じる（`close`）のは、係が `next:implement` を外し終えたとき（ラベルの写しを書き終えたとき。Issue #155）か、`next:implement` が今の姿から外れたのを見た見直しです（外れる前に閉じると、残った `next:implement` を、新しいまとまりの着手の合図と読んでしまう）。外し終えた後に人が着手の合図を付け直したら、もう一度外さず、新しいまとまりとして始めます。

足りないもの（理由 `missing`）の知らせには、今の姿にあるラベルと、係がその見直しで書き足すラベル（整えの回の終わりの進め方のラベル。`plan` の設定 `adding`。plan はこれを付いたものとして決めるので、整えの直後に `missing` にはならない。Issue #353）を入れません。

ステータスは係の出力で、分類（`category`）と名前の両方で比べます（In progress と In review は、どちらも分類が `started`）。人が手で動かしたら、次の見直しで導いた値に戻します。人待ちの理由（答え待ち・助け待ち）と進め方（自動・人）の書き先は、`label-of.ts` の対応表 `Sink` だけで、ラベルとフィールドを替えられます（今はラベル `LABEL_SINK`）。

Routine が動いている間に人が止めたら（`state:needs-*` を付けた・`next:human` を付けた・Issue を閉じた）、動いている回を「止めた」（`stopped`）で終え、「次の生存の知らせで降ろす」（`stop-run`）を、すること（1 回だけ）に出します。止めた回は期限切れに数えず、出し直しません。人が解いたら、合図と関門で決めます。

「今の PR」は、このまとまりで最後に PR を作った実装の回に結んだ PR の番号で決めます（`/done` が渡す。渡されなければ、係がその後に最初に見た開いた PR を結ぶ）。作ったと終えた PR がまだ見えなければ、回の終わりから外の番の期限（4 時間）まではレビュー待ち、過ぎたら人待ち（PR が見えない）です。頭の commit の行は、まとまりの中のものだけを読みます。

人待ちを解いた後、係が理由のラベルを外し終えるまで（人待ちの行の「外し終えた時刻」）は、残ったラベルを係のものとして読みます（入るときの「書き終えた時刻」と対）。

本番のラベルの組と違えたままにする所: 札 `claude:<ログイン名>` は使わない（係が API で起動する）。`state:working` を残す（台帳に入った状態を GitHub の画面から見えるようにするため。#61）。`status:needs-replan`・`rung:` は扱わない。`priority:`・`risk:`・`effort:` と、`type:` のうち実装しない種類（`type:epic`・`type:spike`・`type:kaizen`）は、自動のリファインメントの拾い方にだけ使う（次の節）。前の名前のラベル（Issue #66 より前の組）は読み替えない（Issue #192）。

### 自動のリファインメント

`PLAN_AUTO_REFINE` が `true` の Worker では、人が `next:refine` を付けなくても、優先度のラベル（`priority:*`）がある Issue を、係がリファインメントの待ちに入れます（`src/flow/core/triage.ts`。ラベルの名前と順は `flow.json` の `triage`）。理由と線は次のとおりです。

- リポジトリ（Worker）ごとに明示して入れる（既定は切）。配りは全部の Worker に同じコードを入れるので、切り替えが無いと、もう `priority:*` を使っているリポジトリで、優先度の付いた Issue が一斉に流れ始めるため。入れると、入れた時点でたまっている優先度付きの Issue も拾う（優先度の順にたまったものを進めるのが目的なので）。一度に起こす数は、リファインメントの枠と起動の残りで抑える。切ると、まだ起動していない待ちは次の見直しで外れる（動いている回は止めない）。値は Worker の GitHub の環境に `WORKER_VAR_PLAN_AUTO_REFINE` で置き、配りで入れる。
- 優先度を、拾ってよい印にする。優先度は人が付ける（係は付けた人を見分けないので、見立てなどの自動のトリアージに優先度を付けさせるリポジトリでは入れない）。優先度が付いていれば、人が一度は見て、進める気があると読めるため。優先度の無い Issue は今までどおり `next:refine` で頼む。名前は `priority:p0`〜`p3`（0 が最も急ぐ）。low・medium・high の語は手間（`effort:`）に使い、種類をまたいで語を被らせないため。
- 拾わない: 未決の点を AI が決めない危険度（`risk:severe`・`risk:critical`）・分けるべき大きさ（`effort:huge`。4 時間超）・実装しない種類（`type:epic`・`type:spike`・`type:kaizen`。keishin-app の `kind:*` にあたるが、Issue の種類なので `type:` に置く）・人待ち（`state:needs-*`）・人が進める（`next:human`）・このまとまりで係がもう回を起こした Issue（`blocked`・`refined-interactive` で終えた後や、係の後で人が合図を外したものを拾い直さない）・PR の見える Issue（マージの後も開いたままの Issue・人の PR）。中身の判定（未決の点・仕組みのファイル）は、リファインメントの手順（`docs/jobs/refine.md`）が質問か人の番に倒す。リファインメントは本文を書き換えるだけでコードを変えないので、ラベルで外しきれなかったものも、ここで止まる。
- 並びの順（`PLAN_AUTO_REFINE` と関係なく効く。人が頼んだ待ちも、優先度の高いものから進めるため）: 直しの待ち → 人が頼んだもの・合図のそろったもの（自動のリファインメントを終えて実装に回ったものも）→ 自動で拾ったもの。同じ組の中は、優先度 → 自動の実装に回りそうな順（`risk:`・`effort:` の見込みが低い順。無ければ真ん中、2 つ付いていれば重い側として数える）→ 待ちに入った順。実装に回ったものを先に通すのは、低いリスクの Issue をマージまで流しきるため。
- 枠と起動の残りは、人が頼んだリファインメントと同じもの（`WIP_LIMIT_REFINE_PER_OWNER`・`FIRE_HOLD_REFINE_AT`）を使う。持ち主は札を付けた人がいないので、担当者か作った人になる。

## 指揮の中の動き

置き場: 判定は `src/director/core/plan.ts`（決める）・`src/director/core/plan-ledger.ts`（台帳を書き換える・関門を含めて 1 つの Issue を決める）、指揮の中の動きは `src/director/plan.ts`。

### 合図と見直し

- **合図**: Webhook の出来事・`/claim`・`/done`・目覚まし（`plan` の「次に見直す時刻」と、起動の期限）・毎時の突き合わせ・ラベルを書き終えた。どれも「この Issue を見直せ」としてだけ使い、出来事の中身で状態を変えません。
  - 例外: `/claim`（取った時刻）・`/done`（終わり方）・起動の結果（起動した・あきらめた）は、GitHub から読めないので回の行に書き、書いてから見直します。
  - 生存の知らせは、回の行の最後の生存の時刻を書き、期限だけの目覚ましを延ばすだけです（GitHub を読まない・見直さない）。人が止めたことは、ラベルの Webhook と毎時の突き合わせの見直しで決まり、降ろすのは `/owner` が `stale` を返すことで伝わります。
- **見直しの待ち**: 見直しを始めたら待ちの行に印を付け、決め終えてから消します（読みの途中で指揮が落ちても、5 分後にもう一度見直す）。見直しの間に届いた合図は、次の 1 回にします。
- **起き直したとき**（Issue #202）: 合図は、先に台帳（`plan_pending`）へ書き、続けてアラームを張ってから、記録を D1 に書きます（`/claim`・`/done`・生存の知らせ・起動の結果など、台帳に書く入り口はどれも同じ順）。配り直しなどで指揮が作り直されたら、作った直後（最初の呼び出しの前。`blockConcurrencyWhile`）に、`plan_pending` に行があり、アラームが無いか、いちばん近い待ちより遅ければ、その時刻に掛け直します（期限の過ぎた待ちは、すぐ鳴る）。見直しの途中で落ちた行（印の付いた行）は、印を付けたときに 5 分後（`TAKEN_LEASE_MS`）へ回してあるので、その時刻に掛け直したアラームで 1 回見直します。指揮は、呼ばれるまで作り直されないので、配り直しの後に合図も無ければ、次の毎時の突き合わせ（下の網）で起きます。
- **見直さない出来事**: 見直しが読まないチェック（CI のまとめの名前でも、Pullfrog の App が付けた合否でもないもの。Pullfrog の実行そのもの・ほかの App のチェック）が終わった出来事は、見直しません（GitHub を読まない。`src/github/core/observe.ts` の `readsCheck`。Issue #155）。受け口が `check_results` の行を `github_events` と同じ batch で書き、指揮へは渡しません（Issue #584）。指揮では 1 件で 10 行書くのに（配送の表・送り待ち）、見直しに使わないので、Workers Free の 1 日の書き込みの上限のために外しました。渡さないと、PR の版を最初に見た時刻（`pr_revisions.first_seen_at`）の材料から外れますが、版は PR の `opened`・`synchronize` と読むチェックでも決まります。変数 `INGEST_FORWARD_ALL_CHECKS` が `true` の Worker では、前のとおり全部指揮へ渡します（有料のプランに移ったら戻せるように）。終わっていないチェックの出来事と `check_suite` は、受け口が指揮へ渡しません。
- **まとめる**: 同じ Issue の合図は、最初の合図から `PLAN_COALESCE_MS`（既定 3 秒）後の 1 回の見直しにまとめます（指揮の表 `plan_pending`。アラームで流す）。見直しの間に届いた合図は、次の 1 回にします。
- **読む**: `src/github/observe.ts` の `readObserved`（読み取りのトークン `GITHUB_READ_TOKEN`）。読めなければ何も決めず、1 分・2 分後に読み直します（3 回まで）。超えたら見直しの記録に残し、毎時の突き合わせに任せます。
- **決める**: `planOne`（`src/director/core/plan-ledger.ts`）。`plan` を関門（人ごとの枠・全体の枠。`gate.ts` の `selectToStart`）と合わせて呼びます。人ごとの枠は、リファインメントと実装で分けて数えます（Issue #204。`docs/design/routines.md`）。待ちの Issue は、直し・レビューの起こし直しの待ちを先に、実装の待ちを後に、同じ種類の中は待ち始めた順に通します（Issue #253）。ほかの Issue は、前の見直しで導いた番で数えます。待ちの順は、待ちに入った時刻を台帳に持ちます（#125 と同じ決め方）。回の持ち主も #125 と同じ（`issue_owners`）。
- **書く**: `plan` の「台帳に書くこと」を `applyPlan` でそのまま当て、することを今ある送る口に渡します。決めることと台帳の書き込みは、1 つのトランザクションの中で済ませます。
- **枠が空いたら**: 作業中だった Issue が作業中でなくなったら、待ちの Issue を見直します（関門を回す）。

### 送る口

| すること                       | 口                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 起動                           | 今ある起動のキューと受け手（口の決まりは #128・#129 のまま）。起動した・あきらめた（`fire-failed` で回を終える）を回の行に書く。上限（429）で待つ間は期限を延ばさない（起動を待つ上限 60 分で数える）                                                                                                                                                                                                                                                                                                                                                                 |
| ラベル                         | `labelOf` の差分を、今ある写しのキューで書く（書き終えないまま 10 分過ぎたら、次の見直しで送り直す）。`next:implement`・`next:human` は、整えの回の終わりに 1 度だけ書く（下の `/done` の行）ほかは書かない（閉じたときに外すことと、係の PR がマージされて Issue が開いたままのときに `next:implement` を外すことだけ例外）                                                                                                                                                                                                                                          |
| `/done` の refined             | `next:implement` を、次の見直しのラベルの書き込みに 1 度だけ足す（控えは `plan_issues.mode_add`。書き終えるか、今の姿にあれば消す。人が外しても付け直さない。閉じた Issue には書かない）。足すラベルは `planOne` に `adding` で渡し、plan は付いたものとして決める（同じ見直しで実装の待ちに入り、人待ちにしない。Issue #353）                                                                                                                                                                                                                                        |
| `/done` の refined-interactive | `next:human` を、refined と同じに 1 度だけ足す（人が進めている。係は起動しない。Issue #353）。あわせて、Routine が理由のコメントを書いていないときに備え、決まった文のコメント（人が進める形になったこと・`next:human` の意味・自動に回すラベル。`src/flow/core/interactive-note.ts`）を、その回に 1 回だけ Issue に書く。見直しが `comment` の「すること」を GitHub への写しのキューに送り、受け手が書く（同じ Issue・回を書いていれば書かない。結果は D1 の `comment_writes`。`migrations/0030_comment_writes.sql`）。影では書かず、見直しの記録の `actions` に残す |
| 人待ちとラベルの順             | 台帳に人待ちの行を書く → ラベルを書く → 書き終えた時刻を台帳に書く（`endLabel`）。解くときも同じ（台帳 → ラベル → 外し終えた時刻）                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Ready                          | 今ある口。Ready の失敗は、受け手があきらめたら人待ち（Ready の失敗）に入る                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ステータス                     | `PLAN_WRITE_STATUS` が `true` のときだけ、`statusOf` の差分を Issue の PATCH で書く（写しのキュー）。書けなくても記録するだけ                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Slack                          | 人待ちに入ったとき（人が止めたものは知らせない）・足りないもの（理由 `missing`）。人待ちの行ごとに 1 回。DM には理由と、理由ごとのすること（`src/slack/core/slack.ts` の `ACTION_TEXT`）を入れる。理由のある人待ちが暦の 24 時間続いたら、再通知を入りごとに 1 回（[slack.md](../runbooks/slack.md)）                                                                                                                                                                                                                                                                 |
| 降ろす                         | 人が止めた回は「止めた」（`stopped`）で終える。そのセッションの `/owner` は `stale` になり、外へ送る前に降りる（Issue #65 の降ろし方）                                                                                                                                                                                                                                                                                                                                                                                                                                |

同じ書き込み（ラベル・ステータス・Ready）は、受け手が書き終えるまで 2 度送りません。

### plan に足した決まり（指揮で動かして見つかったもの）

`src/director/core/plan.ts` の決め方に、場面ごとの枝でなく、次のものを足しました（`test/core/plan-136.test.ts`）。

- **Routine が自分で理由のラベルを付けて止まった**: 理由のラベル（`state:needs-answer`・`state:needs-help`）が付いていて、台帳に解いていない人待ちが無く、最後に終わった回の終わり方がその理由の人待ちを求めている（`blocked` → 答え待ちなど）なら、「人が止めた」でなく、その理由の人待ちとして記録する（ラベルは書き終えたもの）。人が 1 回外せば解ける。係が人待ちに入るときに理由のラベルがもう付いていれば、書き終えたものとする。
- **答え待ちは、人の答えのコメントで解く**（Issue #615）: 人はラベルを触らない前提にする。答えと見なすコメント（`src/github/core/answer.ts`。作成者・担当者・`OWNER`/`MEMBER`/`COLLABORATOR` が新しく書いた、係の印の無い Issue へのコメント）を、受け口が出来事 `answered`（番号と時刻だけ。文は持たない）にする。指揮は、答え待ちの問い（回の `claims.comment_id`。無ければ `done_at`）より後のものだけを人待ちの行に書き（`answered_at`）、ラベルを外したのと同じに解く。答えで足りるかは次の回が決める。答え待ちでないときの答えは覚えない。コメントの一覧は毎時の突き合わせで読まないので、取りこぼしたときはラベルを外す非常口で解く。同じ仕事の回が続けて `blocked` で終えた数が `MAX_BLOCKED`（3）に達したら、答え待ちでなく助けの人待ち `answer-loop`（`state:needs-help`。コメントでは解かない）にする。
- **解いた人待ちのラベルの外し終え**: 解いた人待ちの理由のラベルが今の姿に無ければ、外し終えたとして台帳に書く（`label-cleared`）。係の外す写しが捨てられても、後で人が付けたラベルを係の消し残しと読まない。
- **PR を開いた実装の回が、まだ終わりを知らせていない**: 係がその PR を初めて見てから `HANDOVER_GRACE_MS`（5 分）は、PR をその回に任せてレビュー待ち（直しも Ready もしない）。過ぎたら係が引き取り、回を `pr-created` で終えて PR を結び、PR の事実で決める（Issue #541）。任せている間は、衝突のように回に届かない事実を読んでも動かないので、猶予は push や生存の知らせでは延ばさない。`expired` で終えないのは、終わり方の決まり（6.）が実装を出し直すため。引き取った回は `/owner` で `stale` になり、遅れて届いた `/done` も `stale` で受けない。着手の前からある PR（出し直した実装の回）は、取った・最後の生存から 20 分任せ、過ぎたら回を終えずに PR の事実で決める。人が止めたら、この回も「止めた」で終えて降ろす。
- 係が人待ちに入るときに、理由のラベルが前の人待ちの消し残し（外す途中）なら、書き終えたものに数えない（書き直す）。
- 理由のラベルを書く写しが、人待ちを解いた後に流れたら、付いたラベルは係の消し残しとして外す（`src/director/plan.ts` の `labelWritten`）。

### 土台と衝突した係の PR（Issue #237）

- 今の姿の PR に、土台と衝突しているか（`conflict`）を持ちます。GitHub の PR 1 つの答え（`GET /pulls/{n}`）の `mergeable` が `false`、または `mergeable_state` が `dirty` なら衝突（`src/github/core/observe.ts` の `readConflict`）。GitHub が計算中（`mergeable` が `null`・`mergeable_state` が `unknown`）の間と、答えの頭の commit が一覧で読んだ頭と違うときは、衝突していないものとして扱い、次の見直しで読み直します（計算中のまま起動しない）。計算中のときは、少し後に読み直す合図を積みます（下の Issue #270）。
- 衝突を読むのは、チェックが通ったときと、頭の commit に CI のチェックが 1 つも無いとき（衝突した PR では GitHub Actions が CI を起動しない。本物で、`check` が無く `pullfrog-approval` だけが通ったまま止まった）です。CI が流れている途中・失敗が分かっているときは読みません。
- 係の PR（今の PR）が衝突していたら、チェックが通っていても（CI のチェックが無くても）Approve 待ち・レビュー待ちにせず、直しの待ち（`fix-wait`）にして、直しの回を起動します。直しの指示（`docs/jobs/fix.md`）は、土台を merge で取り込んで衝突を解きます（rebase と force はしない）。衝突が解けて新しい頭の commit でチェックが通ると、Approve 待ちに戻ります。
- 直しの回数・上限（`MAX_FIXES`。超えたら人待ち `fix-limit`）・同じ頭の commit に直しを 2 度頼まない・直しが失敗したときの人待ちは、チェックが落ちたときの直しと同じです（`plan.ts` の `failed` に衝突を足しただけ。場面ごとの枝は足していない）。直しが送らずに終え、同じ頭のまま衝突していれば、レビュー待ちのまま外の番の期限で人待ち（期限切れ）になります。
- 人が進めている PR（係の回が無い・`next:human`）では、今までどおり起動せず、人待ちにもしません。
- 衝突した PR では、係は土台を取り込みません（直しの回が解く）。列から外れた PR の取り込みは、下の Issue #460 の節。
- テストは `test/core/plan-237.test.ts` と `test/worker/plan-engine-pulls.test.ts`（「土台と衝突した係の PR」）にあります。

### 閉じて開き直した係の PR（Issue #225）

人が係の PR を閉じて開き直すと、Mergify は「手で閉じた」として列から外し、新しい commit が積まれるまで列に入れ直しません。チェックが通っていても止まったまま、係は Approve 待ちと見て、だれも気づきません。そこで、次のように見分けて人待ちにします。

- **見分け方**: 今の姿の PR に、最後に開き直した時刻（`reopenedAt`）を持ちます。PR の出来事（`GET /issues/{PR の番号}/events`）のうち、`event` が `reopened` の行のいちばん新しい `created_at` です（`src/github/core/observe.ts` の `readReopenedAt`。形の合わない行は読み飛ばす）。チェックが通った（`plan.ts` の `passed`）PR で、`reopenedAt` があり、係がその頭の commit を最初に見た時刻（台帳の `plan_heads`）が `reopenedAt` 以前なら、「開き直した後に頭が替わっていない」として、Approve 待ちにせず人待ち `reopened`（`state:needs-help`）にします。開き直した後に頭が替わった・開き直していないなら、これまでどおり Approve 待ちです。
- **時計**: 頭を見た時刻は係の時計、`reopenedAt` は GitHub の時刻なので、ここだけは 2 つの時計を比べます（ほかの決め方は比べません）。ずれは秒の単位で、開き直しの直前・直後に頭を替えたときだけ見分けを誤りえます。閉じている間は頭を見ないので、閉じる前に見た頭のまま開き直せば、必ず「開き直した時刻より前に見た」になります。
- **読む回数**: 出来事は、開いた PR のチェックが通った（CI と Pullfrog の合否が success・変更を求めるレビューが無い・土台と衝突していない）ときだけ読みます（`needsReopenRead`）。ほかのときは読みません。100 件を超えて `Link` に `rel="last"` があれば、いちばん後ろのページも読み、新しいほうの `reopened` を使います（同じ API の URL のときだけ）。
- **解け方**: 頭の commit が替わる・PR が開いていない・直しが要る（`failed`。チェックが落ちた・変更を求めるレビュー・土台との衝突）・チェックが止まった（`cancelled`・`action_required`）、のどれかで係が解きます（`UNLOCKS.reopened`）。チェックが `pending` に戻っただけでは解きません。開き直すと CI が同じ頭で走り直すので、`pending` で解くと、通った後に同じ頭では出し直されず、黙って Approve 待ちで止まるためです。人が `state:needs-help` を外しても解け、同じ頭の commit では出し直さず Approve 待ちに戻します。
- **知らせ**: Slack の DM と毎時のまとめに、理由 `reopened`「開き直した PR が Mergify の列に戻っていない」を出します（DM には、すること「PR のブランチに土台の最新を取り込むか、空でない commit を積む」も入れる）（[slack.md](../runbooks/slack.md)）。
- **人が列に戻す手順**: PR のブランチに土台の最新を取り込む（GitHub の「Update branch」など）か、空でない commit を積みます。頭が替わると係が人待ちを解き、新しい頭でチェックが通れば Approve 待ちに戻り、Mergify が列に入れ直します。人がすることは `src/flow/core/flow.json` の `waits` の `reopened` にあります。
- **しないこと**: 開き直した PR では、係は土台を取り込まず・commit も積みません（人が閉じた意図を尊ぶ）。`pull_request` の `reopened` の Webhook は、見直しの合図にするだけで、番の出来事には直しません。
- **枠（関門）**: レビュー待ち（枠を使う）の PR を閉じると人待ち `pr-closed` になり、枠が空いて待ちの Issue が始まることがあります。その後で PR を開き直すと、PR は関門を通らずにレビュー待ちに戻り、作業中が枠の数を 1 つ超えることがあります。**開き直した PR は関門に通さず、超えたままにします。** 関門は Routine を新しく起動するかを決めるもので、もう開いている PR を待たせても、人のレビューやチェックは止まらず、意味が薄いからです。超えている間は、枠が上限を下回るまで、待ちの Issue を新しく起動しません（直しの回も関門の候補なので、同じに待ちます）。
- テストは `test/core/plan-225.test.ts`・`test/core/observe.test.ts`・`test/core/slack.test.ts` と `test/worker/plan-engine-pulls.test.ts`（「閉じて開き直した係の PR」）にあります。

### Approve 待ちで止まった係の PR（Issue #270）

本物で、Approve 待ちのまま、マージされずに止まる場面が 2 つありました。どちらも頭の commit の `check` と `pullfrog-approval` は成功のままです。

**土台が進んで衝突した**: ほかの PR がマージされて土台が進むと、開いている PR が衝突します。その PR には出来事が届かないので、毎時の突き合わせまで見直しませんでした（衝突の読みは #237 にありましたが、読むきっかけが無かった）。

- 受け口は、土台が進んだ出来事を見分けます（`src/github/core/github.ts` の `baseAdvanced`）。土台（`BASE_BRANCH`）へ向けた PR のマージ（`pull_request` の `closed`・`merged`。人の PR・fork の PR でも）と、土台のブランチへの送り（`push`。ブランチを消した送りは数えない。Webhook で `push` を選んだときだけ届く）です。指揮へ渡す出来事に `baseMoved` を付けます。
- 指揮は、前の見直しでレビュー待ち・Approve 待ちだった Issue（開いた PR のある Issue）だけを、急がない見直しに積みます（`src/director/plan.ts` の `baseMoved`）。PR の無い Issue・直しの待ち・人待ち・作業中の Issue は積みません。GitHub が衝突を計算し直すのを待つため、`BASE_MOVED_DELAY_MS`（60 秒）後に見直します。衝突していれば、#237 の決まりで直しの待ちになります。
- 読む回数: 合図は Issue ごとに 1 行にまとまる（`plan_pending`）ので、同じマージの 2 つの出来事（PR のマージと土台への送り）や、待つ間に続いたマージは、Issue ごとに 1 回の見直しになります。1 回のマージで増える読みは、開いた PR のある Issue の数 × 1 回の見直し（4〜6 回。開き直した時刻を読むときは 6 回。Issue #225）です。開いた PR のある Issue は実装の枠（`WIP_LIMIT_*`）で抑えられ、急がない見直しなので読む回数の上限も守ります（`test/worker/plan-270.test.ts`）。
- 土台が進んだ直後は、GitHub が衝突を計算し直している間、PR 1 つの答えが `mergeable` = `null`・`mergeable_state` = `unknown` を返します（本物で、衝突して直しの待ちにいた PR が、この間の見直しでレビュー待ちに戻って止まった）。今の姿の PR に、計算中だった（`conflictPending`。`src/github/core/observe.ts` の `readMergeable`）を持ち、指揮は次の 2 つを行います。
  - 計算中なら、`PLAN_CONFLICT_RECHECK_MS`（既定 45 秒）後にもう一度見直す合図を積みます。続けて計算中なら、`MAX_CONFLICT_RECHECKS`（5 回）でやめ、毎時の突き合わせに任せます（`src/director/core/plan-ledger.ts` の `conflictRecheck`。数えは指揮の表 `plan_issues` の `conflict_rechecks`。計算中でない答えを読んだら 0 に戻す）。
  - 計算中の間は、前の見直しで同じ頭の commit に読んだ衝突を捨てません（`carryConflict`。衝突を読んだ頭は `plan_issues` の `conflict_sha`）。直しの待ちにいた PR を、計算中だけを理由にレビュー待ち・Approve 待ちへ戻しません。
- 受け箱（`director_inbox`）には `baseMoved` を残しません。指揮に届かず受け箱から渡し直すのは毎時の Cron で、同じ毎時の突き合わせが、レビュー待ち・Approve 待ちの Issue を見直すからです。

**マージの列のテストで落ちた**: PR だけの CI は通るのに、土台の最新に重ねると CI が落ちます。Mergify は列から外し、列のチェック（`Mergify Merge Queue`。`conclusion` は `neutral`）の題（`output.title`）に「Dequeued — checks failed」と出します。

- 今の姿の PR に、列のテストで落ちて外れたか（`queueFailed`）を持ちます。今あるチェックの答え（頭の commit の `check-runs`）から、列のチェックのうちいちばん新しく始まったものの題を読みます（`src/github/core/observe.ts` の `readChecks`。読む回数は増えない）。題が `MERGE_QUEUE_FAILED_TITLES` のどれかで始まれば落ちたと読みます。待っているだけ（「Waiting for queue conditions to match」）・人が外した（「Dequeued — pull request dequeued」）・条件が外れた（「Dequeued — queue conditions no longer match」）・列のチェックが無い（Mergify を使わないリポジトリ）ときは何もしません。名前と題は設定で変えられます（[naming.md](naming.md)）。
- 係の PR が列で落ちていたら、Approve 待ちにせず直しの待ち（`fix-wait`）にして、直しの回を起動します。直しの指示（`docs/jobs/fix.md`）は、土台を merge で取り込み、重ねたときのテストを通して送ります（rebase と force はしない）。直しの回数・上限・同じ頭に 2 度頼まない・その後の人待ちは、チェックが落ちたときの直しと同じです（`plan.ts` の `failed` に足しただけ）。落ちたと分かっているときは、衝突は読みません（`needsConflictRead`）。
- 列のチェックの出来事（`check_run` の `completed`）は、題が落ちたと読む題のときだけ見直しの合図にします（列が動くたびに題が変わるので。`readsCheck`）。チェックの事実（`CheckFact`）には、列のチェックの題だけを `title` として残します。
- 閉じて開き直した PR が列に戻らない件は、上の「閉じて開き直した係の PR（Issue #225）」で扱います。
- テストは `test/core/plan-270.test.ts` と `test/worker/plan-270.test.ts` にあります。

### 列から外れたが頭は合格の係の PR（Issue #460）

列の試し（先の PR と合わせた draft PR）が落ちるか時間切れになると、Mergify は PR を列から外し、頭の commit が替わるまで入れ直しません。頭の commit は `check`・`pullfrog-approval` とも合格のままなので、直しの回は直すものが無く push せず、だれかが手を出すまで止まります（PR #382 は 50 分、PR #464 は時間切れで外れて止まった）。

- **外れたことの見分け**: 頭の commit の列のチェック（`Mergify Merge Queue`）のうち、いちばん新しく始まったものの題で読みます（`queueLeft`。落ちた題 `queueFailed` に、時間切れの題 `MERGE_QUEUE_LEFT_TITLES` を足したもの）。本物の PR #382・#422（`Dequeued — checks failed`）と PR #464（`Dequeued — checks timeout`）で確かめました。ラベル `dequeued` とコメントの payload も同じことを示しますが、ラベルは頭の commit に結ばれず、人が外しても Mergify が付け直すだけで列に戻らず（PR #464 で 23:59 に外し、00:00 に付け直された）、コメントは読む回数が増えるので使いません。人が外した・条件が外れたは、人の意図か直しの流れなので含めません。
- **遅れの見分け**: `GET /compare/{土台}...{頭}` の `behind_by` で読みます。このリポジトリには土台に追いつくことを求める保護の規則が無く、`GET /pulls/{n}` の `mergeable_state` は遅れていても `clean` を返すため（PR #464 は `clean` で `behind_by` 1）。読むのは、外れた・通った・衝突していない・draft でない PR のときだけ（1 回）です。
- **すること**（`src/director/core/requeue.ts`。`plan` の導いた状態が Approve 待ち・直しの待ち・レビュー待ちで、係の回が動いていないときだけ）: 遅れていれば、係が `PUT /pulls/{n}/update-branch`（`expected_head_sha` 付き。merge commit）を頼み、直しの回は起動しません。1 つの PR に 1 回までです（印は指揮の表 `plan_issues.update_key`。消さない）。頼んだ後は、頭が替わるのを `REQUEUE_HOLD_MS`（10 分）までレビュー待ちで待ちます。
- **戻せないとき**: 取り込んでも頭が替わらない・取り込んだ後にまた外れた・遅れていない（取り込むものが無い）ときは、人待ち `reopened`（列に戻っていない。人がすることは同じ）にします。列のテストで落ちた（`queueFailed`）ときは、新しい理由を足さず、今の直しの流れ（直しの回・上限・人待ち）に任せます。Mergify の Requeue は係から呼びません。
- 受け手（`src/dispatch/update-branch.ts`）は、PR がまだ Issue のブランチで開いていて、draft でなく、頭が頼みの sha のときだけ呼びます。422（頭が替わった・追いついている・衝突）は古い頼みとして捨て、5xx・上限は今の再試行に乗せます。影のときは呼びません。結果はログと見直しの記録の actions に残します（D1 の `github_writes`・`director_actions` は `type`・`kind` の CHECK に無いので入れない）。
- テストは `test/core/plan-460.test.ts` と `test/worker/plan-460.test.ts` にあります。

### 触るファイルが重なる仕事（Issue #763）

並んだ PR が同じファイルを触ると、後の PR が衝突して列から外れ、直しの回が要ります。そこで、触るファイルが重なる仕事が動いている間は、実装の起動だけを待たせます（リファインメント・直し・起こし直しは待たせない）。判定は `src/director/core/overlap.ts`、本文と PR の答えを読むのは `src/github/core/touches.ts` です。

- **触るファイル**: 待ちの側は、本文の「触るファイルの見積もり」（`docs/jobs/refine.md`）。動いている側（開いた PR がある・実装の回が動いている）は、開いた PR の頭の変更ファイル、無ければ見積もり。人が進めている PR も、動いている側に数えます（係の PR とも衝突するため）。
- **止めない方に倒す**: 見積もりの無い・読めない待ちは止めず、触るファイルの分からない相手は重なりに数えません。見積もりの無い Issue の触るファイルは推し量りません（外れたときに待ちが理由なく止まるより、衝突を直しの回で直すほうが軽い）。
- **読む回数**: PR の変更ファイルは、重なりを確かめる実装の待ちがあるときだけ、その PR の Issue の見直しで、頭の commit が前に読んだもの（`plan_issues.touch_sha`）と違えば 1 回（100 件まで）読みます。待ちの見直しは読まず、台帳の覚えで数えます。待ちが無い間に頭が替わった PR は見積もりで数え、次の見直しで読みます。
- **見直させる**: 動いている側が動かなくなったか、触るファイルが替わったら、重なりで止めている待ちに合図を送ります。動いている側の Issue は毎時の突き合わせでも見直すので、合図が落ちても止めたままにはなりません。
- **枠**: 重なりで止めた待ちは、起動の口の残りで待たせた待ちと同じく、ほかの待ちの関門の数えから外します（止めた待ちが枠をふさいで、重ならない待ちまで止めない）。
- **見える所**: `GET /state` の `overlapWith`（止めている Issue）と、Slack の毎時のまとめの待ちの行。重なりで人待ちにはせず、ラベルもコメントも書きません（重なりは待てば解けるため）。
- `PLAN_OVERLAP_GATE` が `false` の Worker では、待たせません。

### 係の回の後のラベル（Issue #147）

- 理由のラベルを書かない人待ち（人が止めた・足りないもの）と人が進めているは、台帳にこの仕事のまとまりの回があれば、係が作業中に書いた `state:working` を外す。台帳に回が無ければ、人が付けたものとして触らない。
- 係の回が作った PR がマージされ、Issue が開いたままなら、まず人待ち `pr-merged`（`state:needs-help`）に入れて人に知らせる（Issue #310。起動しない・`next:implement` と `state:working` を外す・Issue は閉じない・台帳のまとまりは閉じない。係は自分では解かない）。人が Issue を閉じたら終わり。人が `state:needs-help` を外したら解き、同じ回・頭の commit では出し直さず、仕事のまとまりを終える。人がすることは `src/flow/core/flow.json` の `waits` の `pr-merged`、テストは `test/core/plan-310.test.ts`。`next:implement` を外し終えたとき（ラベルの写しを書き終えたとき。`src/director/core/plan-ledger.ts` の `readyCleared`。Issue #155）か、外れたのを見た見直しで台帳のまとまりを閉じ、人が着手の合図を付け直したら新しいまとまりとして始める（外し終えた後に付け直した `next:implement` は、もう一度外さない）。
- Issue が閉じたら（終わり）、`next:refine`・`next:implement`・`next:human` を外す（閉じた Issue に進め方のラベルを残さない。開き直したら、人が合図を付け直す。Issue #155）。
- 形と表は上の「状態の名前とラベル・ステータス」、テストは `test/core/plan-147.test.ts` と `test/worker/plan-engine-pulls.test.ts` にあります。

### 前提の Issue（Issue #762）

- 前提は GitHub の Issue の依存（blocked by）だけで読みます。Issue の答えの `issue_dependencies_summary.blocked_by` が開いている前提の数（閉じたものも含む数は `total_blocked_by`）で、今も読んでいる Issue の答えに載るので、読む回数は増えません。依存を変えた直後の数秒は前の数を返します（2026-12-21 に #762 で確かめた）。本文の「前提: #N」は書き方がそろっておらず（範囲・散文）、係は本文を読まないので使いません。サブ Issue は Epic の子を表すのに使っているので、前提に数えません。
- 止めるのは新しい着手（リファインメント・実装）だけで、直し・起こし直し・期限切れの出し直しは止めません。止めた待ちは人待ちでないので、ラベルも Slack も足さず、`GET /state`・盤面に開いている前提の数（`blockedBy`）を出します。
- 前提を閉じた出来事は前提の側の Issue に届き、待っている Issue には届きません。待っている Issue は合図のラベルか優先度のラベルがあるので、毎時の突き合わせが見直しに積みます（着手が最大 1 時間遅れる代わりに、読みを足さない）。

### 毎時の突き合わせ

開いている Issue の一覧だけを読み、次の Issue を急がない見直しに積みます（`src/reconcile/sweep.ts` の `sweepIssues`・`readSweep` と、指揮の `planSweep`。読み方は、書けない状態から戻ったときの追いつき（下の「書けない状態から戻ったときの追いつき」）と同じ）。

- 台帳に終わっていない回・解いていない人待ちがある Issue
- 前の見直しで、終わり・人が進めている以外だった Issue（レビュー待ち・Approve 待ちなど。マージ・閉じたの Webhook が落ちても拾う）
- 開いていて、合図のラベル（`next:refine`、または `next:implement`）か、係が書くラベル（`state:working`・`state:needs-*`）がある Issue

- 網（Issue #202）: 直近 1 時間に、自分のリポジトリ（`github_events.repository`）で Issue の出来事（受け口で捨てた `ignored` の出来事を除く）を受けたのに、その Issue の最後の出来事より後の見直しの記録（`plan_shadow` の `engine = plan`・同じリポジトリ）が無い Issue。ラベルで拾われない Issue（係のラベルの無い、人が進めている Issue など）でも拾い、指揮に届かなかった合図や、見直しの前に落ちた合図を見直します。D1 から読むのは `src/reconcile/sweep.ts` の `readNetIssues`、ラベルで拾った Issue と合わせて上限（`NET_LIMIT`。50 件）で切るのは `src/reconcile/core/reconcile.ts` の `withNet` です。網から足すのは古い出来事の順に上限まで。超えた分は、その回の記録（`reconcile_runs.detail`）に件数を書き、次の回に任せます。

開いている Issue の一覧を読めなかったときも、台帳の Issue と網の Issue は見直します。毎時のまとめ（Slack）は今までどおり出します（人待ちの Issue と Approve 待ちの Issue は、plan の台帳から）。

### 読む回数の上限

1 時間に GitHub を読む回数に上限 `PLAN_READS_PER_HOUR`（既定 1,200）を置きます。超えたら、急がない見直し（毎時の突き合わせ）を次の時間帯に回します。急ぐ見直し（人の操作・PR の出来事・`/claim`・`/done`・期限）は先に流し、上限の 2 倍（既定で 2,400）で同じく回します。読み取りのトークンは毎時の突き合わせ・書き手の権限の問い合わせと分け合うので（1 時間 5,000 回）、合わせて超えない値にします。

### 盤面（`GET /board`。Issue #172）

係が今、どの Issue をどの状態と見ているかを、1 枚の HTML の表で返します（`src/telemetry/board.ts`。並べ替え・数え・組み立ては `src/telemetry/core/board.ts`）。読むだけで、盤面から何かを変える操作はありません。

- 鍵: `GET /state` と同じ読むだけの鍵（`STATE_READ_KEY`）を、`Authorization: Bearer <鍵>` のヘッダーだけで受けます。クエリ（`?key=`）では受けません（鍵を URL・履歴・ログに残さない）。鍵が無い・合わなければ 401 です。
- 表の上: 枠の使われ方（人ごとに 実装の本数 / `WIP_LIMIT_PER_OWNER`・リファインメントの本数 / `WIP_LIMIT_REFINE_PER_OWNER`。`WIP_LIMIT_TOTAL` があれば全体の 本数 / 上限）と、この 1 時間の GitHub の読みの回数 / `PLAN_READS_PER_HOUR`（台帳の `plan_reads`）。本数は、作業中と、Approve 待ちでない外の番を数えます（関門の数えと同じ）。
- 列: Issue の番号・状態（`phase` の名前と、人待ちの理由 `wait`）・仕事（`job`）・回の番号（動いている回）・持ち主（待ちは今の持ち主・ほかは回の持ち主。無ければ空）・次に見直す時刻（`nextAt`）・最後に見直した時刻（`reviewedAt`）。時刻は UTC です。
- 並び: 作業中 → 待ち（次に見直す時刻の順）→ 外の番 → 人待ち → 終わり（最後に見直した時刻の新しい順に、直近の 20 件だけ）。
- 作り: 文字列はすべてエスケープし、外のスクリプト・フォント・画像は読み込みません（埋め込みの CSS だけ）。`<meta http-equiv="refresh" content="30">` で 30 秒ごとに読み直します。答えには `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`・`Cache-Control: no-store`・`Referrer-Policy: no-referrer` を付けます。鍵・合言葉・起動の口の値は HTML に入れません。

ブラウザでの見方の例（ヘッダーを付けるブラウザ拡張を使うか、保存して開く）:

```bash
curl -H "Authorization: Bearer $STATE_READ_KEY" https://<worker>/board > board.html
```

保存したファイルは自動では読み直されないので（`refresh` は保存したファイルを開き直すだけ）、新しい姿は、もう一度保存して見ます。

## 読む回数

### 1 回の見直し（Issue 1 つ）

| 読むもの                                                                                      | REST                                                                | 回数                                            |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------- |
| Issue（開閉・ラベル・担当者・閉じた時刻・ステータス・フィールド）                             | `GET /repos/{o}/{r}/issues/{n}`                                     | 1                                               |
| Issue のブランチの PR（`head=` で絞る）                                                       | `GET /repos/{o}/{r}/pulls?state=all&head={o}:{branch}&per_page=100` | ブランチの名前ごとに 1（既定の形なら 1）        |
| 頭の commit のチェック（CI と Pullfrog の合否・マージの列のチェックの題。Issue #270）         | `GET /repos/{o}/{r}/commits/{sha}/check-runs?per_page=100`          | 1（開いた PR があるとき）                       |
| 頭の commit への変更を求めるレビュー                                                          | `GET /repos/{o}/{r}/pulls/{n}/reviews?per_page=100`                 | 1（開いた PR があるとき）                       |
| 土台との衝突（`mergeable`・`mergeable_state`。Issue #237）                                    | `GET /repos/{o}/{r}/pulls/{n}`                                      | 1（下の注のとき）                               |
| PR を開き直した時刻（PR の出来事の `reopened`。Issue #225）                                   | `GET /repos/{o}/{r}/issues/{PR の番号}/events?per_page=100`         | 1（チェックが通ったとき。2 ページ以上なら 2）   |
| 書き手の権限（頭の commit にレビューした、author_association で分からない人だけ。Issue #216） | `GET /repos/{o}/{r}/collaborators/{login}/permission`               | 人ごとに 1（指揮が 1 時間覚えるので、ふつう 0） |

- **REST: 開いた PR が無ければ 2 回、あれば 4 回。開いた PR の頭の commit で CI のチェックが 1 つも無いとき（変更を求めるレビューが無い）は 5 回。CI と Pullfrog の合否が通ったときは、衝突を読む 1 回と、衝突していなければ PR の出来事を読む 1 回（Issue #225）を足して 6 回（出来事が 100 件を超えれば 7 回）。**
- 書き手の権限は、レビューを読んだ後、頭の commit への「変更を求める」・Approve のうち、author_association が `REVIEW_WRITERS` でなく Pullfrog でもない人だけを聞きます（`src/github/core/observe.ts` の `reviewersToAsk`）。指揮の覚え（`reviewer_permissions`。受け口と共有）があれば聞かず、聞けた答えを覚えます。権限がある人のレビューは数え、無い・聞けない人は数えません。GitHub に聞いた回数だけ、見直しの読む回数に足します（Issue #216）。
- 土台との衝突は、PR の一覧の答え（`pull-request-simple`）に入っていないので、一覧と同じ答えからは取れません（Issue #237 を書いたときの見込みと違う）。そのため、衝突が決め手になりうるときだけ、PR 1 つの答えを 1 回足して読みます（`src/github/core/observe.ts` の `needsConflictRead`）。読むのは、(1) CI と Pullfrog の合否が通ったとき（読まなければ Approve 待ち）と、(2) 頭の commit に CI のチェックが 1 つも無いとき（土台と衝突した PR では GitHub Actions が CI を起動しないので、読まなければレビュー待ちのまま止まり、実装の枠をふさぐ）です。CI が流れている途中・落ちた・取り消し・承認待ち・Pullfrog が落ちた・変更を求めるレビューがあるときは読みません（4 回のまま。`test/worker/plan-engine-pulls.test.ts` の「読む回数」）。Approve 待ちの Issue と CI の無いレビュー待ちの Issue は出来事が少なく、毎時の突き合わせで 1 時間に 1 回ほど見直すので、増えるのはその Issue 1 本につき 1 時間に 1 回ほど（と、PR を開いてから CI が始まるまでの見直し）です。
- ステータスとフィールドは、Issue を読む 1 回の答え（`status`・`issue_field_values`）に入っていて、回数は増えません。開いている Issue の一覧（`GET /issues?state=open`）の行にも `status` が入っていることを確かめました。
- PR は `head={owner}:{branch}` で絞って読みます（更新の新しい順の一覧は、100 件の外に出た PR を「無い」と読むため）。ブランチの名前は、設定の形（`docs/design/naming.md`）に Issue の番号を入れたもの。`{login}` を含む形は、回の持ち主と担当者ごとに作ります。係が知っている作り直しのブランチ（`-r<n>`）も読むので、その分だけ増えます。
- **GraphQL なら 1 回にできる見込み**: `repository { issue(number:) { state closedAt labels assignees } pullRequests(headRefName:, last:) { isDraft headRefOid mergedAt closedAt reviews { … } commits(last:1) { … checkSuites { … checkRuns { … } } } } }` を 1 つの問い合わせにまとめられます。ただし、Issue のステータスとフィールドを GraphQL で読めるかは確かめていません（この環境では GraphQL を呼べないため）。

### 開いている Issue 50 本を、全部見直したときの 1 時間の回数

いちばん重い場合（50 本すべてに開いた PR がある）で数えます。

| 読み方                                                               | 1 回の見回り  | 5 分おき（12 回/時） | 10 分おき（6 回/時） |
| -------------------------------------------------------------------- | ------------- | -------------------- | -------------------- |
| REST、Issue ごとに 4 回                                              | 200           | 2,400                | 1,200                |
| REST、Issue と PR の一覧を 1 回ずつ読み、PR ごとにチェックとレビュー | 2 + 100 = 102 | 1,224                | 612                  |
| 同じ。開いた PR が半分（25 本）                                      | 2 + 50 = 52   | 624                  | 312                  |
| GraphQL、Issue ごとに 1 回                                           | 50            | 600                  | 300                  |

- REST の上限は、トークン 1 つで 1 時間 5,000 回です（GitHub App のインストールは、規模で 12,500 回まで）。GraphQL は 1 時間 5,000 点です（1 回の問い合わせが 1 点以上）。
- 5 分おきに Issue ごとに REST で読むと、上限の半分近くを見回りだけで使います。一覧をまとめて読めば 4 分の 1 です。
- これに、出来事ごとの見直し（Webhook 1 つで、その Issue を 1 回読む。REST で 2〜4 回）が足されます。
- **見直しは、毎時の突き合わせ・書き手の権限の問い合わせと同じ読み取りのトークン（`GITHUB_READ_TOKEN`）の上限を分け合います。** そのため、1 時間に読む回数に上限（`PLAN_READS_PER_HOUR`）を置きます（下の「読む回数の上限」）。
- 毎時の突き合わせ（`src/reconcile/reconcile.ts`）が読むのは、開いている Issue の一覧（1 時間に〜5 回）だけです。
- 304（ETag の条件付きの読み）は、REST の上限に数えられないと GitHub は書いています。見回りの多くは変わっていない Issue なので、減らせる見込みがあります（確かめていない）。

## 台帳（指揮の SQLite）

`plan` が読む台帳（`src/director/core/plan.ts` の `Ledger`）を、そのまま表にしています（`src/director/plan.ts` の `init`）。

| 表             | 持つもの                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan_runs`    | 回の行（仕事・持ち主・頼んだときの PR と頭の commit・頼んだ／起動した／取った／最後の生存の時刻・終わり方（`stopped` を含む）と時刻・作った PR の番号）       |
| `plan_waits`   | 人待ちの行（理由・入った時刻・ラベルを書き終えた時刻・解いた時刻・ラベルを外し終えた時刻・入ったときの回と頭の commit・知らせた時刻。解いた行も残す）         |
| `plan_heads`   | 頭の commit の行（PR・commit・最初に見た時刻）                                                                                                                |
| `plan_issues`  | 仕事のまとまりの終わり（`closed_at`）。ほかに、見直しの答えの控え（状態の名前・関門で数える番・待ちの順・送ったばかりの書き込み）。控えは決めるのには使わない |
| `plan_pending` | 見直しの待ち（Issue ごとに 1 行）                                                                                                                             |
| `plan_reads`   | 時間帯ごとに読んだ回数                                                                                                                                        |

取った記録の合言葉・セッションの ID（`claims`）・起動の依頼（`fires`）・PR の版（`pulls`・`pull_revisions`）・回の持ち主（`issue_owners`）・人待ちの入り（`human_entries`）・起動の口を呼んだ時刻（`fire_calls`。口ごとの回数を数えて、残りが少なければリファインメントと実装を待たせる。Issue #238。[routines.md](routines.md) の「起動の回数を数えて絞る」）も、指揮の表に持ちます。

前の決まり（Issue #154 で消した）だけが使っていた表（`issues`・`issue_clock`・`echo_expected`・`issue_labels`・`approval_entries`・`director_meta`）は、作らず、読み書きもしません。配り直す前からある指揮では表が残りますが、読みません（表を落とすのは別の Issue）。

## 記録（D1）

前の決まりのときと同じ表に残します（分析の問い合わせを続けて使えます）。

| 表                                                         | 書くもの                                                                                                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `director_actions`                                         | 起動・ラベル・Ready（reason は `plan:<状態の名前>`）。ステータスは書かない（`type` の CHECK に無い。見直しの記録の actions にある）                            |
| `runs`                                                     | 回の行（頼んだ・起動した・取った・終わり）。止めた回の `end_kind` は `superseded`（CHECK に `stopped` が無い。前の決まりの「人の操作で先へ進んだ回」と同じ値） |
| `turn_transitions`                                         | 関門で数える番（`gateState`）が変わったとき。reason は `plan:<状態の名前>`                                                                                     |
| `routine_fire_attempts`・`routine_claims`・`routine_dones` | 受けたことごとに 1 行                                                                                                                                          |
| `approval_waits`                                           | Approve 待ちに入った・出た                                                                                                                                     |
| `github_writes`                                            | ラベル・Ready の書き込み（受け手が書く）                                                                                                                       |
| `status_writes`                                            | ステータスの書き込み（新しい表。`github_writes` の `kind` は CHECK で増やせないため）                                                                          |
| `plan_shadow`                                              | 見直しごとに 1 行（`engine` = `plan`。合図・読んだ回数・状態の名前・待ちの仕事・すること・回の番号。`turn`・`work`・`passed`・`rule_phase`・`agree` は NULL）  |

工程の時間を、この記録から出す問い合わせは `queries/plan-durations-by-issue.sql`・`queries/plan-durations-by-phase.sql` です。

`plan_shadow` の時間の列（Issue #196。`migrations/0028_plan_review_durations.sql`）:

- `read_ms`: GitHub を読み始めてから読み終えるまで（ミリ秒）。読めなかった見直しも測ります。
- `total_ms`: GitHub を読み始めてから、見直しの記録を作るまで（ミリ秒）。D1 への書き込み（送り待ちから後で書く）は入りません。Workers では同期の計算の間は時計が進まないので、決める時間はほぼ 0 に見え、`total_ms` は主に読む時間と待ち（トランザクションに入るまでなど）になります。
- 0028 を当てる前の行は、どちらも NULL です。時間帯ごとの件数・中央値・最大は `queries/review-durations.sql` で出します。

入れない列: `turn_transitions` の `delivery_id`（見直しは複数の合図をまとめるため NULL）。

書かなくなったもの（前の決まりだけが書いていた。表と列は残す）:

- `reconcile_fixes`（毎時の突き合わせの直し）。`reconcile_runs` の `prs` は NULL、`fixes`・`records` は 0。
- `director_stale_events`（古い出来事）・`github_events.ignored` の `echo`（係の書き込みのこだま）。
- `approval_waits` の 24 時間の DM（毎時のまとめには、Approve 待ちの Issue が出る）。

### 回の記録を作り直す（Issue #217）

回の表 `runs` が欠けたときは、`queries/rebuild-runs.sql` で D1 の記録から作り直せます（使い方は問い合わせの冒頭）。`plan` の回の終わり（`run-end`）は、指揮が `runs` に直に書くだけで、D1 の記録の表には残りません。そこで、問い合わせは次の記録から終わりを作り直します。

| 終わり（`end_kind`）              | 元にする記録                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `done`                            | `routine_dones` の受けた行（前の決まりと同じ）                                                                                                   |
| `expired`                         | `plan_shadow`（`engine` = `plan`）の `actions` の `end-run`（`end` = `expired`）。`ended_at` はその `at`                                         |
| `superseded`（人が止めた）        | 同じく `end-run`（`end` = `stopped`）                                                                                                            |
| `fire-failed`（起動を待ちすぎ）   | 同じく `end-run`（`end` = `fire-failed`）                                                                                                        |
| `fire-failed`（起動をあきらめた） | `plan_shadow` で `wait` = `fire-failed` になった回（`run`）のうち、`routine_fire_attempts` に起動した試み（`fired`）が無く、`end-run` も無いもの |

`turn_transitions` の `reason` が `plan:` で始まる移りからは、終わりを作りません（前の決まりの `reason` の読み方では、`plan` の期限切れ・起動の失敗が `superseded` に化けるため）。

作り直せない・指揮と違う値になるもの:

- 起動をあきらめた回の `ended_at`: 指揮はあきらめた時刻を書きますが、D1 にその時刻は残りません。問い合わせは、その回の最後の試みの `/fire` を呼んだ時刻（試みが無ければ、`wait` = `fire-failed` になった最初の見直しの時刻）にします。`/fire` の応答を待った分や、試みずにあきらめたとき（待つ長さの上限・口を使い切った）の分だけ、指揮の値より前（試みが無いときは後）になります。テスト（`test/worker/runs.test.ts`）は時計を止めて動かすので、この列も一致します。
- 起動をあきらめた回で、あきらめた後の見直しが記録される前に D1 の書き込みが落ちた・人待ちの理由が出なかった（関門をもう通っていた）回は、終わりが作り直せません（NULL のまま）。
- 前の決まりの前提 4・6（問い合わせの冒頭）: 起動の依頼が終わりの形になった後に届いた失敗の結果を、指揮は数えないが問い合わせは数える（`fire_failures`）。起動をあきらめたが番がもう先へ進んでいた回は、指揮も書かない。

## D1 に書けないとき（Issue #249）

D1 は分析のための記録です。係を動かす道（出来事 → 見直し → 起動）は、D1 に書けなくても止めません。1 日の書き込みの上限（無料の枠）に当たったときは、読むのは通り、書くのだけが「D1_ERROR: Your account has exceeded D1's free tier daily row write limit」で落ちます。

| 所                          | D1 に書けないときの動き                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /github`              | 出来事の記録（`github_events`・`tasks`・`permission_check`）は、指揮の送り待ちに積みます（`defer`）。出来事は指揮へ直に渡し、200 を返します（本文に `deferred: true`）。                                                                   |
| `POST /signal`              | 知らせの記録（`session_signals`）は、指揮の送り待ちに積みます。生存の知らせは指揮へ直に渡します。                                                                                                                                          |
| `POST /otlp/v1/*`           | 記録は落とします（後で書き直さない）。落とした数をログ（「D1 に書けないので、OTLP の…を落としました」）と、答えの `partialSuccess`（`rejectedLogRecords`・`rejectedDataPoints`・`rejectedSpans`）に出します。logs の生存は指揮へ渡します。 |
| `/claim`・`/done`・`/owner` | もとから指揮だけで決めます（記録は指揮の送り待ちに積む）。D1 に書けなくても通ります。                                                                                                                                                      |
| 毎時の Cron                 | 受け箱の渡し直しは、受け箱を読んで指揮へ渡します（渡せた印・失敗の回数は書けないので、次の回に、また渡す。指揮は重複として捨てる）。渡し直しが落ちても、突き合わせは続けます。突き合わせの記録（`reconcile_runs`）は落とします。           |
| 指揮のアラーム              | 見直しと、記録の書き込みは、別々に例外を受けます。D1 に書けなくても見直し・起動・期限は止めず、次のアラームは、いちばん近い見直しの時刻と `RETRY_MS`（1 分）後の早い方に掛けます（見直しが落ちたときだけ `RETRY_MS` 後）。                 |

- **重複を捨てる役目**は、指揮（Durable Object の SQLite の `deliveries`。配送の ID）が持ちます。受け口は、D1 の受け箱を通さずに、出来事を指揮へ直に渡します。
- **渡し直す役目**: 指揮に届かないときだけ、D1 の受け箱（`director_inbox`）に入れ、毎時の Cron が渡し直します（D1 に書ける間だけの控え。指揮にも D1 にも残せなければ 500）。移る前に受け箱に入った行も、同じく毎時の Cron が渡します（指揮が重複を捨てる）。
- **後から書く記録**: 指揮の送り待ち（`outbox`）に、D1 の文（SQL と値。同じ記録を 2 回書いても 1 行になる形。`session_signals` は、同じセッション・時刻・受けた時刻・種類・フック・道具の行があれば入れない）として積み、指揮の記録と同じく古い順に書きます。D1 が戻れば、次のアラーム（`RETRY_MS` 後まで）で書き始めます。
- **D1 が戻ったとき**: 1 回の flush で書くのは 20 batch（1,000 行。`FLUSH_MAX_BATCHES`）まで。残りは 1 秒後（`DRAIN_MS`）のアラームで続けます（溜まった記録を一度に書いて、指揮を長く止めない）。
- **書き戻しのペース（Issue #284）**: 1 時間（時刻の時間帯。`Math.floor(now / 3_600_000)`）に指揮が D1 に書く行の数に上限 `D1_WRITE_ROWS_PER_HOUR`（既定 5,000。無料の枠の 1 日 10 万行の 5%）を置きます。0 時 UTC に 1 日の上限が戻った直後に、溜めた送り待ちで戻った日の上限を使い切らないためです。
  - 数え方: D1 に送る文の数（記録ごとの文の数の和）で数えます。影の記録（`dispatched` が 1 でない）も数えます。索引の分は数えません（文の数で近似する）。数えは指揮の SQLite の表 `d1_writes`（`hour`・`rows`・`records`）に、書けた後で足します（D1 に書く行は増やさない。今より前の時間帯の行は flush のときに消す）。
  - 止め方: batch を書く前に判定し（`src/d1/core/d1-pace.ts`）、この時間帯の残りの枠に収まる記録だけを書きます。1 つも収まらなければ書かずに止め、次のアラームを、次の時間帯の始まりと、ほかの期限（見直し・人待ちの再通知など）の早い方に掛けます（`RETRY_MS` ごとには起きない）。この時間帯にまだ何も書いていなければ、上限より大きい 1 つの記録も書きます（止まったままにしない）。`FLUSH_MAX_BATCHES`・`DRAIN_MS` はそのままで、止める条件が 1 つ増えるだけです。ふだんの量は上限より十分少ないので、ふだんの動きは変わりません。
  - 止めている間も、まだ決めていない記録の「すること」（起動・ラベル・Ready）は今までどおり先に送ります。新しい記録は送り待ちの末尾に積まれ、先頭から書くので、溜めた記録より先には書かれません。
  - 受け口（`src/ingest/ingest.ts`）が D1 に直に書く記録は、この上限に数えず、止めません（D1 が書ける間は今までどおり直に書く）。
- **何度書いても落ちる記録**: アラームの flush で、50 行の batch が何度書いても落ちる誤り（制約に合わない・表や列が無い・文の誤り・値の型や数が合わない。`src/d1/core/retry.ts` の `isPermanentD1Error`）で落ちたら、先頭の記録だけを書いてみます。それも同じ類の誤りで落ちれば回数を数え、5 回（`D1_DEAD_AFTER`）続けて落ちたら、指揮の表 `outbox_dead` へ移して後ろへ進みます（ログ「何度書いても D1 に書けない記録を…」）。ここに無い誤り（上限・つながらない・時間切れ・知らない言い回し）は待てば通るとみなし、移しません。回数はアラームのときだけ数えるので、出来事が多くても、移すまでに `RETRY_MS` ごとの 5 回（5 分ほど）かかります。
- **送り待ちが溜まっても読む行を増やさない**: 送り待ちに索引 `outbox_dispatched`（`dispatched, seq`）を張り、出来事・アラームのたびに読むのは、送り待ちの先頭の 50 行と、まだ決めていない行だけにします。残っているかは 1 行だけ読んで確かめ（`LIMIT 1`）、数は `GET /state` で聞かれたときと、書けない間のログ（10 分ごと）でだけ数えます。無料の枠の Durable Object にも 1 日の読み・書きの行の上限があるためです。
- **見える所**: `GET /state` の `d1`（`failing`: 最後の書き込みが失敗した・`since`: 今の状態になった時刻・`error`: 書けなくなったときの誤り・`pending`: 送り待ちの数・`undispatched`: そのうち、まだ「すること」を送ったか決めていない数・`dead`: `outbox_dead` へ移した数・`writtenThisHour`: この時間帯に D1 に書いた行の数・`rowsPerHour`: 1 時間に書く行の上限・`drainEndsAt`: 今のペースで送り待ちを書き終える見込みの時刻（ミリ秒。送り待ちが空なら `null`。1 つの記録の行の数を、この時間帯に書いた行 ÷ 記録（書いていなければ 1）とみなし、この時間帯の残りの枠に収まれば今、収まらなければ 1 時間ごとの上限で割り付けた、最後の時間帯の始まり））。`d1_status` は、状態（書ける ⇔ 書けない）が変わったときだけ書きます。ログは、書けなくなったとき（送り待ちの数を添える）・その後 10 分ごと・書けるようになったときに出します。
- 「すること」（起動・ラベル・Ready・ステータス）は、D1 に書くより先に送ります（Issue #79）。送り待ちが溜まっても、起動は止まりません。

### 書けない状態から戻ったときの追いつき（Issue #327）

書けない間に落とした Webhook（受け口が指揮に渡せなかった出来事など）を、毎時の突き合わせを待たずに拾います。

- **書けない状態（扱う範囲）**: D1 に書けない（`d1_status` の `failing`）と、書く量の絞り（下の「溜め置きの上限と書く量の絞り」）の 2 つです。指揮自身の SQLite の 1 日の書き込みの上限に当たった状態（指揮が何も書けない）は扱いません（絞りが手前で止めるため）。
- **戻りの印**: D1 に書けない → 書ける、に変わったとき（`src/d1/d1-health.ts` の `note`）と、絞りが日替わりで解けたとき（`src/d1/throttle-gate.ts` の `gate`）に、指揮の表 `catch_up`（1 行。`cause`: `d1`・`throttle`・`since`: 書けなくなった時刻・`at`: 戻った時刻）に印を立てます。判定は `src/reconcile/core/catch-up.ts` の `d1Recovery`・`throttleRecovery`。使う前に別の戻りが来たら 1 つにまとめます（`mergeMark`。`since` は早い方）。印は永続するので、指揮が作り直されても残り、作り直した後のアラームで使います。
- **読み直し**: 印を立てたら、すぐのアラームを掛けます。印がある最初のアラームで、毎時の突き合わせと同じ読み方（`src/reconcile/sweep.ts` の `readSweep`。開いている Issue の一覧と網）と同じ積み方（`planSweep`。台帳の Issue も足す）で見直しに積み、同じトランザクションで印を下ろします。2 回め以降のアラーム・合図では積みません。一覧を読めない（`GITHUB_READ_TOKEN` が無い・API の失敗）ときも、台帳と網の Issue は積み、印は下ろします（何度も読み直さない）。
- **落とした Webhook の数え**: 同じ回に、リポジトリの Webhook（[setup.md](../runbooks/setup.md) の「GitHub の Webhook を置く」で置くもの。GitHub App ではない）の配達の一覧を読みます（`src/reconcile/deliveries.ts`）。`GET /repos/{owner}/{repo}/hooks` から、`config.url` の道が `/github` で終わる Webhook を 1 つ選び（見つからない・2 つ以上なら読めない）、`GET .../hooks/{id}/deliveries` を新しい順に読み、`delivered_at` が `since` 以降で `status_code` が 2xx でない配達を数えます。`since` より前の配達に出たら止め、読むのは 5 ページ（`MAX_DELIVERY_PAGES`。500 件）までです（読み切れなければ `complete: false`）。数え方は `src/reconcile/core/catch-up.ts` の `findHookId`・`countFailedDeliveries`。配り直し（redeliver）はしません（読み直しで足りる）。
- **読めないとき**: 例外にせず、理由を残します（`no-token`: 読みのトークンが無い・`forbidden`: 権限が無い（401・403・404。GitHub は権限の無い hooks を 404 で返す）・`not-found`: 受け口の Webhook が無い・`ambiguous`: 2 つ以上ある・`api-error`: そのほかの API の失敗）。読み直しは止めません。配達の一覧を読むには、`GITHUB_READ_TOKEN` にリポジトリの Webhooks の read の権限が要ります（任意。足すかは持ち主が決める）。
- **見える所**: `GET /state` の `catchUp`（`pending`: まだ使っていない印（無ければ `null`）・`last`: 最後の追いつきの結果。`cause`・`since`・`recoveredAt`・`ranAt`・`swept`: 見直しに積んだ数・`sweepStatus`: 一覧を読めたか（`ok`・`skipped`・`failed`・`rate-limited`）・`sweepDetail`・`dropped`: 落とした配達の数（読めなければ `null`）・`complete`・`unreadable`: 読めなかった理由）。結果は指揮の表 `catch_up_last`（1 行）に残します。

Queues でなく指揮に移した理由: 指揮は、配送の ID で重複を捨てる表と、D1 に書けない記録を溜めて古い順に書く送り待ちを、もう持っています。Queues に移すと、新しいキューと受け手と設定（人の作業）が要り、重複を捨てるのは結局指揮になります。

## 指揮の読み書きの行の数え（Issue #285・#309）

指揮（Durable Object）の SQLite にも、1 日の読み・書きの行の上限があります。上限に当たると係そのものが止まるので、指揮は自分の読み書きの行を UTC の日ごとに数え、上限に対する割合を `GET /state` と毎時のまとめで見せます。どの動きが行を使ったかも分けて数えます（Issue #309）。上限に近づいたら、書く量を自分で絞ります（下の「溜め置きの上限と書く量の絞り」。Issue #321）。古い日の行を消す仕組みは持ちません。

- **数え方**: 指揮の SQL は、どれも 1 か所の薄い包み（`src/d1/sql-meter.ts` の `SqlMeter`）を通します（`src/director/director.ts` の `sql` と、`src/director/plan.ts` に渡す `sql`。スキーマ作成も）。包みは `exec` が返したカーソルを覚えておき、合図の終わりに、カーソルの `rowsRead`・`rowsWritten`（カーソルを読み進めた後に確定する）を合計します。呼び出し側の読み方は変えません。
- **1 合図 1 文**: 合図は、指揮の RPC の 1 回の呼び出しと `alarm()` の 1 回です（`Director` の prototype のメソッドを包む。中から呼ぶメソッドは入れ子で数え、外側の終わりで 1 回だけ書く）。合図の終わりに 1 回だけ、`sql_usage_ops` の日と動きの行へ、1 つの `INSERT ... ON CONFLICT(day, op) DO UPDATE SET rows_read = rows_read + excluded.rows_read, ...` で足します。ふつうは 1 合図で 1 行です（アラームは見直し・書き戻し・`alarm` の 3 行まで）。この書き込み自体の行も、次の書き出しで動き `meter` として数えます（数え漏れにしない）。別の行にすると 1 合図の書き込みが 2 行になるので、次の合図の動きの行の `meter_written` に足します。合図がほかに行を使っていなければ、書かずに次へ持ち越します。合図が重なった（前の合図の `await` の間に次の合図が来た）ときは、全部が終わったときに 1 回だけ書きます。数えの書き込みが落ちても、指揮は止めません（ログ「指揮の読み書きの行を書けませんでした」）。
- **動き**: 合図の外側のメソッドの名前で分けます（`src/d1/core/sql-usage.ts` の `directorOpOf`）。`signal`（合図の受け取り: `receive`・`defer`）・`review`（見直し: アラームの中の時刻の来た見直し・毎時の突き合わせ `planSweep`）・`outbox`（送り待ちの書き戻し: アラームの中の D1 への書き込みと「すること」の送り）・`alarm`（アラームのうち、次のアラームを掛けるなど）・`state`（`GET /state`・`GET /board` の読み）・`fire`（起動）・`label`（ラベルの写し・Ready の失敗）・`routine`（`/claim`・`/done`・`/owner`）・`digest`（毎時のまとめ・人待ちの知らせ）・`axiom`（Axiom へ流した数の足し込みと読み。Issue #320）・`meter`（数えそのもの）・`schema`（指揮を作ったときのスキーマ作成。次の合図で数える）・`other`（そのほか）。アラームの 1 回は、中で `SqlMeter.label` を呼んで、見直し・書き戻し・そのほかに分けます。合図が重なったときは、後から入った合図の動きに寄せます（合計は変わらない）。
- **日の境**: 行の日付は、書き出したときの時刻の UTC の日付（`src/d1/core/sql-usage.ts` の `usageDay`。例 `2026-12-16`）です。日が替われば別の行なので、新しい日の数えは 0 から始まります。
- **表**: `sql_usage_ops(day TEXT, op TEXT, rows_read INTEGER, rows_written INTEGER, meter_written INTEGER, PRIMARY KEY (day, op)) WITHOUT ROWID`。指揮のスキーマ作成で作ります（D1 の `migrations/` には足さない）。1 日に動きの数の行で、古い日の行は残します。前の形の `sql_usage(day, rows_read, rows_written)`（Issue #285）は、もう書きません。配った日の前の版の分は、今日の合計に足して読みます。
- **見える所**: `GET /state` の `sqlUsage`（`day`・`rowsRead`・`rowsWritten`・`readLimit`・`writtenLimit`・`readRatio`・`writtenRatio`・`alertRatio`・`byOp`。割合は上限に対する比で、上限が 0 以下なら `null`。`byOp` は動きごとの `{ rowsRead, rowsWritten }` で、行が 0 の動きは出さず、読みの多い順に並べる。`meter` の `rowsWritten` は `meter_written` の合計）。書いた行に、まだ書いていない今の合図の分を足して返します。`/state` を読むこと自体も今日の数えに入ります。毎時のまとめには、読み・書きのどちらかの割合がしきい値を**超えた**ときだけ 1 行足します（ちょうどしきい値は足さない。[slack.md](../runbooks/slack.md)）。

| 設定（任意。環境変数）        | 既定      | 意味                                                          |
| ----------------------------- | --------- | ------------------------------------------------------------- |
| `DIRECTOR_ROWS_READ_LIMIT`    | `5000000` | 1 日の読みの行の上限                                          |
| `DIRECTOR_ROWS_WRITTEN_LIMIT` | `100000`  | 1 日の書きの行の上限                                          |
| `DIRECTOR_ROWS_ALERT_RATIO`   | `0.8`     | 上限に対する割合のしきい値（超えたら毎時のまとめに 1 行足す） |

- 既定の上限は、Durable Objects の SQLite の Workers Free の 1 日の上限（読み 5,000,000 行/日・書き 100,000 行/日）です。出どころ: <https://developers.cloudflare.com/durable-objects/platform/pricing/> と <https://developers.cloudflare.com/durable-objects/platform/limits/>。Workers Paid では日ごとの上限でなく月ごとの課金なので、目安にしたい値を置きます。
- 値が数でない・0 以下のときは既定を使い、ログ（「読み書きの行の設定: … が正の数ではありません。既定を使います」）に出します。値は `wrangler.jsonc` に書かず、Worker の GitHub の環境に `WORKER_VAR_<名前>` で置きます（[deploy.md](../runbooks/deploy.md)）。
- 判定（日付のキー・割合・しきい値）は `src/d1/core/sql-usage.ts` にあり、対象（指揮の SQLite か D1 か）に依らない形です（D1 の見える化 #271 で使い回す）。

### 溜め置きの上限と書く量の絞り（Issue #321）

指揮が 1 日の書き込みの上限に当たると、Webhook も `/claim`・`/done` も落ちます（2026-12-16 に起きた）。そこで、書く量を指揮が自分で抑えます。判定は `src/d1/core/throttle.ts` にあります（割合・時刻は引数）。

- **細かい記録**: 受け口が D1 に書けなかった記録（送り待ちの `kind: "d1"`。`defer` が積む。OTel・Webhook の記録・セッションの知らせなど）です。番を変える記録（`transition`・`action`・回の終わり・`claim`・`done`・`fire` など、ほかの種類全部）は、上限・絞りに依らず、いつも溜めます。
- **溜め置きの上限**: 細かい記録を積む前に、送り待ちの行の数を番号の幅（主キーの両端の 2 行だけを読む。途中が抜けていれば数より大きい見積もり）で見て、上限 `DIRECTOR_OUTBOX_LIMIT` 以上なら積まずに捨てます。
- **書く量の絞り**: 合図の終わりに数えを書く前に（`SqlMeter` の関門）、今日の書き込みの行（書いた分とこの合図の分）の、上限 `DIRECTOR_ROWS_WRITTEN_LIMIT` に対する割合を見ます。しきい値 `DIRECTOR_THROTTLE_RATIO` を**超えたら**絞りに入り、指揮の表 `throttle`（1 行。`day`・`since`）に印を書きます。絞っている間は、細かい記録を積まず、数え（`sql_usage_ops`）も書きません。見直し・番・回の記録（台帳と、番を変える記録の送り待ち）は今までどおり書きます。
- **戻し方**: 数えを書かないので、絞っている間は割合が増えません。そこで、絞りに入った UTC の日のうちは絞り続け、日が替わった後の最初の合図で印を消して戻します（新しい日の数えは 0 から）。戻したときは、追いつきの印を立てて開いている Issue を読み直します（上の「書けない状態から戻ったときの追いつき」。Issue #327）。
- **捨てた数**: 細かい記録を捨てるたびに、指揮の表 `outbox_drops`（UTC の日ごとに 1 行。`over_limit`: 上限に達していた・`throttled`: 絞っていた）に 1 を足します（1 行の書き込み）。ログは、理由ごとに 1 日の最初の 1 件だけ出します（「送り待ちが上限に達したので…」「書く量を絞っているので…」）。絞りに入ったとき・戻したときもログに出します。
- **見える所**: `GET /state` の `sqlUsage.throttle`（`active`: 今絞っているか・`since`: 絞りに入った時刻（絞っていなければ `null`）・`ratio`: しきい値）と、`d1.outboxLimit`（溜め置きの上限）・`d1.dropped`（今日捨てた数。`day`・`overLimit`・`throttled`）。
- 捨てた細かい記録は後で書き直しません（D1 の分析の記録が欠けるだけで、係を動かす道は止めない）。

| 設定（任意。環境変数）    | 既定                                  | 意味                                                                                      |
| ------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `DIRECTOR_OUTBOX_LIMIT`   | 1 日の書き込みの上限の 10%（`10000`） | 送り待ちの行の数の上限（細かい記録だけに効く。正の整数）                                  |
| `DIRECTOR_THROTTLE_RATIO` | `0.9`                                 | 書き込みの割合のしきい値（超えたら日が替わるまで絞る。毎時のまとめの `0.8` より上に置く） |

- 値が合わない（数でない・0 以下・上限が整数でない）ときは既定を使い、ログ（「書く量を絞る設定: … ではありません。既定を使います」）に出します。値は `wrangler.jsonc` に書かず、Worker の GitHub の環境に `WORKER_VAR_<名前>` で置きます（[deploy.md](../runbooks/deploy.md)）。

### 減らした所と、直した前後の数（Issue #309）

本物で、配ってから 25 分で読み約 148,000 行・書き約 4,800 行（1 日に直すと上限を超えるペース）だったので、試験の台で動きごとに測り、多い所から直しました。数は `test/worker/sql-usage.test.ts` で測った値です（`GET /state` 1 回は、指揮への 5 つの呼び出し `planSnapshot`・`fireLimits`・`firePorts`・`d1Status`・`sqlUsage` の合計）。

1. **送り待ちの数**（`d1Status` が読む `src/director/outbox.ts` の `counts`）: `SELECT COUNT(*) FROM outbox` は送り待ちを全部読んでいました。今は `OUTBOX_COUNT_CAP`（50）行までだけを数え、それより多ければ番号の幅（最後の番号 − 最初の番号 + 1。主キーの両端だけを読む）を使います。送り待ちは古い順に消すので、幅は数と同じです（途中が抜けていれば、幅は数より大きい見積もり）。まだ決めていない数（`undispatched`）は、索引 `outbox_dispatched` でその行だけを読みます（変えていない）。
2. **見直しの答えの控え**（`planSnapshot`・`boardSnapshot` の `views()`）: `plan_issues` を済んだ Issue も含めて全部読み、Issue ごとに `plan_runs` を引いていました。今は、済んでいない Issue（`turn != 'done'`）は全部、済んだ Issue は見直した新しい順に `VIEW_DONE_LIMIT`（20）件までを、部分索引（`plan_issues_open`・`plan_issues_done`）で読みます。`GET /state` の `plan` と `GET /board` に出る済んだ Issue は、この 20 件までです。
3. **数えそのものの書き込み**: 数えの書き込み自体を別の行（動き `meter`）にすると 1 合図で 2 行を書くので、次の合図の動きの行の `meter_written` に足し、1 合図 1 行にしました（Issue #285 の形と同じ行数）。

| 測ったもの（済んだ Issue・送り待ちの行） | 直す前（読み） | 直した後（読み） |
| ---------------------------------------- | -------------- | ---------------- |
| `GET /state` 1 回（10 件・0 行）         | 53 行          | 38 行            |
| `GET /state` 1 回（200 件・0 行）        | 813 行         | 69 行            |
| `GET /state` 1 回（10 件・4,000 行）     | 4,053 行       | 90 行            |
| `GET /state` 1 回（200 件・4,000 行）    | 4,813 行       | 121 行           |
| `GET /state` 1 回（1,000 件・8,000 行）  | —              | 121 行           |
| 何も無い 1 時間（済んだ Issue 200 件）   | 604 行         | 403 行           |

- `GET /state` 1 回の書きは、直す前も後も、指揮への呼び出しごとに数えの 1 行です（5 行）。何も無い 1 時間の書きは、直す前も後も 2 行です。
- **何も無い 1 時間の目安**: 合図が無く、毎時の突き合わせと、それに伴うアラームだけの 1 時間で、読み 20,000 行・書き 400 行より少ないこと（1 日の上限の 10%、読み 500,000 行・書き 10,000 行を 24 で割った値）。テスト「何も起きていない 1 時間…」で確かめます。この 1 時間の読みの多くは、毎時の突き合わせ（`planSweep`）が台帳（`plan_issues`・`plan_runs`）を読む分で、台帳の行の数に比例します（済んだ Issue 1,000 件で 1 時間に約 2,000 行。目安の内）。
- 残っている見当: 本物の 25 分の読みは、`GET /state` を短い間隔で読み続けたこと（直す前は 1 回で送り待ち約 4,000 行を 2 回読む）が主な候補でした。配った後に `sqlUsage.byOp` で、どの動きが多いかを確かめ、次に直す所を決めます。変わらない値を書き直す `UPDATE`（見直しの台帳・ラベルの写し）は、Issue が動いている間の動き（`review`・`label`）で、何も無い 1 時間には出ないため、この変更では測っておらず直していません（配った後の `byOp` で多ければ直す）。

## 設定（人の作業）

- 読み取りのトークン `GITHUB_READ_TOKEN`（秘密の値）と `GITHUB_REPOSITORY` を置きます。無いと何も読めず、何も決めません。
- マイグレーション `migrations/0023_plan_shadow.sql`・`0024_plan_engine.sql` を当てます（見直しの記録 `plan_shadow` と `status_writes`）。
- マイグレーション `migrations/0028_plan_review_durations.sql` を、Worker を配る前に当てます（見直しの時間の列 `read_ms`・`total_ms`。逆の順だと、見直しの記録の書き込みが無い列で落ちます）。
- 任意: 指揮の読み書きの行の上限としきい値（`DIRECTOR_ROWS_READ_LIMIT`・`DIRECTOR_ROWS_WRITTEN_LIMIT`・`DIRECTOR_ROWS_ALERT_RATIO`。「指揮の読み書きの行の数え」）と、溜め置きの上限・絞りのしきい値（`DIRECTOR_OUTBOX_LIMIT`・`DIRECTOR_THROTTLE_RATIO`。「溜め置きの上限と書く量の絞り」）。
- 任意: `PLAN_COALESCE_MS`（合図から見直すまで。既定 3 秒）・`PLAN_READS_PER_HOUR`（1 時間に読む回数の上限。既定 1,200）・`PLAN_WRITE_STATUS`（`true` のときだけステータスを書く）・`PLAN_AUTO_REFINE`（`true` のときだけ、優先度のラベルで自動のリファインメントを拾う。「自動のリファインメント」）・`PLAN_OVERLAP_GATE`（`false` のときだけ、触るファイルが重なっても実装を待たせない。「触るファイルが重なる仕事」）・`PLAN_CONFLICT_RECHECK_MS`（衝突が計算中だったとき、もう一度見直すまで。既定 45 秒。Issue #270）・`D1_WRITE_ROWS_PER_HOUR`（1 時間に指揮が D1 に書く行の上限。既定 5,000。数でない・1 未満の値は既定。Issue #284）・`INGEST_FORWARD_ALL_CHECKS`（`true` のときだけ、見直しが読まないチェックも指揮へ渡す。「見直さない出来事」）。値は `wrangler.jsonc` に書かず、Worker の GitHub の環境に `WORKER_VAR_<名前>` で置きます（[deploy.md](../runbooks/deploy.md)）。
- 前の設定 `DIRECTOR_ENGINE`・`PLAN_SHADOW` は、もう読みません（置いたままでも効きません）。

## 配り直し（Issue #154）

前の決まりと影を消した版を配ると、次のようになります。

- 動いている回（取られている・生存の知らせが届いている）は、そのまま `/claim`・`/done`・生存の知らせを受けます（`plan` の台帳の形は変えていません）。
- 前の決まりで動いていた Issue でも、`plan` の台帳が無ければ、次の合図で空の台帳を作って見直します。起動する回は、その Issue の起動の依頼（`fires`）・取った記録（`claims`）・前の決まりの台帳の表 `issues`（残っていれば）の回の番号より上にします（`claims` の `(issue, run)` と D1 の `runs` で重ならない）。D1 の `runs` は読みません（台帳を作るのは指揮のトランザクションの中で、D1 は待たないと読めない。前の決まりの回は `issues` にある）。
- 送り待ちに、前の決まりだけの記録（こだま・古い出来事）が残っていれば、D1 に書かずに捨てます。
- 配る前に `DIRECTOR_ENGINE` が `plan` でなかった（前の決まりで動いていた）なら、前の決まりの台帳の番は引き継ぎません。そのときは、配る前の版で `DIRECTOR_ENGINE` を `plan` にして台帳を移しておくか、配った後に `GET /state` で見直しの答えを確かめ、人がラベルで合わせます。

## 指揮に関数を足すとき（Issue #272）

配り直しの直後 1〜2 分、Worker は新しい版なのに、指揮（Durable Object）が前の版のまま動くことがあります。その間に、新しい版で足した指揮の関数を Worker が呼ぶと、「The RPC receiver does not implement the method」で落ちます（2026-12-16 の本物で、`GET /state` が 2 分ほど 500 を返しました）。

- 受け口（`POST /github`・`POST /signal`）の渡し（`src/ingest/forward.ts` の `handOver`）は、指揮の `receive` が「関数が無い」で落ちたときだけ、決まった回数（`src/d1/core/retry.ts` の `MISSING_METHOD_RETRIES`。3 回・1 回ごとに 2 秒）だけ待ってやり直します。やり直しても渡せなければ、今までどおり受け箱（`director_inbox`）に入れ、毎時の Cron が渡し直します。ほかの誤りは、やり直さずにすぐ受け箱に入れます。
- `GET /state` は、指揮への呼び出し（`planSnapshot`・`fireLimits`・`firePorts`・`d1Status`・`sqlUsage`）を 1 つずつ受け、「関数が無い」で落ちた項目を答えから抜き、その名前を `unavailable`（文字列の配列）に入れて 200 を返します（`fireLimits` が落ちたら `ports` を抜き、`plan` の各行の `fireWait` は `null`）。ほかの誤りは、今までどおり 500 です。`missingEnv`（値の入っていない秘密の値・変数の名前。Issue #323。[repositories.md](repositories.md)）は指揮に聞かず Worker の環境だけで決めるので、抜けません。
- 決まり: **受け口・キューの受け手・`/claim`・`/done` が、新しく足した指揮の関数を呼ぶ変更は、2 回に分けて配ります**（1 回目: 指揮に関数を足すだけで、呼ばない。2 回目: 呼ぶ側を足す）。読むだけの口（`GET /state`・`GET /board`）は、項目を抜いて返すので 1 回で配ってかまいません。
