---
name: local-ci
description: 一番上に local-ci.json のあるリポジトリで、git push の前に手元の検査を流して記録を残すとき、または「手元の検査の記録が無い」と push を断られたときに使う。local-ci.json が無ければ使わない。
---

# 手元の検査を流して、記録を残す

CI と同じ検査を手元で流し、commit ごとに結果を残します。CI の答えと比べるための記録なので、落ちた検査があっても push できます。

1. 変更を commit します。commit していない変更があると、結果は「数えない」になります。
2. clone の中で流します。何分もかかることがあるので、裏で流します。

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/run.mjs"
   ```

3. 落ちた検査があれば、直して commit し、2 からやり直します。手元の環境のせいで落ちるものは、そのまま push してかまいません（食い違いも、比べる材料になります）。
4. commit とは別のコマンドで push します。`git commit && git push` のようにつなげると、新しい commit の記録がまだ無いので断られます（`git pull && git push` も同じ。`gh stack sync` は、`gh stack rebase`・検査・`gh stack push` に分けます）。
