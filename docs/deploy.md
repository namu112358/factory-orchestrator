# 配る（GitHub Actions。Issue #322）

Worker を配るのは、GitHub Actions のワークフロー `.github/workflows/deploy.yml`（Deploy）です。だれが配っても、同じ設定の値で配るためです。配り方は 2 つです。

- 手の配り: 人が起動し、承認を 2 度待ちます。マイグレーションを当てるのは、この配りだけです（下の「起動する」）。
- 自動の配り: main への push（マージ）で動き、当てていないマイグレーションが無いときだけ配ります（下の「自動で配る」）。

- 本物の値（アカウントの ID・Worker と D1 とキューの名前・D1 の ID・URL・リポジトリの名前）は、リポジトリのファイルに書きません。配る対象ごとの GitHub の環境（Environment）の Secrets・Variables に置きます。
- ワークフローは、`scripts/render-wrangler-config.ts` で、リポジトリの `wrangler.jsonc` に環境の値を差し込んだ設定のファイル（`wrangler.deploy.local.jsonc`。commit しない）を作り、それで配ります。値が欠けている・形が違う・`wrangler.jsonc` の仮の値のままなら、作らずに止まります。
- Worker の秘密の値（`GITHUB_WEBHOOK_SECRET` など）は、ワークフローでは入れません。今までどおり人が `wrangler secret put` で入れます。配りは秘密の値を消しません。
- エージェントはワークフローを起動しません（自動の配りは、マージで GitHub が起動します）。

この文書の名前と値は、どれも作り物です。

## 流れ

| ジョブ     | すること                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `estimate` | 承認を待つ → 設定のファイルを作る → `wrangler secret list` で Worker の秘密の値の名前を読み、必ず要るもの（`src/core/env-names.ts` の `required`）が欠けていれば止める（名前だけを読み、まとめに出す。機能を使うときだけ要るものは、欠けた名前を出すだけ）→ `wrangler d1 migrations list --remote` で当てていないマイグレーションを出す → あれば、`queries/table-row-counts.sql` で表の行数を読み、`scripts/estimate-d1-writes.ts` で書き込みの行数を見積もってジョブのまとめに出す。上限を超えた（終わりの値 2）・誤り（1）なら失敗にして止める |
| `deploy`   | `estimate` が通った後に、もう一度承認を待つ → 当てていないマイグレーションがあれば `wrangler d1 migrations apply --remote` で先に当てる → `wrangler deploy --keep-vars --var GIT_SHA:<短い SHA>` で配る → `GET /health` の `version` が配った commit の短い SHA と合うことを確かめる（10 秒おきに 6 回まで）                                                                                                                                                                                                                                     |

どちらのジョブも、起動のときに選んだ環境を使います。環境の必須のレビュアーを置くと、ジョブごとに人の承認を待ちます。`estimate` のまとめ（見積もり）を見てから、`deploy` を承認します。

## 環境を作る（初めの 1 度。リポジトリの持ち主）

配る対象（Worker）ごとに、GitHub の環境を 1 つ作ります。Worker は、見るリポジトリごとに 1 つです（[repositories.md](repositories.md)）。

1. リポジトリの Settings → Environments → New environment で、環境を作ります。名前は Worker を見分けられるもの（例: `worker-main`・`worker-second`）にします。起動のときに、この名前を選びます。
2. **Required reviewers** に、配ってよい人を置きます。配ってよい人は、ここで絞ります。「Prevent self-review」を付けると、起動した人と別の人の承認が要ります。
3. **Deployment branches and tags** を「Selected branches and tags」にし、元のブランチ（`main`）だけを足します。ほかのブランチから配れなくなります。
4. 下の Secrets と Variables を、その環境に置きます（リポジトリの Secrets・Variables ではなく、環境のもの）。

### 環境の Secrets

本物の値は、ログで伏せるために Secrets に置きます（Variables の値は、ステップの頭のログにそのまま出るため。公開のリポジトリの Actions のログは、だれでも読めます）。

**どれもリポジトリの Secrets・Variables には置きません（環境にだけ置く）。** `target` は、画面からの起動では今ある環境から選びますが、API（`gh workflow run -f target=...`）からはどんな名前でも渡せます。無い環境の名前を渡すと、GitHub は保護の決まりの無い環境をその名前で作り、承認を待たずにジョブを動かします。そのとき値がリポジトリにあると、それで配ってしまいます。環境にだけ置けば、値が欠けて「配りの設定のファイルを作る」で止まります。

| 名前                           | 値                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`         | 配りに使う Cloudflare の API トークン。権限は Workers Scripts の編集・D1 の編集・Queues の編集（キューの受け手を付けるため）・Account Settings の読み |
| `CLOUDFLARE_ACCOUNT_ID`        | Cloudflare のアカウントの ID（小文字の 16 進で 32 文字）                                                                                              |
| `WORKER_NAME`                  | Worker の名前                                                                                                                                         |
| `D1_DATABASE_NAME`             | D1 の名前（共有の D1。どの環境も同じ値）                                                                                                              |
| `D1_DATABASE_ID`               | D1 の ID（UUID。どの環境も同じ値）                                                                                                                    |
| `QUEUE_PREFIX`                 | キューの名前の頭。キューは `<頭>-fire`・`<頭>-github-sync`・`<頭>-slack`・`<頭>-axiom` になる（終わりは変えない。受け手は終わりで見分ける）           |
| `WORKER_VAR_ROUTINE_FIRE_URL`  | `vars.ROUTINE_FIRE_URL`（Routine の起動の URL）                                                                                                       |
| `WORKER_VAR_WORKER_PUBLIC_URL` | `vars.WORKER_PUBLIC_URL`（この Worker の URL。配った後の `/health` もここを読む）                                                                     |
| `WORKER_VAR_GITHUB_REPOSITORY` | `vars.GITHUB_REPOSITORY`（見るリポジトリ。`owner/name`）                                                                                              |

### 環境の Variables

| 名前                           | 値                                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `WORKER_VAR_DIRECTOR_MODE`     | `vars.DIRECTOR_MODE`。`live` か `shadow`（要る。無いと止まる。入れたばかりのリポジトリは `shadow`） |
| `WORKER_VAR_ROUTINE_FIRE_BETA` | 任意。`vars.ROUTINE_FIRE_BETA`。無ければ `wrangler.jsonc` の値                                      |
| `WORKER_VAR_GITHUB_API_URL`    | 任意。`vars.GITHUB_API_URL`。無ければ `wrangler.jsonc` の値                                         |
| `AUTO_DEPLOY`                  | 自動の配りの環境にだけ `true` を置く（下の「自動で配る」）。手の配りの環境には置かない              |

- `WORKER_VAR_<名前>` は、`wrangler.jsonc` の `vars` の `<名前>` に入ります（GitHub の Secrets・Variables は `GITHUB_` で始められないので、頭を付けています）。`wrangler.jsonc` の `vars` に無い名前を置くと、書き間違いとして止まります。
- `wrangler.jsonc` の `vars` に名前を足したときは、その値を環境に置き、`.github/workflows/deploy-worker.yml` の「配りの設定のファイルを作る」の `env` と、`scripts/render-wrangler-config.ts`（渡さなくてよい値なら `OPTIONAL_VARS`）を合わせて直します。
- `ROUTINE_FIRE_BETA` を空にする（beta のヘッダを付けない）ことは、このワークフローではできません（空は「無い」と同じに読む）。要るときは `wrangler.jsonc` の値を直します。

### `vars` 以外の任意の設定と、ダッシュボードの変数

名前の設定（`ISSUE_BRANCH` など。[naming.md](naming.md)）・枠の設定（`WIP_LIMIT_*`。[routines.md](routines.md)）・指揮の設定（`PLAN_*`・`D1_WRITE_ROWS_PER_HOUR` など。[director.md](director.md)）は、`wrangler.jsonc` に書かない任意の値です。今までどおり、Cloudflare のダッシュボードで Worker の変数として置きます。

ワークフローは `wrangler deploy --keep-vars` で配るので、ダッシュボードで足した変数は配りで消えません。ただし、`wrangler.jsonc` の `vars` にある名前（`DIRECTOR_MODE` など）は、配るたびに環境の値で上書きされます。これらはダッシュボードで変えず、環境の Secrets・Variables を変えて配り直します。

### 秘密の値

Worker の秘密の値は、今までどおり人が入れます。設定のファイルは、手元で同じ道具で作れます（値は手元の環境変数で渡し、シェルの履歴に残さない）。

```bash
node --experimental-strip-types scripts/render-wrangler-config.ts --out wrangler.deploy.local.jsonc
npx wrangler secret put GITHUB_WEBHOOK_SECRET -c wrangler.deploy.local.jsonc
```

`wrangler.jsonc` の `secrets.required` の 6 つが Worker に無いと、`wrangler deploy` が止まります。ワークフローは、その前の `estimate` で名前を確かめ、マイグレーションを当てる前に止めます（`scripts/check-worker-secrets.ts`）。初めて配る Worker は、先に秘密の値を入れます（Worker が無いと、名前の一覧を読めずに止まります）。機能を使うときだけ要るもの（Slack・Axiom など）は、欠けていても止めず、名前をまとめに出すだけです。ダッシュボードで変数（平文）として置いた名前は `wrangler secret list` に出ないので、無いと出ても置いてあることがあります。Worker が読めているかは `GET /state` の `missingEnv` で確かめます。

## 起動する

1. リポジトリの Actions → Deploy → Run workflow を開きます。
2. ブランチは `main`（配る commit は、そのブランチの先頭）を選びます。
3. `target` で、配る対象の環境を選びます。
4. `d1_writes_remaining` に、D1 の今日の書き込みの残り（100,000 行から、Cloudflare のダッシュボードの D1 で見る今日の書き込みを引いた値）を入れます。当てていないマイグレーションが無いときは空でかまいません。空のときは、1 日の上限（100,000 行）と比べます。
5. `estimate` の承認を求められたら、承認します。
6. `estimate` のまとめ（Summary）で、当てていないマイグレーションと見積もりを読みます。下の「マイグレーションの順」に合うことも確かめます。
7. `deploy` の承認を求められたら、承認します。止めるときは Reject します（何も当てず、配りません）。
8. `deploy` のまとめで、`/health` の `version` が合ったこと・`mode` が思ったとおり（`live`・`shadow`）なことを確かめます。

### マイグレーションの順

ワークフローは、いつも **先に当て、その後で Worker を配り**ます。

- マイグレーションのファイルの頭に「Worker を先に配り、その後で当てる」と書いてあるもの（`0019_runs.sql` など。README の「D1 の表を作る」）は、このワークフローでは当てません。`estimate` のまとめにそのファイルが出たら、`deploy` を Reject し、ファイルの頭の手順に従って人が当てます。
- 当てる前後に人が流す問い合わせがあるもの（`0025_repository.sql` の確かめと埋め直し。[repositories.md](repositories.md)）も、そのファイルの手順に従います。
- D1 は Worker の間で共有です。ある環境で当てると、ほかの Worker は古い版のまま新しい表を使うことになります。当てた後は、D1 を使うすべての Worker を続けて配ります（どの環境で起動しても、当てたものは飛ばされます）。

## 自動で配る（マイグレーションが無いとき）

人の目が要るのは、マイグレーションのほうです。戻せず、共有の D1 の 1 日の書き込みの上限を食います。Worker だけの配りは、元に戻す PR（revert）をマージすれば、それも自動で配られて戻ります。そこで、マイグレーションが無い配りは承認を待たずに配ります。

- main への push ごとに、リポジトリの変数 `AUTO_DEPLOY_ENVIRONMENTS` に並べた環境へ、それぞれ配ります。変数が無ければ動きません。
- 秘密の値の名前と、当てていないマイグレーションの確かめは、手の配りと同じです。自動の配りは、マイグレーションを当てません。
- 当てていないマイグレーションがあれば配りません。名前は、まとめと注意の印（warning）に出ます。ワークフローは成功で終わるので、`/health` の `version` と main の先頭を見比べて気づきます。手の配りで当てて配ります。
- 手と自動の配りは 1 列に並びます。手の配りが承認を待っている間は、自動の配りも待ち、その後で main の先頭を配ります。待っている間に次の push や起動が来たら、待っていたものは取り消され、新しいものだけが動きます（手の起動が取り消されたときは、起動し直します）。列は Worker をまたいで 1 つなので、マイグレーションを当てた後に Worker を続けて配るときは、前の起動が終わってから次を起動します。
- 自動の配りの環境には承認が無いので、main に入ったものは、だれがマージしても配られます。
- 自動の配りの環境には、環境の Variables に印 `AUTO_DEPLOY=true` を置きます。手の配りで印のある環境（または `AUTO_DEPLOY_ENVIRONMENTS` に並んだ環境）を選ぶと、最初の段で止まります（承認なしでマイグレーションを当てないため）。自動の配りは、印の無い環境には配りません。

入れ方（リポジトリの持ち主。Worker ごとに 1 度）:

1. Settings → Environments で、自動の配りの環境を作ります（名前の例: `worker-main-auto`）。Required reviewers は置きません。Deployment branches and tags は「Selected branches and tags」にし、`main` だけを足します。
2. その環境に、同じ Worker の手の配りの環境と同じ Secrets・Variables を置きます（上の「環境の Secrets」「環境の Variables」）。加えて、Variables に `AUTO_DEPLOY` = `true` を置きます。API トークンを替えるときは、両方の環境で替えます。
3. Settings → Secrets and variables → Actions → Variables で、リポジトリの変数 `AUTO_DEPLOY_ENVIRONMENTS` に、自動の配りの環境の名前を JSON の配列で置きます（例: `["worker-main-auto"]`。Worker が複数なら並べる）。止めるときは、変数を消します（環境が残っても、印があるので手の配りでは選べません）。

## 止まったとき

| 止まった所                         | 見方                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 承認を待ったまま                   | 環境の Required reviewers の人が、Actions の画面で承認する。承認されないまま 30 日たつと、ジョブは取り消される                                                                                                                                                                                |
| 配りの設定のファイルを作る         | ログに、欠けた・形が違う値の **名前** が並ぶ（値は出さない）。環境の Secrets・Variables を直して、起動し直す                                                                                                                                                                                  |
| Worker の秘密の値の名前を確かめる  | まとめに、欠けている必ず要る秘密の値の **名前** が出る（値は読まない）。上の「秘密の値」の道具で `wrangler secret put` して、起動し直す。一覧を読めなかったときは、ログで API トークンの権限（Workers Scripts の読み）と、Worker があるか（初めて配る Worker は、先に秘密の値を入れる）を見る |
| 当てていないマイグレーションを出す | API トークンの権限・D1 の名前と ID を見る                                                                                                                                                                                                                                                     |
| 見積もり（終わりの値 1）           | 「行数が渡されていない表がある」なら、`queries/table-row-counts.sql` に、見積もるファイルが作り直す・索引を作る・UPDATE・DELETE する表を足す PR を作る（見本は見積もるファイルに合わせて並べ直す。`scripts/estimate-d1-writes.ts` の頭の説明。Issue #299）                                    |
| 見積もり（終わりの値 2）           | 1 日の残りを超える。ファイルを分ける PR を作り、日をまたいで（0 時 UTC の後に）配り直す                                                                                                                                                                                                       |
| マイグレーションを当てる           | 途中で止まったときは、そのファイルの頭と [repositories.md](repositories.md) の「0025 が途中で止まったとき」の考え方で、`d1_migrations` の表と表の形を見る。Worker はまだ配っていない                                                                                                          |
| 配る                               | wrangler の誤りを読む。秘密の値が足りない（`secrets.required`）・キューが無い（`npx wrangler queues create <頭>-fire` などで先に作る）・トークンの権限が足りない                                                                                                                              |
| `/health` の `version` が合わない  | 6 回読んでも合わなかった。`WORKER_VAR_WORKER_PUBLIC_URL` がこの Worker の URL か・別の Worker に向いていないかを見る。手元で `curl <URL>/health` を読み、`version` が古いままなら、Cloudflare のダッシュボードで Worker の配りの履歴を見る。配りは済んでいるので、起動し直してよい            |

ログには、本物の値を出しません（Secrets は GitHub が `***` に伏せる。wrangler の出す URL は `<URL>` に替える）。ジョブのまとめにも、ファイルの名前・表の名前・行数・commit の短い SHA・`mode` だけを出します。

## 戻す

自動の配りで入った変更は、元に戻す PR（revert）をマージして戻します。それも自動で配られます。

手の配りでは、前の commit を選んで起動し直します（Run workflow のブランチの代わりに、前の版のタグやブランチを選ぶ。環境の Deployment branches に足してある必要がある）。ワークフローは選んだ ref にあるファイルで動くので、`deploy.yml` と `scripts/render-wrangler-config.ts` が入る前（Issue #322 の前）の commit には、この形では戻せません。その版へ戻すときは、手元で設定のファイルを作り（上の「秘密の値」と同じ道具）、人が `npx wrangler deploy -c wrangler.deploy.local.jsonc --keep-vars --var GIT_SHA:<短い SHA>` で配ります。マイグレーションは戻しません（当てたものは当てたまま）。動き方だけを戻すとき（`live` → `shadow`）は、環境の Variables の `WORKER_VAR_DIRECTOR_MODE` を `shadow` に替えて配り直します（[runbook-live.md](runbook-live.md) の「止め方」）。
