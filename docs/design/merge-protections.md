# マージの決まりを Factory で判定する

マージの決まりは `.mergify.yml` の `merge_protections` に書いたまま、Mergify の無いリポジトリや、ほかの列のツール（Trunk・GitHub の merge queue）でも同じ決まりを使えるようにします（Issue #1167）。

## 決めたこと

- **決まりは `.mergify.yml` に置く**。独自の書き方を作ると、Mergify と並べて使う間、同じ決まりを 2 か所に書くことになる。Merge Mode（人の承認がいるかの判定）は、決まりの中身ではなく、`check-success` で読む 1 つのチェックとして扱う。
- **既定のブランチの設定だけを読む**。Mergify と同じ。
- **判定できないものは通さない**。知らない属性・Python と JavaScript で意味の違いうる正規表現・チームの名前などは「判定できない」とし、否定しても真にしない。
- **GitHub Actions から出す答えは、チェックでなく commit status にする**。Actions のトークンで作ったチェックは、同じ commit のほかのワークフローの組に入ることがあり、そのワークフローがもう一度動くと、必須チェックとして数えられない（[GitHub の説明](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)）。試しのリポジトリで、成功のチェックが付いているのにマージできないことを確かめた。
- **自分で列に入れる PR（Trunk Auto Merge）は、`auto_merge_conditions` で決める**。決まりをすべて満たし、この条件にも合う PR が当たる。答えはチェックの中身に出し、設定 `TRUNK_AUTO_MERGE` を入れたリポジトリでは、列に入れる（[worker.md](worker.md) の「自分で列に入れる」）。Mergify が列に入れる前に見る `queue_conditions` は読まないので、移すときは、そこにだけある条件を `merge_protections` か `auto_merge_conditions` に写す。draft は、書いていなくても入れない（Mergify の列と同じ）。この条件を読めない設定（`false` など。Mergify も断る）は、設定全体を読めないとみなす。そうする PR は「変えた後の設定を読める」の決まりで止まる。
- **列は作らない**。`queue_rules` は読まない。列のツールが作る試しの PR には、決まりを当てない（元の PR が通っている）。

## Mergify と違うところ

- 当たる決まりの無い PR は、commit status では neutral でなく success にする（neutral が無い）。App のチェックは、Mergify と同じ neutral にする。
- 当たる決まりが 1 つも無い PR は、`auto_merge_conditions` に合っても列に入れない。Mergify は列に入れ、`queue_conditions` で決める。Factory はそれを読まないので、確かめるものが無いまま入れないようにした。すべての PR に当てる決まりは `if: true` と書く。
- `queue-position` は、いつも列にいない（`-1`）とみなす。列にいる間に外す条件も当て続けるので、厳しい側になる。
- 本文の `Depends-On`・`Merge-After` は判定できないので、書いてあれば止める。
- 同じ名前のジョブが、別々のワークフローか別々の出来事（`pull_request`・`workflow_dispatch` など）にあり、最新の結果が食い違えば、「判定できない」とする。Mergify がすべての成功を求めるのは ruleset の必須チェックだけで、ほかは新しいほうだけを読む。Factory の答えを必須チェックにすると、元のジョブは ruleset に載らないので、別のワークフローに同じ名前のジョブを足して失敗を隠せないようにした。片方が走っている間も「判定できない」になり、終わってそろえば通る。
- 名前が `@` で始まるチェックは、App の付いた名前と見分けられないので、それに左右される条件は判定できない。
- App のレビューは Approve に数えない。
- 変えたファイルを読み切れない PR（3,000 件を超えるもの）は、当たる規則が無くても止める。設定を変えたかを確かめられないため。
- `not:` で囲んだ条件は、走っているチェックを待つだけのときも、待ちでなく失敗と出す（通さないのは同じ）。

## 人の名義の PR が入らないリポジトリの見分け方

人の名義で止まった PR を持ち主に知らせるため（Issue #1999）、作者が人だから入らない PR かを、既定のブランチの `merge_protections` から判定します（`src/github/core/human-pull.ts`）。

- **リポジトリごとの設定は足しません。** 決まりを変えたときに設定を直し忘れると、入れる PR を「進めない」と出すか、止まった PR を見落とすためです。
- **当たるのは、今の作者では満たせない決まりがあり、作者だけを PR を作る bot に替えれば無くなる PR だけです。** ほかの決まりでも止まる PR は、作り直しても進まないためです。
- 見るのは、作者・ブランチ・向き先のように、開いている間に変わらないものだけです。チェックやラベルに左右される決まりは数えません。
- GitHub の ruleset など、`.mergify.yml` の外の決まりで人の PR を止めているリポジトリは見分けられません。
