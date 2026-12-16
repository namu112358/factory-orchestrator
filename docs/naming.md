# 名前の設定（Issue #121）

PR のブランチから Issue を引く形・係の Routine が PR を作るアカウント・PR の向き先（元のブランチ）・CI のチェックの名前は、設定の値です（親の Issue #120 の A1・A4）。どれも秘密でない、任意の環境変数です。無い・空なら既定（設定を足す前の値）で動くので、今の動きは変わりません。

判定は `src/core/naming.ts`（core は環境変数を読まない。Worker の `src/naming.ts` が環境変数を読み、core の関数に引数で渡す）にあります。

## 設定の一覧

| 環境変数            | 既定                                               | 意味                                                                                                                                                 |
| ------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ISSUE_BRANCH`      | `claude/issue-{issue}`                             | PR のブランチの形。`{issue}`（Issue の番号）で終わり、任意で `{login}`（ログイン名）を 1 つ含む。「,」で区切って複数書ける（先に書いた形から当てる） |
| `ROUTINE_PR_AUTHOR` | `src/core/rules.ts` の `ROUTINE_PR_AUTHOR`         | 係の Routine が PR を作る GitHub のアカウントの login。`ISSUE_BRANCH` の先頭の形に `{login}` があれば、Routine に渡すブランチの名前にも入れる        |
| `BASE_BRANCH`       | `probe/setup`                                      | PR の向き先（元のブランチ）。`/claim` の答えの `base` で Routine に渡す                                                                              |
| `CI_CHECK_NAMES`    | `check`（`src/core/rules.ts` の `CI_CHECK_NAMES`） | CI のチェックの名前（「,」で区切って複数）。これらが失敗したときだけ、外の番から AI の番に戻す。毎時の突き合わせも、この名前のチェックの結論を読む   |

- 合わない値（`{issue}` で終わらない形・知らない `{…}`・ブランチの名前に使えない字・`{login}{issue}` のように区切りの無い形など）は使わずに既定にし、Worker の記録（`console.error`）に出します。形を複数書いて一部だけ合わないときは、合う形だけを使います。
- 値は `wrangler.jsonc` に書きません（このリポジトリは公開。本物のログイン名を書かない）。デプロイのときに、Cloudflare のダッシュボードの変数か `wrangler deploy --var 名前:値` で入れます。

## ブランチの形の読み方

- `{issue}` の後は、終わりか `-` か `/`（Issue 1 の形が `…issue-12` に当たらない）。`claude/issue-7-add-ingest` のような後ろの説明は、今までどおり読みます。
- 作り直しの末尾 `-r<n>`（例 `<ログイン名>/issue-12-r2`）は、Issue 12 の PR として読み、n を作り直しの回として PR の事実に残します。
- `{login}` は GitHub のログイン名の形（英数字とハイフン。ハイフンで始まらない・終わらない）だけに当たります。`a/b/issue-12` は当たりません。`claude` もログイン名の形なので、`{login}/issue-{issue}` にすると `claude/issue-12` も読みます。
- fork から出た PR は、どの形でも番を動かしません（今までどおり。`github_events.ignored` は `fork`）。

## PR の事実に残すもの

PR の事実（`src/core/pulls.ts` の `PullFact`。D1 の `github_events.fact`・受け箱の `director_inbox.pull` の JSON）に、ブランチの形から読んだものを足しました。

| 項目           | 中身                                                                         |
| -------------- | ---------------------------------------------------------------------------- |
| `branchLogin`  | ブランチの名前の `{login}` の部分（形に `{login}` が無い・引けないなら無い） |
| `branchRemake` | 作り直しの末尾 `-r<n>` の n（無ければ無い）                                  |

回を取った人（#120 の A2）と照らすために残します。今は読んで覚えるだけで、番の移りには使いません。表（`pull_requests`）の列は足していません（マイグレーションは要りません）。読むときは `json_extract(fact, '$.branchLogin')` です。

## Routine に渡すもの

`/claim` の答えに、次の 2 つを足しました（`docs/jobs/` の手順書が読む）。

| 項目     | 中身                                                                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `branch` | この Issue のブランチの名前。`ISSUE_BRANCH` の先頭の形に、Issue の番号と `ROUTINE_PR_AUTHOR` を入れたもの（既定は `claude/issue-<番号>`） |
| `base`   | PR の向き先（`BASE_BRANCH`）                                                                                                              |

実装（`implement.md`）は `branch` から始まる名前のブランチで、`base` に向けて PR を作ります。直す（`fix.md`）・レビューを起こし直す（`rereview.md`）は、`branch` の後が終わりか `-` か `/` の PR を探します。答えに無い（古い Worker）ときは、既定の値で動きます。

## Mergify と合わせる

Mergify の設定（`.mergify.yml`）は変数を読めません。設定を替えたら、`.mergify.yml` の `base=`・`head~=`・`author=`・`check-success=` も手で合わせます。テスト（`test/core/harden.test.ts`・`test/core/fix.test.ts`・`test/core/naming.test.ts`）は、既定の設定と `.mergify.yml` が合っているかを確かめます。
