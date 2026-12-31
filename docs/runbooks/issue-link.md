# Issue の結びの検査を、リポジトリに入れる

PR が、目的と受入条件のある、Epic でない Issue に、ちょうど 1 つ結ばれていなければマージさせない検査（`issue-link`）を、ほかのリポジトリにも入れる手順です。オーケストレーターを入れていないリポジトリでも使えます。

## 通る結び方

1 つの PR に 2 つ以上の目的が入ると、レビューも、戻すことも難しくなるので、結ぶ Issue を 1 つに限ります。Epic は、ラベル `type:epic` で見分けます。

| 結ぶ行                             | 結果                                                         |
| ---------------------------------- | ------------------------------------------------------------ |
| 子の Issue 1 つ（Epic と並べても） | 通る                                                         |
| Epic だけ                          | 落ちる。この PR で進める子の Issue に結ぶ                    |
| Epic でない Issue が 2 つ以上      | 落ちる。PR を分けるか、関係するだけの Issue は文の中で触れる |

結ぶ行の中の番号は、区切りや説明の文に関わらず、すべて数えます。PR の番号と、見つからない番号は、数えません。「目的」の見出しの数は見ません（リファインメントの後の本文には元の本文が残り、見出しが 2 つになるのがふつうのため）。

## 入れる

1. **検査を置く**: `.github/workflows/issue-link.yml` を足します。`<SHA>` は、このリポジトリの版（Release）の commit です。ジョブの名前は `issue-link` のままにします（必須の条件が、この名前で読む）。

   ```yaml
   name: Issue link
   on:
     pull_request:
       types: [opened, synchronize, reopened, edited]
   permissions: {}
   jobs:
     issue-link:
       name: issue-link
       if: ${{ github.event.pull_request.user.login != 'mergify[bot]' }}
       runs-on: ubuntu-latest
       timeout-minutes: 5
       permissions:
         issues: read
         pull-requests: read
       steps:
         - uses: namu112358/factory-orchestrator/.github/actions/issue-link@<SHA>
   ```

2. **ひな形を写す**: `.github/ISSUE_TEMPLATE/task.md` を写し、PR のひな形の終わりに `Closes #` の行を足します。
3. **AI に伝える**: そのリポジトリの `AGENTS.md` に、次の 1 行を足します。

   > 仕事は、目的と受入条件を書いた Issue から始め、決めたことを Issue のコメントに残す。人と進めるセッションでは、作り始める前に、疑問が無くなるまで人に質問する。手順: https://github.com/namu112358/factory-orchestrator/blob/main/docs/jobs/record.md

4. **開いている PR を結ぶ**: 必須にする前に、開いている PR の本文に結びの行を足し（2 つ以上の Issue に結んだ PR は 1 つに減らし）、検査が通ることを見ます。先に必須にすると、検査の付いていない PR が止まります。
5. **必須にする（管理者）**: Mergify を使うリポジトリは、`.mergify.yml` の列の条件と `merge_protections` に `check-success=@github-actions/issue-link` を足します。版の PR（`GITHUB_TOKEN` で作るので、人が実行を承認しない限りワークフローが動かない）と列の試しの PR（検査を流さない）にはチェックが付かないので、その 2 つに当たる条件には足しません。使わないリポジトリは、Settings → Rules → Rulesets の、既定のブランチの規則の「Require status checks to pass」に `issue-link`（GitHub Actions）を足します。ruleset で必須にすると、`GITHUB_TOKEN` で作る版の PR（release-please）は、人が実行を承認しない限りワークフローが動かず、チェックが付かないまま止まります。版の PR を GitHub App のトークンで作る形にしてから必須にします。
6. **番人にする**: 検査のワークフローを `CODEOWNERS` に入れます。PR の側の版で動くので、入れないと、PR の中で検査を外せます。
