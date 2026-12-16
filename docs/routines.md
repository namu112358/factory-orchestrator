# 人ごとの Routine と枠（Issue #125・#128・#129）

親の Issue #120 の A2（だれの Routine を起動するか）と A3（並行の上限）です。Issue ごとに「回の持ち主（人）」を決め、その人の Routine を起動し、並行の上限を人ごとに数えます。

設定が何も無いとき（今の PoC）は、みな今の 1 つの口（`ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN`）で起動し、枠は人ごとに作業中 3 件です。

判定は `src/core/person.ts`（持ち主）・`src/core/ports.ts`（口と枠の設定）・`src/core/gate.ts`（関門）にあります。core は環境変数を読みません。Worker の `src/ports.ts` が環境変数を読み、指揮（`src/director.ts`）と起動の受け手（`src/dispatch.ts`）に渡します。

## 回の持ち主の決め方

Issue ごとに、だれの Routine に頼むかを決めます。上から順に、分かったものを使います。

1. 着手の札（`implement:auto`。リファインメントなら `refine`。旧ラベル `refine:auto` も `refine` として読む）を最後に付けた人。札を付けて Issue を開いたときは、開いた人。
2. Issue の担当者（1 人め）。
3. Issue を作った人。

- 係が自分で付けた札（リファインメントの完了で書く `implement:auto`）も、指揮は係の書き込みと見分けないので、その Webhook の送り手（書き込みのトークンのアカウント）を札を付けた人として覚えます（前の決まりは、こだまとして受け流していました。Issue #154 で消した）。書き込みのトークンのアカウントが人のアカウントなら、その人の Routine で実装を起動します。
- bot（ログイン名が `[bot]` で終わるアカウント）は、持ち主にしません。
- 読むのは Webhook の Issue の出来事の送り手（`sender`）・担当者（`issue.assignees`）・作った人（`issue.user`）だけです。出来事と一緒に指揮に届き（指揮に届かなければ受け箱 `director_inbox.people` を通る）、指揮が台帳（`issue_owners`）に覚えます。番の出来事にならない Issue の出来事（担当者を替えただけなど）は、次の番の出来事のときに読みます。
- 回を起動するとき（関門を通った・直しを起動した・期限切れで出し直した）に、その時の持ち主を「その回の持ち主」として決めます。D1 の `director_actions.owner`（起動の依頼）と `runs.owner`（回）にも残します（人ごとの集計に使う。`queries/rebuild-run-owners.sql` で作り直せる）。

## 人ごとの枠

- 並行の上限は、人ごとに「作業中 3 件」です。作業中は、AI の番と、レビューと CI を待つ外の番（Approve 待ちでないもの）です。Approve 待ち（外の番で、頭の commit で CI と Pullfrog の合否が通り、Ready にした後。Issue #122）・人の番・待ちの番は数えません。Approve 待ちの PR が何本あっても、着手は止まりません。
- レビュー待ちも数えるので、PR を作るたびに枠が空いて開いている PR が際限なく増えることはありません。失敗がまとめて届いて直しに戻っても、直しは今ある枠の中で動きます。
- 待ちの Issue は、待ち始めた順に見て、その持ち主に空きがあれば通します。1 人の枠が埋まっていても、後から待ったほかの人の Issue は通します。
- 作業中の Issue は、その回の持ち主で数えます。持ち主の分からない Issue は、まとめて 1 人として数えます。ログイン名の大文字と小文字は区別しません。
- Approve 待ちから直し（`fix`）に戻るときは、関門を通らずに起動します（今までどおり）。そのため、1 人の作業中が一時的に上限を超えることがあります。

### リファインメントと実装の枠（Issue #204）

指揮は、人ごとの枠を、仕事の種類で 2 つに分けて数えます。1 分ほどで終わるリファインメントが、実装の PR のレビュー待ちに待たされないためです。

- **リファインメントの枠**: リファインメントの回が動いている Issue です。人ごとに `WIP_LIMIT_REFINE_PER_OWNER`（既定 3）本までです。
- **実装の枠**: 実装・直し・レビューの起こし直しの回が動いている Issue と、レビューと CI を待つ PR のある Issue です（数え方は上のとおり）。人ごとに `WIP_LIMIT_PER_OWNER`（既定 3）本までです。
- 待ちの列も種類ごとに見ます。実装の枠が埋まっていても、リファインメントの枠が空いていれば、リファインメントの待ちを起動します。逆も同じです。待ちの順（待ち始めの早い順）は、種類の中で保ちます。
- 全体の上限（`WIP_LIMIT_TOTAL`）は、今までどおり 2 つの種類を合わせて数えます。
- どちらの枠で待っているかは、`GET /state` の plan の控えの `slot`（`refine`・`implement`。待ちと作業中の Issue だけ。ほかは `null`）と、見直しの記録（D1 の `plan_shadow`）の状態の名前 `phase`（`refine-wait`・`refining` ならリファインメントの枠）で分かります（`work` の列は Issue #154 から書きません）。

| 環境変数                     | 既定 | 意味                                                                                                                                  |
| ---------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `WIP_LIMIT_PER_OWNER`        | `3`  | 人ごとの作業中の上限（1 から 9999 の整数）                                                                                            |
| `WIP_LIMIT_TOTAL`            | 無し | 全体の作業中の上限（1 から 9999 の整数）。置くと、人ごとの空きがあっても、全体でこれ以上は通さない。数え方は人ごとの枠と同じ          |
| `WIP_LIMIT_REFINE_PER_OWNER` | `3`  | 人ごとのリファインメントの枠の上限（1 から 9999 の整数。plan だけ。Issue #204）。置くと、`WIP_LIMIT_PER_OWNER` は実装の枠の上限になる |

どちらも秘密でない、任意の設定の値です。合わない値は使わずに既定にし、Worker の記録（`console.error`）に出します（同じ値については 1 回だけ）。`wrangler.jsonc` には書かず、Cloudflare のダッシュボードの変数か `wrangler deploy --var 名前:値` で入れます。今までの「全体で 3 件」と同じ動きにしたいときは `WIP_LIMIT_TOTAL` を `3` にします。

## 人ごとの起動の口

起動の口は、ログイン名ごとに、Routine の起動の URL とトークンの並びを持ちます。1 人につき `FIRE_PORTS_PER_OWNER`（既定 3）まで登録でき、先頭の口で起動できないときに次の口で起動します（Issue #128）。人ごとに 1 つずつの秘密の値 `ROUTINE_FIRE_PORTS_<ログイン名>` で渡します。

- 登録のある人の Issue は、その人の口の並びを順に試します。
- 登録の無い人（持ち主が分からないときも）の Issue は、既定の口の並びで起動します。既定の口の 1 つめは今の `ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN`、2 つめからは `ROUTINE_FIRE_PORTS_DEFAULT`（形は人の値と同じ）です。上限は合わせて数えます。
- 人の口がどれも使えなくても、既定の口には移りません（ほかの人のアカウントで起動しない）。
- 既定の口も無ければ（`ROUTINE_FIRE_URL` を空にしたとき）、起動せずに回を起動の失敗で終え、`needs:help` を書きます。D1 の `routine_fire_attempts` に `result` が `fatal`・`detail` が `no-routine`（この人の Routine が登録されていない）の行を、回の行（`runs`）に終わり方 `fire-failed` を残し、見直しで人待ち（起動の失敗）にします。Slack の知らせの理由は「起動できなかった」です。
- #125 の `ROUTINE_FIRE_PORTS`（全員を 1 つに入れる形）は読みません。置かれていれば、Worker の記録に 1 回だけそう出します。

### 次の口に移るとき

| その口の答え                                                     | すること                                                                                                         |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 429（または、前の 429 の `Retry-After` がまだ切れていない）      | その口を `Retry-After` の間待たせ（同じ口のほかの依頼も呼ばない）、次の口ですぐ試す                              |
| やり直しても無駄な答え（401・403・404 など。口の値が無いときも） | その依頼では、その口を使い切り、次の口ですぐ試す                                                                 |
| 5xx・408・通信の失敗                                             | 今までどおり間を空けて同じ口でやり直す。同じ口で 5 回（`MAX_FIRE_FAILURES`）続いたら、その口を使い切って次の口へ |

- どの口も使えないとき、429 で待っている口が 1 つでもあれば、いちばん早く空く時刻まで待ちます（待つ間は期限切れの出し直しにしない。待つ長さの上限は今までどおり、最初に試みてから 60 分）。
- どの口も使い切ったら、今までどおり人の番にします（`needs:help`。理由 `fire-failed`）。
- 429 の覚え（`fire_ports`）は口ごとで、ほかの人の口の起動は止めません。口ごとの失敗の数と使い切った口は、依頼ごとに指揮の Durable Object（`fire_port_tries`）に持ち、依頼が終われば（起動した・あきらめた・回が進んだり取られたりして、その回をもう待っていない）消します。
- 5xx・通信の失敗の後で、実は前の口でもセッションが起動していることがあります。次の口でも起動すると、同じ回のセッションが 2 つできますが、回を取れる（`/claim`）のは先に来た 1 つだけで、取れなかったほうは何もせずに降ります（`test/worker/fire-ports.test.ts`）。
- D1 の `routine_fire_attempts.port` に、呼んだ口の名前を残します。1 つめは `default`・`login:<小文字のログイン名>`、2 つめからは後ろに `#<何番め>` を付けます（例 `login:dev-a#2`・`default#2`）。何番めかは値（JSON）の中の位置で、形の合わない口を飛ばしてもずれません（既定の口は `ROUTINE_FIRE_URL` が 1 つめ、`ROUTINE_FIRE_PORTS_DEFAULT` の 1 番めが 2 つめ）。URL とトークンは残しません。

### 起動の回数を数えて絞る（Issue #238）

Routine の起動の API は、1 つの口で 1 時間に約 30 回までです。成功した答えには残りの回数のヘッダーが付かないので（#186 の記録）、当たるまで残りが分かりません。そこで、指揮が口ごとに、この時間の幅に呼んだ回数を自分で数え、残りが少なくなったら仕事の重さの順に絞ります。判定は `src/core/fire-budget.ts` です。

- 数えるのは口ごと（口の名前。人ごと・種類ごと・控えの口は別に数える）です。起動の受け手が `/fire` を呼ぶたびに（429 で断られた呼び出しも）、指揮の Durable Object の表 `fire_calls` に口と時刻を 1 行足し、幅の外へ出た行は消します。
- 残り（上限 − 幅の中で呼んだ回数）が少ないときに待たせる仕事:

| 残り                                     | リファインメント | 実装 | 直し・レビューの起こし直し |
| ---------------------------------------- | ---------------- | ---- | -------------------------- |
| `FIRE_HOLD_REFINE_AT`（既定 10）より多い | 起動             | 起動 | 起動                       |
| `FIRE_HOLD_REFINE_AT` 以下               | 待つ             | 起動 | 起動                       |
| `FIRE_HOLD_IMPLEMENT_AT`（既定 4）以下   | 待つ             | 待つ | 起動                       |

- 決めるのは見直し（`plan`）が起動を決めるときです。今の持ち主のその仕事の口の並び（`candidatePorts`）のうち、1 つでもまだ呼べる口があれば待たせません（起動の受け手が、呼べる口を先に試す）。429 の待ちの中の口（`fire_ports`）は、数えが少なくても残りが無いと扱います（起動の受け手はその口を飛ばすので、残りの少ない控えの口を、直しのために取っておく）。その口が空くのは、429 の待ちの終わりと、数えで空く時刻の遅いほうです。直しは今のとおり待たせず、429 の待ちは起動の受け手に任せます。どの口も残りが少なければ、枠の待ちと同じに待ちの番（`turn` が `waiting`）にして、口が空く（呼べる回数まで減る）いちばん早い時刻に、見直しの合図（`fire-budget`）を積みます。人待ちにはしません。
- 待たせている待ちの Issue は、関門の枠を取りません（ほかの Issue の見直しで、関門の候補から外す）。待たせた実装が前から待っていても、空いた枠で直しや、口に空きのあるほかの人の Issue が先に起動します。全体の枠（`WIP_LIMIT_TOTAL`）でも同じです。
- 期限切れの出し直し（起動したが取られなかった・黙った回を、新しい回で頼み直す）は待たせません。今ある回の続きなので、残りが少なくても口を呼びます（その先は 429 の今の動き）。
- 見直しで起動を決めた後に回数が増えても（同じ時に別の Issue を起動した）、起動の受け手は待たせません。呼べる口を先に、残りが少ない口を後ろに並べて試すだけです。そこから先は、429 を受けたときの今の動き（その口を待たせる・控えの口に移る。上の表）のままです。
- 数えるのは指揮の見積もりで、本物の残りではありません（ほかの道で同じ Routine を起動した分は数えない）。本物の上限に当たったときは、今までどおり 429 で待ちます。
- `GET /state` の `firePorts` に、この幅に呼んだ口ごとに、呼んだ回数（`calls`）・残り（`remaining`）・待たせている仕事（`holding`。`refine`・`implement`。絞っていなければ空）が出ます。

設定（どれも任意。秘密でない。`wrangler.jsonc` に書かず、人が置く。合わない値は既定にして Worker の記録に出す）:

| 変数                        | 意味                                                                                                                                                                      | 既定 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `FIRE_LIMIT`                | 時間の幅の中で 1 つの口を呼べる回数（1〜9999）                                                                                                                            | 30   |
| `FIRE_LIMIT_WINDOW_MINUTES` | 数える時間の幅（分。1〜1440）                                                                                                                                             | 60   |
| `FIRE_HOLD_REFINE_AT`       | 残りがこの回数以下ならリファインメントを待たせる（上限未満）                                                                                                              | 10   |
| `FIRE_HOLD_IMPLEMENT_AT`    | 残りがこの回数以下なら実装も待たせる（上限未満で、`FIRE_HOLD_REFINE_AT` 以下。大きければ 2 つとも既定。置いていなければ、既定の 4 と `FIRE_HOLD_REFINE_AT` の小さいほう） | 4    |

### 上限（429）で待っている間を見る（Issue #201）

上限（429）で起動を待っている口と Issue を、`GET /state` と D1 の問い合わせで見られます。どちらも読むだけです（`GET /state` は指揮の SQLite に書き込みません。過ぎた口の覚え（`fire_ports` の行）も、`/state` では消しません）。

- `GET /state` の `ports`（`plan` と並ぶ）: 今 429 で待っている口ごとに `{ port, limitedUntil }` が出ます。`port` は D1 の `routine_fire_attempts.port` と同じ口の名前（`default`・`default#2`・`login:<ログイン名>/refine#2` など）で、突き合わせられます。`limitedUntil` は、その口を呼ばずに待つ終わりの時刻（UNIX 時刻のミリ秒）です。時刻を過ぎた口は出ません。口の URL・起動の ID（URL の中のもの）・トークンは出ません（ログイン名は出ます）。
- `GET /state` の `plan` の各行の `fireWait`: その Issue の今の回の起動が、上限で待たされている間だけ `{ until, port }` が入ります。`until` は起動の依頼を受け直す時刻（UNIX 時刻のミリ秒）です。`port` は待たせた口が 1 つに決まるならその口の名前、決まらなければ `null` です（試す口がどれも 429 で待っていて、いちばん早く空く時刻まで待たせたとき・口を知らない古い受け手の 429 のとき）。起動中の借り（`FIRE_LEASE_MS`）の間・待っていない・`until` を過ぎた後は `null` です。
  - 指揮は、起動の依頼の行（`fires`）に上限の印（`rate_limited`・`wait_port`）を持ちます。借りの終わり（`lease_until`）は起動中の借りにも使うので、印で見分けます。印を立てるのは、どの口も上限で待っていて依頼を遅らせたとき（`beginFire` で口を選べなかった・`fireResult` で 429 の後に次の口が無かった）です。借りを取った・起動した・あきらめた・5xx の間を空ける・すぐ次の口に移るときは下ろします。
  - 起動の回数を数えて絞った待ち（上の Issue #238。待ちの番 `waiting`）は、起動の依頼の前なので `fireWait` には出ません。`firePorts` の `holding` で見ます。
- D1 の問い合わせ `queries/fire-rate-limits.sql`: 日ごと（UTC）・口ごとに、429 を受けた回数（`rate_limited`）と、`retry_after_seconds` の合計（`wait_seconds`）を出します。
  - `wait_seconds` は、上限の答え（Retry-After）が示した待つ長さの合計で、実際に待った長さの目安です（別の口がすぐ空いて待たなかった分・同じ口で重なって待った分も、そのまま足します）。
  - `retry_after_seconds` が NULL の行は、回数には数え、合計からは外します（まとまりの全部が NULL なら `wait_seconds` も NULL）。`port` が NULL の古い行（口を知る前の受け手が書いた行）は、1 つのまとまり（`port` が NULL）として出ます。
  - 1 時間ごとの呼んだ数と残りの回数は、別の問い合わせ `queries/fire-rate-limit.sql`（Issue #186）で見ます。

### 口を登録する手順（人の作業）

値の実物は、このリポジトリ（公開）・Issue・PR・コメントに書きません。

1. 登録する人ごとに、その人のアカウントで実装の Routine を作り、API のトリガーを足して、トリガーの URL とトークンを控えます（作り方は `docs/runbook-live.md` の 2-1。指示文は同じ `docs/routine-prompt.md`）。控えの口は、別の Routine（同じ人の別のアカウントなど）を同じように作ります。Routine の環境には、`/claim` の鍵（`FACTORY_CLAIM_KEY`）と知らせの鍵（`FACTORY_SIGNAL_KEY`）も、ほかの Routine と同じ値で置きます。
2. 手元で、その人の口の並びの JSON を作ります（ここに書いたのは形だけの作り物です）。並びの順が試す順です。`url` は `https://` で始まるトリガーの URL、`token` はトリガーのトークンです。1 組だけなら、並びにせず `{ "url": …, "token": … }` でも書けます。

   ```json
   [
     { "url": "https://<1 つめのトリガーの URL>", "token": "<トークン>" },
     { "url": "https://<2 つめのトリガーの URL>", "token": "<トークン>" },
     { "url": "https://<3 つめのトリガーの URL>", "token": "<トークン>" }
   ]
   ```

3. その人の秘密の値として入れます（標準入力から渡し、シェルの履歴やファイルに残さない）。名前は `ROUTINE_FIRE_PORTS_` の後ろに、ログイン名を大文字にし `-` を `_` に替えたものを付けます（例: `dev-a` → `ROUTINE_FIRE_PORTS_DEV_A`。GitHub のログイン名に `_` は使えないので、重ならない）。

   ```bash
   npx wrangler secret put ROUTINE_FIRE_PORTS_DEV_A
   ```

4. 人を足す・外す・口を替えるときは、その人の値だけを `secret put`・`secret delete` します。ほかの人の値には触りません。`wrangler deploy` は、`secrets.required` に無い秘密の値を消しません（Cloudflare の文書の「Wrangler will not delete your secrets … unless you run `wrangler secret delete <key>`」）。
5. 既定の口に控えを足すときは、同じ形の並びを `ROUTINE_FIRE_PORTS_DEFAULT` に入れます（1 つめは `ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN` のまま）。そのため、ログイン名が `default` の人は登録できません。
6. 合わない値は使わず、Worker の記録（`console.error`）に、同じ値については 1 回だけ出します。人は名前の順で何人めか、口は何番めかだけを出します（ログイン名・URL・トークンは出しません）。
   - 値が JSON として読めない・口が 1 つも無い・使える口が 1 つも無い: その人は「登録はあるが使える口が無い」とし、既定の口では起動せず（既定の口はほかの人のアカウント）、起動せずに人の番にします（`routine_fire_attempts` の `detail` は `no-routine`）。ほかの人には響きません。
   - 名前の形が合わない（大文字・数字・`_` でない）: だれの値か分からないので、だれの登録にもしません。
   - 形の合わない口（`url` が `https://` でない・`token` が空）: その口だけ使わず、ほかの口は使います。
   - 上限（`FIRE_PORTS_PER_OWNER`）を超えた口: 使いません。上限は値の中の位置で数えます（形の合わない口も 1 つに数える）。

| 環境変数               | 既定 | 意味                                                                     |
| ---------------------- | ---- | ------------------------------------------------------------------------ |
| `FIRE_PORTS_PER_OWNER` | `3`  | 1 人の口の数の上限（1 から 99 の整数）。合わない値は既定にし、記録に出す |

`FIRE_PORTS_PER_OWNER` は秘密でない任意の設定の値です（`wrangler.jsonc` には書かず、ダッシュボードの変数か `wrangler deploy --var` で入れる）。

手元の `wrangler dev` で人ごとの口を試すとき: `wrangler.jsonc` に `secrets` があると、Wrangler は `.dev.vars`・`.env` から、`secrets.required` か `vars` にある名前だけを読み、ほかの名前は捨てます（Cloudflare の文書 [Secrets の「Local development with secrets」](https://developers.cloudflare.com/workers/configuration/secrets/#local-development-with-secrets) の「Undeclared keys that are not in `secrets.required` or `vars` are excluded」。原稿は `cloudflare/cloudflare-docs` の `src/content/partials/workers/secrets-in-dev.mdx`）。そのため、手元では `wrangler.jsonc` の `secrets.required` に試す名前（`ROUTINE_FIRE_PORTS_DEV_A` など）を一時的に足し、値は `.dev.vars`（`.gitignore` 済み）にエディタで書きます。トークンをコマンドの引数（`--var` など）で渡すと、シェルの履歴に残るので使いません。足した名前は commit しません（足したままデプロイすると、その秘密の値が無い限り `wrangler deploy` が止まる）。

### リファインメントと実装で口を分ける（Issue #129）

Routine のモデルと権限は Routine ごとに決まるので、リファインメント（仕事 `refine`）と実装で、起動する Routine を分けられます。

- 口の種類は 2 つです。`refine`（リファインメント）と `implement`（実装・直し `fix`・レビューの起こし直し `rereview`）。直しとレビューの起こし直しは、実装と同じブランチと権限を使うので分けません。
- 人ごとの値（`ROUTINE_FIRE_PORTS_<ログイン名>`）の中身を、種類ごとの並びでも書けます（形だけの作り物）。各種類の中も、並びでも 1 組だけでも書けます。

  ```json
  {
    "refine": [{ "url": "https://<リファインメントのトリガーの URL>", "token": "<トークン>" }],
    "implement": [
      { "url": "https://<実装の 1 つめ>", "token": "<トークン>" },
      { "url": "https://<実装の 2 つめ>", "token": "<トークン>" }
    ]
  }
  ```

- 種類を書かない値（並び・1 組だけ。#128 の形）は、そのまま読み、どの仕事にも同じ口を使います。
- 片方の種類だけを書いた人の、書いていない種類の仕事は、書いてある種類の口でも既定の口でも起動せず、人の番にします（`no-routine`。登録のある人の Issue を、ほかの人のアカウントで起動しない）。書いた種類に使える口が無いときも同じです。
- 既定の口（`ROUTINE_FIRE_PORTS_DEFAULT`）も、同じ形で種類を分けられます（登録の無い人が使う）。書いた種類の仕事はその並びを使い、書いていない種類の仕事は `ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN` を使います。
- 上限（`FIRE_PORTS_PER_OWNER`）は種類ごとに数えます。429 の覚えは、今までどおり口ごとです。
- 鍵が `refine`・`implement` だけのオブジェクトを種類ごとの並びとして読みます。ほかの鍵があれば 1 組だけの口として読みます（`url`・`token` が無ければ形が合わない）。
- D1 の `routine_fire_attempts.port` に種類まで残します。1 つめに番号は付けません（例 `login:dev-a/refine`・`login:dev-a/implement#2`・`default/refine`）。種類を書かない値の口は、今までどおり `login:dev-a`・`login:dev-a#2` です。

#### リファインメントの Routine と実装の Routine を作る（人の作業）

指示文（`docs/routine-prompt.md`）は 1 つのままです。仕事ごとの違いは、回を取った後に読む手順書（`docs/jobs/`）で分かれています。2 つの Routine で変えるのは、環境とモデルだけです。

1. 実装の Routine は、今までどおり作ります（`docs/runbook-live.md` の 2-1・2-2）。
2. リファインメントの Routine を、同じ手順でもう 1 つ作ります。違いは次のとおりです。
   - **モデル**: 判断が要るので、上のモデルを選びます。
   - **指示文**: 実装の Routine と同じ `docs/routine-prompt.md` の「指示文」を貼ります。
   - **環境**: 実装の Routine と同じ環境変数（`FACTORY_WORKER_URL`・`FACTORY_CLAIM_KEY`・OpenTelemetry の設定・フックの鍵）とネットワークの設定を置きます。ただし、次の「要らない権限」を外した、別の環境にします。
3. 2 つのトリガーの URL とトークンを、上の形の値に入れて、その人の秘密の値として `secret put` します（「口を登録する手順」の 3）。

リファインメントの Routine に要らない権限（`docs/jobs/refine.md`: コードは変えず、ブランチ・コミット・PR を作らない。変えるのは Issue の本文とコメントだけ）:

| 権限                                                    | リファインメント | 実装・直し・レビューの起こし直し |
| ------------------------------------------------------- | ---------------- | -------------------------------- |
| リポジトリを読む（clone・ファイルを読む）               | 要る             | 要る                             |
| Issue の本文・コメントを書く（GitHub の Issues: write） | 要る             | 要る（確認事項のコメント）       |
| ブランチへの push（GitHub の Contents: write）          | 要らない         | 要る                             |
| PR を作る・直す（GitHub の Pull requests: write）       | 要らない         | 要る                             |
| CI の結果を読む（Checks: read）                         | 要らない         | 要る                             |

- 外し方は、その Routine の環境で使う GitHub のアクセス（Routine の設定のリポジトリの権限・環境に置くトークンの権限）を、上の「要る」だけにすることです。Routine の画面の項目の名前は、このリポジトリでは確かめていません（作るときに画面で確かめる）。
- 権限を外しても、`/claim` が `refine` 以外の仕事を返したら、リファインメントの Routine は手順書どおりに進められません。種類ごとの値で、リファインメントの Routine の口を `refine` だけに置けば、指揮は `refine` 以外の仕事でその口を呼びません。

### Cloudflare の上限と、人数の目安

Cloudflare の Workers の上限（[Limits の「Environment variables」](https://developers.cloudflare.com/workers/platform/limits/#environment-variables)）。このセッションからは developers.cloudflare.com に届かなかったので、その文書の元の原稿（GitHub の `cloudflare/cloudflare-docs` の `src/content/docs/workers/platform/limits.mdx`。2026-12-16 に読んだもの）で確かめました。

| 上限                                   | Workers Free | Workers Paid |
| -------------------------------------- | ------------ | ------------ |
| Variables per Worker（secrets + text） | 64           | 128          |
| Variable size（1 つの値の大きさ）      | 5 KB         | 5 KB         |

- 秘密の値は、変数と合わせて数えます（文書の「secrets + text」）。1 つの秘密の値の大きさの上限は、文書では変数と同じ「Variable size」の 5 KB です（秘密の値だけの別の上限は、この文書には書かれていません）。
- 1 人の値の大きさ: 口 1 つは、URL（約 90 文字）とトークンと JSON の記号です。トークンの長さは確かめていませんが、200 文字としても 1 つ約 320 バイト、3 つで約 1 KB で、5 KB に収まります。
- 人数: この Worker が今使う変数と秘密の値は、任意のものまで全部置いて 29 です（`wrangler.jsonc` の変数 6・`secrets.required` の 6・任意の秘密の値と変数 17: `GITHUB_READ_TOKEN`・`OTLP_KEY`・Slack の 3 つ・名前の設定の 4 つ・枠の 2 つ・`FIRE_PORTS_PER_OWNER`・`ROUTINE_FIRE_PORTS_DEFAULT`・起動の回数の 4 つ）。残りが人ごとの値の数なので、目安は Paid で 95 人まで、Free で 30 人までです（ほかの設定を足す余りを少し残す）。D1・Queues・Durable Object の結び付きが「secrets + text」に入るかは、文書からは読み取れないので、数えていません。

### 確かめたこと（env の列挙）

Worker は `ROUTINE_FIRE_PORTS_` で始まる環境の値を、`Object.keys(env)` で全部読みます（`src/ports.ts`）。

- テスト（Vitest の Workers のプール）で、`ROUTINE_FIRE_PORTS_` で始まる結び付きが `Object.keys(env)` に並び、読めることを確かめています（`test/worker/fire-ports.test.ts`。値は `vitest.config.ts` の作り物）。
- 手元の秘密の値の道でも確かめました。`.dev.vars` に置いた値（Wrangler は `secret_text` の結び付きにする）を `secrets.required` に足して Vitest で読むと、`Object.keys(env)` と `for … in` に並び、値も読めました（試しだけで、commit していません）。テストの台は、`secret_text` も変数（`plain_text`）も同じ text の結び付きとして workerd に渡します（`@cloudflare/vitest-plugin` の作り）。
- 本物の Cloudflare の上で、秘密の値が `Object.keys(env)` に並ぶことは、このリポジトリからは確かめていません（デプロイは人の作業）。デプロイの後に、登録した人の Issue がその人の口で起動すること（D1 の `routine_fire_attempts.port`）を見て確かめます。

## Routine に渡すブランチ

`/claim` の答えの `branch` は、次のとおりです（`src/core/naming.ts` の `claimBranch`。名前の設定は `docs/naming.md`）。

1. その Issue の開いている PR があれば、その PR のブランチ（いちばん新しい PR）。直し（`fix`）・レビューの起こし直し（`rereview`）の回は、今ある PR を探せます。
2. 無ければ、`ISSUE_BRANCH` の先頭の形に、Issue の番号と回の持ち主のログイン名を入れたもの。

PR を作るアカウント（`ROUTINE_PR_AUTHOR`。bot のことがある）の名前は、ブランチに使いません。先頭の形に `{login}` があるのに持ち主が分からないときは、`{login}` を含まない最初の形を使います。`ISSUE_BRANCH` が `{login}` を含む形だけのときは、既定の形（`claude/issue-{issue}`）を後ろに足して読むので（`docs/naming.md`）、渡す名前はいつも設定の形でその Issue に戻ります。

## 配る順

1. D1 のマイグレーション `0022_owners.sql` を当てます（列を足すだけ。前の Worker はそのまま動く）。
2. Worker をデプロイします。順を逆にすると、受け箱（`director_inbox`）に新しい列で読み書きできず、当てるまでの間、受け箱に入れる GitHub の Webhook すべて・`/signal`（フックの知らせ）・OTLP の記録（生存の知らせ）・毎時の突き合わせと渡し直しが落ちます（作業中の回が、生存の知らせが届かずに期限切れになりうる）。
3. 人ごとの口を使うなら、人ごとに `ROUTINE_FIRE_PORTS_<ログイン名>` を入れます（「口を登録する手順」）。入れるまでは、みな既定の口で起動します。#128 の Worker は D1 のマイグレーションを足しません（口ごとの失敗は指揮の Durable Object が持つ）。
