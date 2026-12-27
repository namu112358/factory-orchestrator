# マージの決まりを Factory で判定する

マージの決まりは `.mergify.yml` の `merge_protections` に書いたまま、Mergify の無いリポジトリや、ほかの列のツール（Trunk・GitHub の merge queue）でも同じ決まりを使えるようにします（Issue #1167）。

## 決めたこと

- **決まりは `.mergify.yml` に置く**。独自の書き方を作ると、Mergify と並べて使う間、同じ決まりを 2 か所に書くことになる。Merge Mode（人の承認がいるかの判定）は、決まりの中身ではなく、`check-success` で読む 1 つのチェックとして扱う。
- **既定のブランチの設定だけを読む**。Mergify と同じ。
- **判定できないものは通さない**。知らない属性・Python と JavaScript で意味の違いうる正規表現・チームの名前などは「判定できない」とし、否定しても真にしない。
- **GitHub Actions から出す答えは、チェックでなく commit status にする**。Actions のトークンで作ったチェックは、同じ commit のほかのワークフローの組に入ることがあり、そのワークフローがもう一度動くと、必須チェックとして数えられない（[GitHub の説明](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)）。試しのリポジトリで、成功のチェックが付いているのにマージできないことを確かめた。
- **列は作らない**。`queue_rules`・`auto_merge_conditions` は読まない。列のツールが作る試しの PR には、決まりを当てない（元の PR が通っている）。

## Mergify と違うところ

- 当たる決まりの無い PR は、neutral でなく success にする（commit status に neutral が無い）。
- `queue-position` は、いつも列にいない（`-1`）とみなす。列にいる間に外す条件も当て続けるので、厳しい側になる。
- 本文の `Depends-On`・`Merge-After` は判定できないので、書いてあれば止める。
- 必須チェックを、ワークフローごとに見分けない。同じ App の同じ名前のチェックは、いちばん新しいものだけを読む。別のワークフローに同じ名前のジョブがあると、両方の成功を求める Mergify より緩い。必須にするジョブの名前は、リポジトリの中で 1 つにする。
- 名前が `@` で始まるチェックは、App の付いた名前と見分けられないので、それに左右される条件は判定できない。
- App のレビューは Approve に数えない。
- 変えたファイルを読み切れない PR（3,000 件を超えるもの）は、当たる規則が無くても止める。設定を変えたかを確かめられないため。
- `not:` で囲んだ条件は、走っているチェックを待つだけのときも、待ちでなく失敗と出す（通さないのは同じ）。
