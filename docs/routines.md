# 人ごとの Routine と枠（Issue #125）

親の Issue #120 の A2（だれの Routine を起動するか）と A3（並行の上限）です。Issue ごとに「回の持ち主（人）」を決め、その人の Routine を起動し、並行の上限を人ごとに数えます。

設定が何も無いとき（今の PoC）は、みな今の 1 つの口（`ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN`）で起動し、枠は人ごとに作業中 3 件です。

判定は `src/core/person.ts`（持ち主）・`src/core/ports.ts`（口と枠の設定）・`src/core/gate.ts`（関門）にあります。core は環境変数を読みません。Worker の `src/ports.ts` が環境変数を読み、指揮（`src/director.ts`）と起動の受け手（`src/dispatch.ts`）に渡します。

## 回の持ち主の決め方

Issue ごとに、だれの Routine に頼むかを決めます。上から順に、分かったものを使います。

1. 着手の札（`implement:auto`。整えなら `refine`。旧ラベル `refine:auto` も `refine` として読む）を最後に付けた人。札を付けて Issue を開いたときは、開いた人。
2. Issue の担当者（1 人め）。
3. Issue を作った人。

- 係が自分で付けた札（整えの完了で写す `implement:auto` など）は、係の書き込みのこだまとして受け流すので（`src/core/echo.ts`）、持ち主にしません。整えの完了の後の実装は、整えを頼んだ人（`refine` を付けた人）の Routine で起動します。
- bot（ログイン名が `[bot]` で終わるアカウント）は、持ち主にしません。
- 読むのは Webhook の Issue の出来事の送り手（`sender`）・担当者（`issue.assignees`）・作った人（`issue.user`）だけです。受け箱（`director_inbox.people`）を通って指揮に届き、指揮が台帳（`issue_owners`）に覚えます。番の出来事にならない Issue の出来事（担当者を替えただけなど）は、次の番の出来事のときに読みます。
- 回を起動するとき（関門を通った・直しを起動した・期限切れで出し直した）に、その時の持ち主を「その回の持ち主」として決めます。D1 の `director_actions.owner`（起動の依頼）と `runs.owner`（回）にも残します（人ごとの集計に使う。`queries/rebuild-run-owners.sql` で作り直せる）。

## 人ごとの枠

- 並行の上限は、人ごとに「作業中 3 件」です。作業中は、AI の番と、レビューと CI を待つ外の番（Approve 待ちでないもの）です。Approve 待ち（外の番で、頭の commit で CI と Pullfrog の合否が通り、Ready にした後。Issue #122）・人の番・待ちの番は数えません。Approve 待ちの PR が何本あっても、着手は止まりません。
- レビュー待ちも数えるので、PR を作るたびに枠が空いて開いている PR が際限なく増えることはありません。失敗がまとめて届いて直しに戻っても、直しは今ある枠の中で動きます。
- 待ちの Issue は、待ち始めた順に見て、その持ち主に空きがあれば通します。1 人の枠が埋まっていても、後から待ったほかの人の Issue は通します。
- 作業中の Issue は、その回の持ち主で数えます。持ち主の分からない Issue は、まとめて 1 人として数えます。ログイン名の大文字と小文字は区別しません。
- Approve 待ちから直し（`fix`）に戻るときは、関門を通らずに起動します（今までどおり）。そのため、1 人の作業中が一時的に上限を超えることがあります。

| 環境変数              | 既定 | 意味                                                                                                                         |
| --------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| `WIP_LIMIT_PER_OWNER` | `3`  | 人ごとの作業中の上限（1 から 9999 の整数）                                                                                   |
| `WIP_LIMIT_TOTAL`     | 無し | 全体の作業中の上限（1 から 9999 の整数）。置くと、人ごとの空きがあっても、全体でこれ以上は通さない。数え方は人ごとの枠と同じ |

どちらも秘密でない、任意の設定の値です。合わない値は使わずに既定にし、Worker の記録（`console.error`）に出します（同じ値については 1 回だけ）。`wrangler.jsonc` には書かず、Cloudflare のダッシュボードの変数か `wrangler deploy --var 名前:値` で入れます。今までの「全体で 3 件」と同じ動きにしたいときは `WIP_LIMIT_TOTAL` を `3` にします。

## 人ごとの起動の口

起動の口は、ログイン名ごとに、Routine の起動の URL とトークンを 1 組持ちます。秘密の値 `ROUTINE_FIRE_PORTS` 1 つ（JSON）で渡します。

- 登録のある人の Issue は、その人の口で起動します。
- 登録の無い人（持ち主が分からないときも）の Issue は、今の 1 つの口（`ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN`。既定の口）で起動します。
- 既定の口も無ければ（`ROUTINE_FIRE_URL` を空にしたとき）、起動せずに人の番にして `needs:help` を写します。D1 の `routine_fire_attempts` に `result` が `fatal`・`detail` が `no-routine`（この人の Routine が登録されていない）の行を、`turn_transitions` に理由 `fire-failed` の移りを残します。Slack の知らせの理由は「起動できなかった」です。
- 起動の上限（429）は、口ごとに数えます。ある口が 429 を返したら、`Retry-After` の間、同じ口のほかの依頼も呼ばずに待たせます（期限切れの出し直しにはしない）。ほかの口の起動は止めません。5xx・通信の失敗は、今までどおり依頼ごとに数えます。
- D1 の `routine_fire_attempts.port` に、呼んだ口（`default` か `login:<小文字のログイン名>`）を残します。URL とトークンは残しません。

### 口を登録する手順（人の作業）

値の実物は、このリポジトリ（公開）・Issue・PR・コメントに書きません。

1. 登録する人ごとに、その人のアカウントで実装の Routine を作り、API のトリガーを足して、トリガーの URL とトークンを控えます（作り方は `docs/runbook-live.md` の 2-1。指示文は同じ `docs/routine-prompt.md`）。Routine の環境には、`/claim` の鍵（`FACTORY_CLAIM_KEY`）と知らせの鍵（`FACTORY_SIGNAL_KEY`）も、ほかの Routine と同じ値で置きます。
2. 手元で、次の形の JSON を作ります（ここに書いたのは形だけの作り物です）。キーは GitHub のログイン名（大文字と小文字は区別しない）、`url` は `https://` で始まるトリガーの URL、`token` はトリガーのトークンです。

   ```json
   {
     "dev-a": { "url": "https://<トリガーの URL>", "token": "<トリガーのトークン>" },
     "dev-b": { "url": "https://<トリガーの URL>", "token": "<トリガーのトークン>" }
   }
   ```

3. 秘密の値として入れます（標準入力から渡し、シェルの履歴やファイルに残さない）。

   ```bash
   npx wrangler secret put ROUTINE_FIRE_PORTS
   ```

4. 人を足す・外すときは、全体の JSON を作り直して、もう一度 `secret put` します（1 人分だけを足す口はありません）。
5. 形の合わない行（ログイン名の形でない・`url` が `https://` でない・`token` が空・同じ人が 2 回）は使わず、Worker の記録に「何番めの行の形が合いません」とだけ、同じ値については 1 回だけ出します（ログイン名・URL・トークンは出しません）。その人の Issue は既定の口で起動します。

## Routine に渡すブランチ

`/claim` の答えの `branch` は、次のとおりです（`src/core/naming.ts` の `claimBranch`。名前の設定は `docs/naming.md`）。

1. その Issue の開いている PR があれば、その PR のブランチ（いちばん新しい PR）。直し（`fix`）・レビューの起こし直し（`rereview`）の回は、今ある PR を探せます。
2. 無ければ、`ISSUE_BRANCH` の先頭の形に、Issue の番号と回の持ち主のログイン名を入れたもの。

PR を作るアカウント（`ROUTINE_PR_AUTHOR`。bot のことがある）の名前は、ブランチに使いません。先頭の形に `{login}` があるのに持ち主が分からないときは、`{login}` を含まない最初の形を使います。`ISSUE_BRANCH` が `{login}` を含む形だけのときは、既定の形（`claude/issue-{issue}`）を後ろに足して読むので（`docs/naming.md`）、渡す名前はいつも設定の形でその Issue に戻ります。

## 配る順

1. D1 のマイグレーション `0022_owners.sql` を当てます（列を足すだけ。前の Worker はそのまま動く）。
2. Worker をデプロイします。順を逆にすると、受け箱（`director_inbox`）に新しい列で読み書きできず、当てるまでの間、受け箱に入れる GitHub の Webhook すべて・`/signal`（フックの知らせ）・OTLP の記録（生存の知らせ）・毎時の突き合わせと渡し直しが落ちます（作業中の回が、生存の知らせが届かずに期限切れになりうる）。
3. 人ごとの口を使うなら、`ROUTINE_FIRE_PORTS` を入れます。入れるまでは、みな既定の口で起動します。
