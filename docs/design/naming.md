# 名前の設定（Issue #121）

PR のブランチから Issue を引く形・Routine が PR を作るアカウント・PR の向き先（元のブランチ）・CI のチェックの名前は、設定の値です（親の Issue #120 の A1・A4）。どれも秘密でない、任意の環境変数です。無い・空なら既定（設定を足す前の値）で動くので、今の動きは変わりません。

判定は `src/repository/core/naming.ts`（core は環境変数を読まない。Worker の `src/repository/naming.ts` が環境変数を読み、core の関数に引数で渡す）にあります。

## 設定の一覧

| 環境変数                    | 既定                                                                       | 意味                                                                                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ISSUE_BRANCH`              | `claude/issue-{issue}`                                                     | PR のブランチの形。`{issue}`（Issue の番号）で終わり、任意で `{login}`（ログイン名）を 1 つ含む。「,」で区切って複数書ける（先に書いた形から当てる）                     |
| `ROUTINE_PR_AUTHOR`         | `src/flow/core/rules.ts` の `ROUTINE_PR_AUTHOR`                            | Routine が PR を作る GitHub のアカウントの login（`[bot]` で終わってもよい）。Routine に渡すブランチの名前には使わない（Issue #125）                                     |
| `BASE_BRANCH`               | `main`                                                                     | PR の向き先（元のブランチ）。`/claim` の答えの `base` で Routine に渡す                                                                                                  |
| `CI_CHECK_NAMES`            | `check,pr-title`（`src/flow/core/rules.ts` の `CI_CHECK_NAMES`）           | CI のチェックの名前（「,」で区切って複数）。これらが失敗したときだけ、外の番から AI の番に戻す。毎時の突き合わせも、この名前のチェックの結論を読む                       |
| `REVIEW_CHECK`              | `pullfrog/pullfrog-approval`                                               | レビューの合否のチェック。`<付ける App の slug>/<チェックの名前>` か、レビュー役を使わない `none`（下の「レビュー役を替える・使わない」）                                |
| `REVIEW_MENTION`            | （無し）                                                                   | `true` なら、AI のセッションが PR のコメントでレビューを頼む（下の「draft のレビューを頼む」）。`REVIEW_CHECK` が Pullfrog の合否（既定）でなければ、`true` でも頼まない |
| `MERGE_QUEUE_CHECK`         | `Mergify Merge Queue`（`src/repository/core/merge-queue.ts` の `MERGIFY`） | マージの列のチェックの名前（Issue #270）か、列を使わない `none`（下の「マージの列を使わない」）。頭の commit にこの名前のチェックが無ければ、落ちた・外れたとは読まない  |
| `MERGE_QUEUE_FAILED_TITLES` | `Dequeued — checks failed`（同じ `MERGIFY`）                               | 列のチェックの題（`output.title`）のうち、「列のテストで落ちて外れた」と読む頭（「,」で区切って複数）。題がどれかで始まれば、直しの回を起動する。`none` のときは使わない |

- `{login}` を含む形だけを書いたときは、既定の形（`claude/issue-{issue}`）を後ろに足して読みます（回の持ち主が分からない Issue に渡すブランチを、設定の形でその Issue に戻せるように。Issue #125）。
- 合わない値（`{issue}` で終わらない形・知らない `{…}`・ブランチの名前に使えない字（形には `.` も使えない。Issue #125）・`{login}{issue}` のように区切りの無い形など）は使わずに既定にし、Worker の記録（`console.error`）に出します。形を複数書いて一部だけ合わないときは、合う形だけを使います。
- 値は `wrangler.jsonc` に書きません（このリポジトリは公開。本物のログイン名を書かない）。Worker の GitHub の環境に `WORKER_VAR_<名前>` で置きます（ログイン名を含む値は Secrets に置く。[deploy.md](../runbooks/deploy.md)）。
- このリポジトリの元のブランチは `main` です（2026-12-17 に `probe/setup` から移し、既定の値も `main` にしました。Epic #52）。このリポジトリの Worker には `BASE_BRANCH` を置かず、既定で動かします。`.mergify.yml` の `base=` と `.github/workflows/ci.yml` の `push` の `branches` は、既定の値に合わせます（`.mergify.yml` は `test/core/naming.test.ts` と `test/core/harden.test.ts` が、`ci.yml` は `test/core/naming.test.ts` が確かめます）。ほかの元のブランチを使うリポジトリでは、`BASE_BRANCH` を置き、そのリポジトリの Mergify の条件も合わせます。

## ブランチの形の読み方

- `{issue}` の後は、終わりか `-` か `/`（Issue 1 の形が `…issue-12` に当たらない）。`claude/issue-7-add-ingest` のような後ろの説明は、今までどおり読みます。
- 作り直しの末尾 `-r<n>`（例 `<ログイン名>/issue-12-r2`）は、Issue 12 の PR として読み、n を作り直しの回として PR の事実に残します。
- `{login}` は GitHub のログイン名の形（英数字とハイフン。ハイフンで始まらない・終わらない）だけに当たります。`a/b/issue-12` は当たりません。`claude` もログイン名の形なので、`{login}/issue-{issue}` にすると `claude/issue-12` も読みます。
- fork から出た PR は、どの形でも番を動かしません（今までどおり。`github_events.ignored` は `fork`）。

## レビュー役を替える・使わない

前は Pullfrog の名前をコードに直に書いていたので、Pullfrog を入れていないリポジトリでは、CI が通っても PR が Ready にならず、期限切れで人の番になりました。`REVIEW_CHECK` は、台帳の行の `settings` でリポジトリごとに変えられます。

- **書き損じは「使わない」にしません。** 合わない値は既定（Pullfrog）に戻します。黙ってレビューを飛ばすより、止まって気づけるほうにしました。
- **`none` は、`CI_CHECK_NAMES` のチェックがすべて付いて通れば Ready にします。** 後から付くジョブを待たずに通さないためです。付かない名前が 1 つでも残っていると期限切れになるので、`CI_CHECK_NAMES` もそのリポジトリの CI に合わせます。オーケストレーターはマージしないので、レビューの無い PR を入れてよいかは、人か、そのリポジトリのマージの条件が決めます。自動でマージする設定のリポジトリで `none` にすると、だれも読まずに入ります。人の「変更を求める」レビューは、`none` でも数えます。
- **「変更を求める」を権限に依らず数える書き手は、その App の bot（`<slug>[bot]`）です。** `github-actions/<ジョブの名前>` も書けますが、そのときは、そのリポジトリのどのワークフローが付けたレビューも数えます。
- マージの条件（このリポジトリなら `.mergify.yml` の `check-success=`）は別に持つので、手で合わせます。
- 指摘の件数の集計（D1 の `reviews` の件数・ビュー `review_rounds` の合否）は、Pullfrog の書式と名前だけを読みます。ほかのレビュー役では空です。

## draft のレビューを頼む

Pullfrog の「Include draft PRs」を切ったリポジトリでは、draft の PR にレビューが付きません。オーケストレーターは、レビューの合否が通ってから draft を Ready にするので、AI の PR は期限（4 時間）まで止まります。`REVIEW_MENTION` を `true` にすると、AI のセッションが `@pullfrog review` とコメントして頼みます（Issue #1646）。

- **書くのは Worker ではなく、作業中の AI のセッションです。** Pullfrog がメンションで動くのは、既定では triage 以上の権限のある人だけで、App の名義では動かない見込みです（Issue #1646 のコメント）。セッションの `gh` は人の名義で書きます。人のトークンを Worker に置く形は、作成・保管・更新が要るので選びませんでした。
- **引き受けるのは、CI の結果を待たずに頼むことです。** CI が落ちる commit もレビューされます。頼み忘れると期限まで止まり、`rereview` の回が受けます。
- **切ってあるかを自動で見分けません。** Pullfrog の設定を読むには、書き込める人の GitHub のトークンを Pullfrog に送ることになります。draft のレビューを切っていないリポジトリで `true` にすると、レビューが二重に走ります。
- **`next:human` の PR では頼みません。** Ready に進まないので、合否を待つ必要がありません。答え待ち（`state:needs-answer`）の PR でも頼みません。人の名義のコメントが、待っている答えと読まれるためです。

## マージの列を使わない

Mergify は、閉じて開き直した PR を列に戻さないので、オーケストレーターはその PR を人待ち `reopened` にします（[director.md](director.md) の Issue #225）。列の無いリポジトリでは戻る先が無く、人待ちにしても人がすることがありません。`MERGE_QUEUE_CHECK` を `none` にすると、列の落ちた・外れたも、開き直した時刻も読まず、チェックが通れば Approve 待ちにします。

- **チェックが無いことからは推しはかりません。** 列のチェックが付いていないのは、列が無いのか、Mergify がまだ動いていない・止まっているのかを見分けられません。取り違えると、止まった PR にだれも気づかないので、設定で決めます。
- `none` にする前に出た人待ち `reopened` は残ります。`state:needs-help` を外すと解けます。

## PR の事実に残すもの

PR の事実（`src/github/core/pulls.ts` の `PullFact`。D1 の `github_events.fact`・受け箱の `director_inbox.pull` の JSON）に、ブランチの形から読んだものを足しました。

| 項目           | 中身                                                                         |
| -------------- | ---------------------------------------------------------------------------- |
| `branchLogin`  | ブランチの名前の `{login}` の部分（形に `{login}` が無い・引けないなら無い） |
| `branchRemake` | 作り直しの末尾 `-r<n>` の n（無ければ無い）                                  |

回の持ち主（#120 の A2。`docs/design/routines.md`）と照らすために残します。今は読んで覚えるだけで、番の移りには使いません。表（`pull_requests`）の列は足していません（マイグレーションは要りません）。読むときは `json_extract(fact, '$.branchLogin')` です。

## Routine に渡すもの

`/claim` の答えに、次の 3 つを足しました（`docs/jobs/` の手順書が読む）。

| 項目     | 中身                                                                                                                                                                                                                                                                                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branch` | この Issue のブランチの名前。開いている PR があればその PR のブランチ、無ければ `ISSUE_BRANCH` の先頭の形に、Issue の番号と回の持ち主のログイン名を入れたもの（既定は `claude/issue-<番号>`。Issue #125。`docs/design/routines.md`）                                                                                                                                               |
| `base`   | PR の向き先（`BASE_BRANCH`）                                                                                                                                                                                                                                                                                                                                                       |
| `tools`  | CI のチェックの名前（`ci`。配列）と、レビュー役（`review`。合否のチェックの名前 `check` と、指摘を書く bot のログイン名 `bot` と、レビューを頼むコメントの文 `mention`。頼まないなら `null`。期限の後に起こし直す文 `rerun` は、`REVIEW_MENTION` によらず入る）と、マージの列（`queue`。チェックの名前 `check` と、列のテストで落ちた題の頭 `failed_titles`）。使わない役は `null` |

手順書はどのリポジトリの作業にも同じものが渡るので、ツールの名前を手順書に書かず、`tools` で渡します（`src/repository/core/naming.ts` の `claimTools`。Issue #936）。

実装（`implement.md`）は `branch` から始まる名前のブランチで、`base` に向けて PR を作ります。直す（`fix.md`）・レビューを起こし直す（`rereview.md`）は、`branch` と同じか、`branch` の後が `-` か `/` で続く PR を探します（直しの回では、`branch` が今ある PR のブランチそのものなので、`{login}` の形や作り直しの末尾 `-r<n>` の PR も見つかる）。答えに無い（古い Worker）ときは、既定の値で動きます。

先頭の形に `{login}` があるのに回の持ち主が分からないときは、`{login}` を含まない最初の形を使い、それも無ければ既定の形にします。できる名前は、どれも設定の形でその Issue に戻り、英数字と `_`・`-`・`/` だけです（`[bot]` を入れて名前を壊さない。`docs/jobs/fix.md` の確かめに通る）。開いている PR のブランチがこの字に収まらない（`.` を含むなど）ときは、PR のブランチの代わりに新しいブランチの名前を返します（手順書は、その名前の後が `-` か `/` の PR も探す）。

## Mergify と合わせる

Mergify の設定（`.mergify.yml`）は変数を読めません。設定を替えたら、`.mergify.yml` の `base=`・`head~=`・`author=`・`check-success=` も手で合わせます。テスト（`test/core/harden.test.ts`・`test/core/fix.test.ts`・`test/core/naming.test.ts`）は、既定の設定と `.mergify.yml` が合っているかを確かめます。
