# 配る（GitHub Actions）

Worker を配るのは、GitHub Actions のワークフロー `.github/workflows/deploy.yml`（Deploy）だけです。版（Release）を出すと動き（下の「いつ配るか」）、リポジトリの変数 `DEPLOY_ENVIRONMENTS` に並べた Worker へ、1 つずつ順に配ります。当てていないマイグレーションがあれば、先に当ててから配ります。データベースの変更は、持ち主が版の PR をマージする前に見ます（下の「データベースの変更を見る」）。配りの途中では、人の承認を待ちません。エージェントは Deploy を起動しません。例外は、本番を急いで止めるために、持ち主が Cloudflare の画面で前の版に戻すとき（下の「戻す」の Rollback）だけです。

この文書の名前と値は、どれも作り物です。

## いつ配るか

main への push では配りません。配るのは、版を出したときと、手で起動したとき（下の「起動する」）だけです。

1. main への push ごとに、`.github/workflows/release.yml`（Release）の release-please が、版の PR（題は `chore(main): release <版>`）を作り直します。版の PR には、前の版からの変更履歴（`CHANGELOG.md`）と、`package.json` の版の上げが入ります。
2. 版の PR では CI のジョブを流さず、Mergify も自分ではマージしません。画面に「Approve workflows to run」が出ても、押す必要はありません（押さなくても列に入ります）。**配ると決めるのは人**です。「配る前に見る変更」のコメント（先頭に DB の変更の一覧: 前の版から足されたマイグレーションごとの、入れた PR・どの表に何をするか・今あるデータが消えるか書き換わるか。SQL から機械が読むので、「分からない」と、一覧を作れなかったときは、ファイルを自分で見る。続けて、前の版からの大きい変更・守りを弱める変更・リスクが高い変更・重いが取り消せる変更・費用が増える変更の一覧と、畳んだ残りの全部。main への push のたびに `scripts/release-review.ts` が書き直す。PR ごとの「取り消し」の印は、1 本だけ main から取り消したときに衝突するかで、検査が通るかは示さない。「方針」の印は、承認済みの方針の範囲内と AI が判定して、区分の Approve を待たせなかった PR なので、範囲に収まっているかを見る）と変更履歴を読み（マージの前に聞いてほしかったものがあれば、その行の「止めるべきだった」を押すと、Issue の下書きが開く）、当てていないマイグレーション（`migrations/`）があれば中身を見てから（下の「データベースの変更を見る」）、持ち主が版の PR に `@mergifyio queue` とコメントします。Mergify が版の PR 用の列（`.mergify.yml` の `release`）に入れ、Socket が通っていればマージします。コメントできるのは持ち主だけです。版の PR は、先に列にいる PR より前に出ます（`priority_rules`）。main より遅れると列に入らず、入った後でも外れます。release-please は、変更履歴に載らない変更（書き直しや CI など）だけが入ったときも版の PR を作り直します（`release-please-config.json` の `always-update`）。作り直されると、待っていたコメントも Mergify が取り消すので、作り直された後にコメントし直します。main の ruleset は更新の制限で Mergify と迂回した管理者しか main を更新できないので、マージボタンで入れるには bypass が要ります。
3. マージした push で、release-please がタグと GitHub Release を作り、同じ実行の中で Deploy を呼びます（`GITHUB_TOKEN` で作った Release は、`release` の出来事でほかのワークフローを起こさないため）。

版の PR のマージでは、Issue は閉じません。閉じるのは、`Closes` で結んだ PR のマージです。release-please は、`Refs` で結んだだけの Issue（仕事が残っている）も `Closes` と区別せずに変更履歴の行に書くので、その語が GitHub の閉じる言葉（`closes`）だと、続きの実装が黙って止まります。release-please の Action は v5.0.3 から `refs` と書くので、それより前の版に下げません（`test/core/deploy-workflow.test.ts` が確かめます）。

版と変更履歴は、PR の題（squash の commit の題）から作ります。題は `<種類>(<scope>): <題>` にします。種類は `release-please-config.json` の `changelog-sections` に、scope は `release-scopes.json` にあるものだけで、PR の CI の `check` が確かめます。`feat`（版の 2 つ目の数を上げる）・`fix`・`perf`・`revert` が変更履歴に出て、scope が要ります。ほか（`docs`・`ci`・`chore` など）は出ず、scope を省けます。

Release の本文は、Release を作った後に、scope の機能ごと（`release-scopes.json` の順）に種類と変更の表へ組み直します（`scripts/release-notes.ts`）。括りはラベルでなく題から作ります（題は CI が確かめるので付け忘れが無い。GitHub の自動のリリースノートは行ごとに作った人の名前を出す）。`CHANGELOG.md` は release-please が書いたまま（種類の下に太字の scope）にします（版の PR を毎回書き換えるより壊れにくい）。組み直しに失敗しても、本文が release-please のままになるだけで、配りは止まりません。

### データベースの変更を見る

見るのは持ち主で、時は、版の PR に `@mergifyio queue` とコメントする前です（手で起動するときは、Run workflow を押す前）。その後は、止まらずに当たります。データベースの変更を含む PR は、PR のマージの前にも持ち主の Approve を待ちますが、本番に当たる前に見る機会は、ここが最後です。

1. 前の版から足されたファイルを出します。1 つも無ければ、ここで終わりです。

   ```bash
   git fetch origin main --tags
   git diff v0.0.0 origin/main -- migrations/ # v0.0.0 は、本番に配ってある版のタグ
   ```

2. ファイルの中身が思ったとおりかを見ます。集計の定義（ビュー）の作り直しなら、同じファイルの中で作り直していて、どの数字が変わるかも見ます。
3. ファイルの頭の説明が、下の「マイグレーションの順」に合うかを見ます。合わないものがあれば、マージも起動もせず、先にその手順に従って人が当てます。
4. 当てたくないものがあれば、マージも起動もせず、先に戻す PR か直しの PR を `main` に入れます（`main` に残っている間は、後の版の配りで当たるため）。

書き込みの行数は、ここでは見なくて構いません。配りの `estimate` が見積もり、1 日の残りを超えれば、当てずに止まります。

## 置き場

Worker の値は、**Worker ごとの GitHub の環境（Environment）1 つ**に置きます。Cloudflare には手で置きません（配りが入れます）。

| 置き場                                          | 置くもの                                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Worker の環境の **Secrets**                     | 下の「配りの値」と、Worker の秘密の値 `WORKER_SECRET_<名前>`・ID や URL の入る変数 `WORKER_VAR_<名前>`（下の規則）       |
| Worker の環境の **Variables**（または Secrets） | ほかの Worker の変数 `WORKER_VAR_<名前>`                                                                                 |
| 承認の環境 `deploy-approval`                    | Variables の印 `DEPLOY_APPROVAL` = `true` だけ（必須のレビュアーは任意。下の「初めて入れる」の 2）。値は置きません       |
| リポジトリの Variables                          | `DEPLOY_ENVIRONMENTS`: 配る Worker の環境の名前の JSON の配列（例: `["factory-example-owner", "factory-second-owner"]`） |

置き場の規則は 2 つです。Variables の値は、ステップの頭の公開のログにそのまま出て、伏せられないためです。

1. `WORKER_SECRET_` と、表で `hidden` の `WORKER_VAR_`（ID・URL の入る変数）は Secrets に置く。Variables にあれば配りが止まる。止まったときは、値はもう公開のログに出ているので、漏れたものとして扱う。
2. ほかの `WORKER_VAR_` は Variables に置く（Secrets に置いても通る）。

名前ごとの置き場は、配りのまとめ（`estimate`）の「置き場の一覧」に毎回出ます（表から作る。値の誤りで止まったときも出る）。

- `<名前>` に使える名前と、秘密の値か変数か・`hidden` か・要るか・用途は、`src/repository/core/env-names.ts` の表 1 か所にあります。表に無い名前・頭の違う名前（秘密の値を `WORKER_VAR_` に置いたなど）は、配る前に止まります。GitHub の名前は `GITHUB_` で始められないので、頭を付けています。
- 入・切の値は、どれも `true` か `false` で書きます。ほかの値（`1` など）は止まります。
- Worker ごとに要るもの: 秘密の値は `wrangler.jsonc` の `secrets.required` の 4 つ、変数は、GitHub App を入れたリポジトリを台帳で指すなら `WORKER_VAR_GITHUB_APP_ID`、環境の値で指すなら `WORKER_VAR_GITHUB_REPOSITORY`、App を管理画面から作るなら `WORKER_VAR_GITHUB_ACCOUNT`（[console.md](console.md) の 8）です。どちらの形にするかと、台帳の形で置かない値は [setup.md](setup.md) の「見るリポジトリの指し方」にあります。ほかは、使う機能のものだけ置きます。
- `WORKER_VAR_DIRECTOR_MODE` は、無ければ `shadow`（書き込まない側）です。`live` にするときだけ置きます。
- 環境の値で指すリポジトリで、既定の口（登録の無い人の Issue を起動する Routine）を使うときだけ、`WORKER_VAR_ROUTINE_FIRE_URL` と `WORKER_SECRET_ROUTINE_FIRE_TOKEN` を 2 つとも置きます。どちらも無ければ、登録の無い人の Issue は起動せずに人の番にします（[routines.md](../design/routines.md)）。片方だけなら、配る前に止まります。
- 人ごとの起動の口（`ROUTINE_FIRE_PORTS_<ログイン名>`）だけは、名前にログイン名が入るので、Secrets の `ROUTINE_FIRE_PORTS_BY_LOGIN` に、ログイン名を鍵にした JSON でまとめて置きます（配りが人ごとに分けて入れる。[routines.md](../design/routines.md) の「口を登録する手順」）。台帳のリポジトリの口には `repository` が要ります（[setup.md](setup.md) の「見るリポジトリの指し方」）。
- リポジトリ全体の Secrets には置きません。Routine が作るブランチのワークフローからも読めるためです。環境の Secrets は、環境の Deployment branches（main だけ）からしか読めません。
- 全 Worker で同じ値（API トークン・アカウント・D1）も、環境ごとに置きます（環境は値を引き継がない）。環境ごとに別の Cloudflare アカウントの値を置けば、アカウントを分けて配れます（下の「別の Cloudflare アカウントに配る」）。手元の一時ファイルから `gh secret set -f <ファイル> --env <環境>` で一度に入れられます（入れた後はファイルを消す）。

### 配りの値（Secrets）

| 名前                    | 値                                                                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | 配りに使う Cloudflare の API トークン。権限は Workers Scripts の編集・D1 の編集・Queues の編集（キューの受け手を付けるため）・Account Settings の読み・Tag の編集（タグを付けるため。無くても配れる） |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウントの ID（小文字の 16 進で 32 文字）                                                                                                                                              |
| `WORKER_NAME`           | Worker の名前。無ければ、環境の名前（下の「名前の決め方」）                                                                                                                                           |
| `D1_DATABASE_NAME`      | D1 の名前。無ければ、`factory-records`（下の「名前の決め方」）                                                                                                                                        |
| `D1_DATABASE_ID`        | D1 の ID（UUID）。無ければ、配りが Cloudflare の API から、上の名前と完全に同じ名前の D1 の ID を引く（無い・2 つ以上あるときは止まる）                                                               |
| `QUEUE_PREFIX`          | キューの名前の頭。無ければ、Worker の名前。キューは `<頭>-fire`・`<頭>-github-sync`・`<頭>-issue-label`・`<頭>-slack`（終わりは変えない。受け手は終わりで見分ける）                                   |

### 名前の決め方

この仕組みの物は `factory-` で始め、Cloudflare の画面と GitHub の環境の並びで、この仕組みの物と、どのアカウントの物かを見分けられるようにします。Worker は GitHub のアカウント（個人・組織）ごとに 1 つです（[repositories.md](../design/repositories.md) の「決めたこと」）。`<アカウント>` は、そのアカウントの名前を小文字にしたもの（例: `Example-Owner` なら `example-owner`）です。

| 物                           | 名前                                                                                                                                   | 範囲                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Worker（`WORKER_NAME`）      | `factory-<アカウント>`                                                                                                                 | GitHub のアカウントごと                                                   |
| キューの頭（`QUEUE_PREFIX`） | `factory-<アカウント>`（Worker の名前と同じ）                                                                                          | GitHub のアカウントごと                                                   |
| Worker の GitHub の環境      | `factory-<アカウント>`（Worker の名前と同じ）                                                                                          | GitHub のアカウントごと                                                   |
| D1（`D1_DATABASE_NAME`）     | `factory-records`                                                                                                                      | Cloudflare のアカウントに 1 つ                                            |
| Cloudflare のタグ            | `managed-by` は `factory-orchestrator`、`target-repository` は環境の値で指すリポジトリ（`owner/repo`。台帳で指す Worker には付かない） | `managed-by` は Worker・キュー・D1、`target-repository` は Worker・キュー |

- 環境の名前を `factory-<アカウント>`、D1 の名前を `factory-records` にすれば、`WORKER_NAME`・`QUEUE_PREFIX`・`D1_DATABASE_NAME`・`D1_DATABASE_ID`・`WORKER_VAR_WORKER_PUBLIC_URL` は置かなくて済みます（置いた値が先）。Worker の名前に使えない環境の名前（大文字・空白など）は、直さずに配る前に止まります。
- 前の決め方（見るリポジトリごとの名前）で配った Worker は、名前を替えずに使います。環境の名前を替えると、別の Worker が新しくでき、前の Worker は残ります（オーケストレーターの台帳も別）。環境の名前だけを替えるときは `WORKER_NAME` と `QUEUE_PREFIX` に前の名前を置きます。配りのまとめは、Worker の名前が環境の名前のときにそう出します。
- `factory-records`・`factory-shared` は、Worker の名前に使いません（共有の物の名前と重なる）。アカウントの名前がこれに当たるときは、別の短い名前にします。
- Worker の名前は URL（`https://factory-<アカウント>.<サブドメイン>.workers.dev`）に入り、Webhook と Routine の向け先になります。配った後は替えません。
- `WORKER_VAR_WORKER_PUBLIC_URL` が無ければ、配りがアカウントの workers.dev のサブドメインを Cloudflare の API から読み、上の形の URL を Worker に渡します（`/health` の確かめも同じ URL を読む）。独自ドメインで受けるときは、その URL を置きます。サブドメインは、Cloudflare の画面で Workers & Pages を初めて開いたときに決まります。まだ無いアカウントでは、当て推量で配らずに止まります。
- 引いたサブドメイン（`<サブドメイン>.workers.dev` の形）・URL のホスト・D1 の ID は、置いた値と同じくログで伏せます。
- 環境の名前と Secrets の名前は公開のログに出ます。Worker の GitHub のアカウントの名前は公開なので入れてかまいませんが、ほかの人の情報（ログイン名など）は入れません。
- 引っ越し（[move-account.md](move-account.md)）で同じ Worker の環境が 2 つ要る間は、新しい方の終わりに `-next` を付け、`WORKER_NAME` と `QUEUE_PREFIX` に、付ける前の名前（`factory-<アカウント>`）を置きます。
- タグは、配りの最後に付きます（`scripts/tag-resources.ts`。ほかの鍵のタグは残す）。D1 は同じアカウントの Worker が共有するので、`target-repository` を付けません。API トークンに Tag の編集の権限が無いなど、付けられないときも配りは止まらず、まとめに理由が出ます。

## 流れ

1 つの Worker ごとに、次のジョブが順に動きます（`.github/workflows/deploy-worker.yml`）。

| ジョブ     | すること                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `estimate` | 環境の値から配りの設定のファイルを作る（`scripts/render-wrangler-config.ts`。commit しない `wrangler.deploy.local.jsonc`）→ Worker の今の値の名前を Cloudflare から読み、GitHub から配る名前と突き合わせる（`scripts/check-worker-values.ts`。下の「止まったとき」）→ 当てていないマイグレーションを出す → あれば、書き込みの行数を見積もってまとめに出す（`scripts/estimate-d1-writes.ts`。上限を超えたら止まる） |
| `approve`  | 当てていないマイグレーションがあるときだけ動く。承認の環境の印を確かめる。必須のレビュアーを置いていなければ、待たずに通る                                                                                                                                                                                                                                                                                         |
| `deploy`   | 当てていないマイグレーションがあれば当てる → 変数と秘密の値を一緒に配る（`wrangler deploy --secrets-file`。ダッシュボードで足した変数は消える）→ `GET /health` の `version` が配った commit と合うことを確かめる。実行時カバレッジの鍵があれば、配る前に Fallow Cloud へ関数の一覧を送って src に計数を付け、配った後に source map と配りを送り、計数が届いたかを見る（`docs/runbooks/fallow.md`）                 |

- Worker は 1 つずつ順に配ります。マイグレーションを当てるのは、その D1 を使う最初の Worker の回だけです。同じ D1 の後の Worker は、当てたものを見て当てずに配ります。1 つの Worker で止まっても、ほかは配ります。
- 配りは 1 列に並びます。配っている間に次の版が来たら、それは待ち、さらに次が来たら、待っていたものと入れ替わります（新しい版だけを配る）。版の PR は、配っている間も直されます。
- ログには、本物の値を出しません（Secrets は GitHub が `***` に伏せる。wrangler の出す URL は `<URL>` に替える。人ごとの名前のログイン名は出さない）。ただし、Secrets の名前は、ステップの頭のログに出ます（環境の Secrets をまるごと渡すため）。名前に入れてよいものは、上の「名前の決め方」にあります。

## 初めて入れる（持ち主。1 度）

1. **Actions に PR を作らせる。** リポジトリの Settings → Actions → General → Workflow permissions で、「Allow GitHub Actions to create and approve pull requests」を入れます（無いと、release-please が版の PR を作れずに止まる）。
2. **承認の環境を作る。** リポジトリの Settings → Environments → New environment で、名前を `deploy-approval` にします。
   - Environment variables に、`DEPLOY_APPROVAL` = `true` を置きます（無いと、当てずに止まります）。
   - Required reviewers は、置かないと決めています。データベースの変更は版の PR をマージする前に持ち主が見るので、配りの途中でも待つと、同じ変更を 2 回聞くことになるためです。置くのは任意で、置けば、当てていないマイグレーションがある配りは `approve` で止まり、その人が Actions の画面の Review deployments で承認するまで当たりません（Reject すると、何も当てず、配らない。30 日たつと取り消される）。
3. **Worker の環境を作る。** New environment で、上の「名前の決め方」の名前（例: `factory-example-owner`）にします。
   - Required reviewers は置きません（置くと、マイグレーションの無い配りも待ちます）。
   - Deployment branches and tags は「Selected branches and tags」にし、`main` だけを足します。
   - Environment secrets に、上の「配りの値」と、`WORKER_SECRET_<名前>`（必ず要る 4 つと、使う機能のもの）と、`hidden` の `WORKER_VAR_<名前>` を置きます。
   - Environment variables に、ほかの `WORKER_VAR_<名前>` を置きます。どれをどちらに置くかは、配りのまとめの「置き場の一覧」でも見られます。
4. **配る Worker を並べる。** Settings → Secrets and variables → Actions → Variables タブ → New repository variable で、`DEPLOY_ENVIRONMENTS` に、3 の名前を JSON の配列で置きます（例: `["factory-example-owner"]`）。
5. **配る。** Actions → Deploy → Run workflow を押します（下の「起動する」）。まとめの「Worker の値の置き場」で、Cloudflare にだけある名前が無いことを確かめます。

Worker を足すときは、3 と 4 だけを行います（[add-repository.md](add-repository.md)）。

## 別の Cloudflare アカウントに配る

アカウントと API トークンは Worker の環境ごとの値なので、環境を分ければ、アカウントの違う Worker を 1 回の Deploy で並べて配れます。今の Worker を別のアカウントへ引っ越す手順は [move-account.md](move-account.md) です。

- D1 とキューは、アカウントをまたいで束ねられません。アカウントごとに D1 を 1 つとキュー 4 つを作り（キューは `scripts/provision-repository.ts` に `--account-id` を渡す）、API トークンもそのアカウントで作ります。D1 の ID と Worker の URL は、環境の `CLOUDFLARE_ACCOUNT_ID` のアカウントから引くので、アカウントごとに置き分けなくて済みます。
- 記録は D1 ごとに分かれます。問い合わせ（`queries/`）は 1 つの D1 しか読まないので、アカウントをまたいだ分析はできません。D1 の 1 日の書き込みの上限も、アカウントごとに効きます。
- 空の D1 への初めての配りは、`estimate` が最初のマイグレーションから全部を出し、全部を当ててから Worker を配ります。表がまだ無いので、行数は読まず 0 行と数えます。下の「マイグレーションの順」の、人が当てるファイルの決まりは、動いている Worker と行のある D1 のためのもので、空の D1 では、ワークフローに全部を当てさせて構いません。

## Cloudflare に置いた値を移す

前は、Worker の秘密の値を `wrangler secret put` で、任意の変数を Cloudflare のダッシュボードで入れていました。この形で配ると、配りの前にまとめの「Worker の値の置き場」に、Cloudflare にだけある名前が出ます。

- **変数**（配ると消えるので、移すまで配りが止まります）: Cloudflare のダッシュボード（Worker の Settings → Variables and Secrets）で値を見て、まとめに出た移し先の名前で Worker の環境に置きます。秘密の値の名前（Slack の値など）は `WORKER_SECRET_<名前>` にします。入・切の `1` は `true` にします。
- **秘密の値**（配りでは消えないので、止まりません）: Cloudflare では値を読めません。控えがあれば、まとめに出た移し先の名前（ふつうは `WORKER_SECRET_<名前>`）に置きます。控えが無ければ、新しい値を作って置き、同じ値を使う所（GitHub の Webhook の Secret・Routine の環境の鍵など）も替えます。移すまでは、Cloudflare の値のまま動きます。表で変数の名前（移し先が `WORKER_VAR_`。Axiom のドメインなど）を Cloudflare に秘密の値で置いていたときは、GitHub に置いた後、Cloudflare の秘密の値を消してから配ります（同じ名前の秘密の値と変数は並べられないので、残すと配りが止まる）。
- もう読まない名前（表に無い名前）は、まとめに分けて出ます。変数は配ると消えます。秘密の値は残るので、要らなければ Cloudflare で消します。

## 起動する

版を出したときに動くほか、値を変えたときなどに手で起動します。手の起動では、版を作らずに main の先頭を配ります。マージの前に人が見ていない変更も本番に出るので、先に、開いている版の PR の「配る前に見る変更」を読み、データベースの変更も見ます（上の「データベースの変更を見る」）。

1. Actions → Deploy → Run workflow を開き、ブランチは `main` を選びます。
2. `only` は空のままにします（並べた全 Worker に配る）。1 つだけ配るときは、その環境の名前を入れます。
3. `d1_writes_remaining` に、D1 の今日の書き込みの残り（100,000 行から、Cloudflare のダッシュボードの D1 で見る今日の書き込みを引いた値）を入れます。空のときは、1 日の上限（100,000 行）と比べます。版を出して動いたときは空です。
4. 当てていないマイグレーションがあれば、待たずに当たります。当てるファイルと見積もりは、`estimate` のまとめ（Summary）に残ります。
5. `deploy` のまとめで、`/health` の `version` が合ったこと・`mode` が思ったとおり（`live`・`shadow`）なことを確かめます。

### マイグレーションの順

ワークフローは、いつも **先に当て、その後で Worker を配り**ます。

- マイグレーションのファイルの頭に「Worker を先に配り、その後で当てる」と書いてあるもの（`0019_runs.sql` など。[setup.md](setup.md) の「D1 の表を作る」）は、このワークフローでは当てません。配りの途中では止まらず、そのまま先に当たってしまうので、版の PR をマージする前（手の起動なら、押す前）に見つけて、ファイルの頭の手順に従って人が当てます。当てたものは、配りでは飛ばされます。
- 当てる前後に人が流す問い合わせがあるものも、そのファイルの手順に従います。

## 落ちたとき

配りが落ちると、`deploy.yml` の最後のジョブが、落ちた段とログへのリンクを書いた Issue を作ります（`scripts/deploy-failure.ts`。もう開いた Issue のある段は除き、残らなければ作らない）。そこからは、ふだんの Issue と同じです。

- **コードで直せる失敗**: AI が直して PR を出し、マージまで進めます（`.github/` に触る直しと、重い直しは、ふだんどおり人の番になる）。Issue が閉じると、持ち主に配り直しを頼むコメントが付きます（`.github/workflows/deploy-fixed.yml`）。配り直しは、持ち主がします。
- **コードで直せない失敗**（鍵の期限切れ・権限・環境の値・外の障害）: AI は直さず、人がすることを問いとして Issue に書きます。Slack の人の番の知らせが届きます。

実行を取り消したとき・時間切れや実行の環境の途切れで落ちた段が残らないときは、作りません。版の PR を作る `release-please` の失敗も対象の外です（配りが始まっていない）。Issue ができるのは配りの実行が終わってからなので、次の Worker に配っている間は、前の Worker の失敗の Issue はまだできません。

- 作るのをワークフローにしたのは、Worker が `workflow_run` の出来事を受ける形だと、GitHub App に出来事と権限を足す作業が持ち主に要り、落ちた配りで届かなかった Worker の側に直しを頼ることになるためです。
- Issue にログを写さないのは、公開の本文に値が残るのと、AI が最初に読む文に外から来た文が混ざるのを避けるためです。

## 止まったとき

| 止まった所                         | 見方                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 配る Worker の環境を選ぶ           | `DEPLOY_ENVIRONMENTS` が無い・形が違う・`only` の名前が並んでいない                                                                                                                                                                                                                                                                             |
| 配りの設定のファイルを作る         | ログに、欠けた・形が違う・表に無い値の **名前** が並ぶ（値は出さない）。環境の Secrets・Variables を直して、起動し直す。置いていない値を Cloudflare から引けなかったときは、まとめの「Cloudflare から引く値」の理由を直すか、その値を環境に置く                                                                                                 |
| Cloudflare にだけある値を確かめる  | まとめに名前が出る。必ず要る秘密の値がどこにも無い・既定の口の URL を置いたのにトークンがどこにも無い・Cloudflare にだけある変数がある・GitHub から変数で配る名前が Cloudflare に秘密の値で残っているときに止まる（上の「Cloudflare に置いた値を移す」）。Worker の設定を読めなかったときは、API トークンの権限（Workers Scripts の読み）を見る |
| 当てていないマイグレーションを出す | API トークンの権限・D1 の名前と ID を見る                                                                                                                                                                                                                                                                                                       |
| 見積もり（終わりの値 1）           | 「行数が渡されていない表がある」なら、`queries/table-row-counts.sql` に、見積もるファイルが作り直す・索引を作る・UPDATE・DELETE する表を足す PR を作る（`scripts/estimate-d1-writes.ts` の頭の説明）                                                                                                                                            |
| 見積もり（終わりの値 2）           | 1 日の残りを超える。ファイルを分ける PR を作り、日をまたいで（0 時 UTC の後に）配り直す                                                                                                                                                                                                                                                         |
| 版の PR ができない                 | Release の `release-please` のログを読む。PR を作れないと言われたら、上の「初めて入れる」の 1 を行う                                                                                                                                                                                                                                            |
| `approve` が印で止まった           | 承認の環境 `deploy-approval` が無い（GitHub が保護なしで作った）か、印が無い。上の「初めて入れる」の 2 を行う                                                                                                                                                                                                                                   |
| マイグレーションを当てる           | 途中で止まったときは、そのファイルの頭の順を読み、`d1_migrations` の表と表の形を見る。Worker はまだ配っていない                                                                                                                                                                                                                                 |
| 配る                               | wrangler の誤りを読む。キューが無い（`npx wrangler queues create <頭>-fire` などで先に作る）・トークンの権限が足りない                                                                                                                                                                                                                          |
| `/health` の `version` が合わない  | 6 回読んでも合わなかった。置いた `WORKER_VAR_WORKER_PUBLIC_URL` がこの Worker の URL か・別の Worker に向いていないかを見る。手元で `curl <URL>/health` を読み、`version` が古いままなら、Cloudflare のダッシュボードで Worker の配りの履歴を見る。配りは済んでいるので、起動し直してよい                                                       |

## 戻す

配った後の 24 時間に失敗がはっきり増えると、Slack のまとめのチャンネルに「Worker を配った後に、失敗が増えています」と 1 度だけ出て、このリポジトリに「配った後に失敗が増えている」の Issue もできます（開いているものがあれば、重ねて作りません。[worker.md](../design/worker.md) の「配った後の見張り」）。並んだ種類の失敗を Worker のログで見て、配布のせいなら、次の手順で戻します。GitHub や Claude の障害なら、戻さずに待ちます。

戻す道は 2 つです。

- **Rollback**: Cloudflare の画面で、Worker を前の版に戻します。本番を急いで止めたいときだけ使い、下の「Rollback してよい条件」を先に確かめます。エージェントはしません。
- **取り消しの PR**: ほかのときと、条件が 1 つでも外れたとき。元に戻す PR（revert。題は `revert: <題>`）か、直しの PR をマージし、版を出します。急ぐときは、マージの後に Run workflow で配ります。

どちらの道でも、マイグレーションは戻しません（当てたものは当てたまま）。Routine の指示文を今の形（`GET /entry/1` で手順を取る）に貼り替えた後は、`migrations/0062_claim_paste.sql` の入る前の版（v0.24.0 以前）へ戻しません。手順を取れず、すべての Routine が仕事を取らずに終わるためです（戻すなら、先に指示文を前の形に貼り戻す）。

動き方だけを戻すとき（`live` → `shadow`）は、Worker の環境の `WORKER_VAR_DIRECTOR_MODE` を `shadow` に替えて、Run workflow で配り直します（[live.md](live.md) の「止め方」）。

### Rollback してよい条件

戻す先と今の版の間が、次のすべてに当たるときだけ Rollback します。

- Durable Object のクラスの追加・削除・改名が無い（あると、[Cloudflare も断る](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)）。バインディング（キュー・D1 など）も、消えたり替わったりしていない。
- マイグレーションが、前の版のコードが読み書きする列や表を、消しても替えてもいない。
- オーケストレーター（Durable Object）の保存データ（SQLite の表の形と、表と KV に入れる値）が、前の版のコードが読めない形や意味に替わっていない。
- 戻す先を配った後に、秘密の値（鍵）を替えていない。Rollback で前の値に戻る恐れがあり、止めた鍵に戻ると動かなくなるためです。
- `DIRECTOR_MODE` を画面で `paused` にして止めている途中でない。`live` に戻って動き出す恐れがあります。もう止まっているので、取り消しの PR で戻します。
- 戻す先が、上の `0062_claim_paste.sql` の決まりに当たらない。

### 条件に当たるかを差分で見る

今の版は `/health` の `version`、戻す先は前の版のタグです（手の起動で配った版に戻すなら、その Deploy の実行の commit）。

```bash
git fetch origin main --tags
TO=v0.0.0        # 戻す先
NOW=0000000      # /health の version
git diff "$TO" "$NOW" -- wrangler.jsonc wrangler.console.jsonc
git diff "$TO" "$NOW" -- migrations/
git diff "$TO" "$NOW" -- src ':!src/console'
```

1. **設定**: `exports`・`durable_objects` と、消えた・替わったバインディングを見ます。
2. **`migrations/`**: 足されたファイルの頭の「配る順」の説明を読み、`DROP`・`RENAME`・`UPDATE`・`DELETE` と、既定値の無い `NOT NULL` の列・制約の追加を探します。表や列を足すだけなら当たりません。ビューの作り直しは、前の版の Worker がそのビューを読むかで決めます（`git grep <ビューの名前> "$TO" -- src console`）。
3. **オーケストレーターの保存データ**: 表の形は起動のときに `src/director/schema.ts` などが替え、値はほかのファイルでも作るので、`migrations/` には出ません。値の形を決める所は散らばっていて、ファイルを絞ると見落とすので、管理画面のほかの `src` を全部出し、次を探します。どれも、足すだけなら当たりません。前からあるものの形や意味が替わっていたら、前の版がその値をどう読むかを `git grep <名前> "$TO" -- src` で見て決めます。
   - 表の形: `CREATE TABLE`・`ADD COLUMN`・`DROP`・`RENAME`。
   - 列に入れる値: `INSERT`・`UPDATE` と、その値を作る所。`JSON.stringify` に渡す型（`src/**/core/` にもある）と、前からある列の決め方（真偽の条件など）も見ます。
   - 語の一覧: `src/flow/core/` の `flow.json`・`types.ts`（仕事・終わり方・段階など）。前からある列に新しい語が入るなら、前の版が知らない語を読めるかを見ます。
   - KV の値: `kv.put` と、その鍵。

秘密の値を替えたかは、差分に出ません。Worker の GitHub の環境の Secrets の更新の日時が、戻す先の Deploy の実行より新しくないかを見ます。

読んでも決められなければ、条件が外れたと読み、取り消しの PR にします。

### Rollback の順番（持ち主）

1. 取り消しの PR をマージするまで、次の版を配りません（版の PR・Run workflow）。問題のある変更が、また本番に出るためです。
2. Cloudflare の画面の Worker の配りの履歴で、戻す先の版に Rollback します。画面で設定を保存しても版が増えるので、「1 つ前」ではなく、戻す先の Deploy の実行の時刻にできた版を選びます。
   1. 先に管理画面の Worker を戻します。配りは本体が先なので、「新しい本体と前の管理画面」の組は、配るたびに起きているためです。
   2. 次に本体の Worker を戻します。`DEPLOY_ENVIRONMENTS` に並べた Worker は、すべて同じ版にそろえます。
3. 確かめます。
   - 本体は、Worker ごとに `GET /health` の `version` が戻す先の commit で、`mode` が思ったとおりなこと。Rollback で変数と秘密の値も前の版の値に戻るかは、Cloudflare の文書で確かめられていません。戻ると、戻す先の後に替えた `DIRECTOR_MODE` も前の値になります。違っていたら、[live.md](live.md) の「止め方」の 5 で止めます。
   - 管理画面は `/health` が無いので、配りの履歴で、今の版が 2 で選んだものなこと。
4. 取り消しの PR をマージし、版を出します。

### Rollback で変わらないもの

替わるのは Worker の版だけです。[つないだ先は戻りません](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)。

- D1 の表と行。
- Durable Object の保存データ（オーケストレーターの台帳）。
- キューに残った依頼。新しい版が積んだものも、前の版が受けます。
