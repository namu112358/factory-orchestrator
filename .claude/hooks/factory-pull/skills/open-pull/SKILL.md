---
name: open-pull
description: GitHub の PR を作るとき、または別のセッションが作った PR を同じブランチで続けるときに使う。環境変数 FACTORY_WORKER_URL があれば、gh pr create の代わりに、オーケストレーターの bot の名前で PR を作る。
---

# bot の名前で PR を作る

作者を bot にすると、頼んだ人が自分の頼んだ PR を Approve でき、費用も PR に結ばれます。

1. ブランチを push します。
2. 本文を、一時のディレクトリ（`echo "${TMPDIR:-/tmp}"` の中）のファイルに書きます。見出しと題の形は、そのリポジトリの決まりに合わせます。
3. clone の中で流します。積む PR では `--base <下の層のブランチ>` を足します。

   ```bash
   NODE_USE_ENV_PROXY=1 node "${CLAUDE_PLUGIN_ROOT}/scripts/open-pull.mjs" --title "<題>" --body-file "${TMPDIR:-/tmp}/<本文のファイル>"
   ```

4. 終了コードで分けます。
   - `0`: draft の PR ができました（同じブランチの PR が開いていれば、その番号）。だれが頼んだかが作者から分からなくなるので、`gh api user --jq .login` の人を担当者に足します。
   - `1`: 渡した値の誤りか、AI がその Issue を進めています。出た理由を読み、直して流し直します。直せないものは、`gh` でも作らず、頼んだ人に伝えます。
   - `3`: この環境かリポジトリでは bot の名前で作れません。出た案内のとおりに `gh` で作り、そのことと出た理由を頼んだ人に伝えます。
