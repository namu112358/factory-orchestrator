# 新しいリポジトリを足す（Issue #349）

オーケストレーターを新しいリポジトリに入れるときの流れを、順に 1 本で示します。そのリポジトリのアカウント（個人・組織）の Worker がもう動いていれば、下の「台帳に足す」だけで済みます。「流れ」は、そのアカウントの最初の Worker を配るときのものです。中身は、それぞれの段の文書にあります。この文書は、どの段でどれを読むかと、何をスクリプトで作り何を人が手で行うかだけを書きます。

この文書の値（リポジトリの名前・キューの名前・URL）は、どれも作り物です。本物の値は、リポジトリに書きません。

## 分け方

| だれが                                                          | 何を                                                                                |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| スクリプト（`scripts/provision-repository.ts`。人が手元で流す） | キュー 4 つ・見るリポジトリのラベル 7 つ・見るリポジトリの Webhook 1 つ             |
| 人の手                                                          | GitHub App を入れる・GitHub の環境と値・配る・Routine・クラウドの環境・Slack・Axiom |

D1 は作りません（同じアカウントの Worker は 1 つを共有する。[repositories.md](../design/repositories.md)）。別の Cloudflare アカウントに置くときだけ、そのアカウントに D1 を作ります（[deploy.md](deploy.md) の「別の Cloudflare アカウントに配る」）。

## 流れ

1. **決める**: 見るリポジトリ（`owner/name`）・Worker の名前・キューの名前の頭（`QUEUE_PREFIX`）を決めます（付け方は [deploy.md](deploy.md) の「名前の決め方」）。分けて配る考え方とキューの名前の付け方は [repositories.md](../design/repositories.md) の「決めたこと」「Worker をもう 1 つ配る手順」にあります。今の仕組みが動いているリポジトリに影で並べるときは、先に [shadow.md](shadow.md) の「先に結論」「前提」を読みます。
2. **D1 の形を確かめる**: `migrations/` を最後まで当ててあること（2 つめのリポジトリは、`0031_repository_split.sql` を当てる前の D1 には入りません）。
3. **GitHub App を入れる（人）**: 見るリポジトリのアカウントの GitHub App（非公開。アカウントごとに 1 つ）を、見るリポジトリに入れます。そのアカウントにまだ App が無ければ、[setup.md](setup.md) の「秘密の値を置く」の権限で作ります。オーケストレーターは、この App のインストールのトークンで読み書きし（`GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`）、AI が作った PR も作ります（App の Pull requests は Read and write。`GITHUB_PR_APP_ID` は、PR を別の App に作らせるときだけ置きます）。**App の値が無いと、AI の実装は始まる前に止まり、Issue で値を置くよう頼みます**（人の名義の PR を作らないため）。個人のトークン（`GITHUB_READ_TOKEN`・`GITHUB_WRITE_TOKEN`）は、App を使わないときだけ置きます（AI の PR は作れません）。
4. **GitHub の環境と値（人）**: [deploy.md](deploy.md) の「初めて入れる」の 3 に従い、Worker の GitHub の環境を作り、配りの値と Worker の値（`WORKER_SECRET_<名前>`・`WORKER_VAR_<名前>`）を置きます。どの値を置くか（台帳で指すときに置かない値も）は [setup.md](setup.md) の「見るリポジトリの指し方」と、[repositories.md](../design/repositories.md) の「環境に置く値」「秘密の値」です。
5. **キューを作る（スクリプト）**: 下の「スクリプトで作る」を、まず dry-run で流し、`--apply` で作ります。この段で、ラベルと Webhook も一緒に作れます。Webhook の秘密の値がまだ無ければ、Webhook だけ後（7 で配った後）で、もう一度流して作ります。
6. **配る Worker に並べる（人）**: 環境の名前を、リポジトリの変数 `DEPLOY_ENVIRONMENTS` に足します。配りは、必ず要る秘密の値か、GitHub に書く資格（App の 2 つか `GITHUB_WRITE_TOKEN`）が環境に無いと止まります（名前・要るかどうか・用途は `src/repository/core/env-names.ts` の表 1 か所）。
7. **配る（人）**: [deploy.md](deploy.md) の「起動する」で、`only` にこの環境の名前を入れて Deploy を流します。エージェントは配りません。配った後、鍵のある `GET /state` の `missingEnv` で、足りない名前が無いことを確かめます（`required` が空なら、必ず要るものはそろっています）。その後は、版を出したときに、並べた Worker すべてに配ります。
8. **Webhook を作る（スクリプト）**: 5 で作っていなければ、Worker の環境に置いたのと同じ `GITHUB_WEBHOOK_SECRET` を手元の環境変数に置いて、`--apply` でもう一度流します。
9. **Routine とクラウドの環境（人）**: Routine の環境の `FACTORY_WORKER_URL`・`FACTORY_SIGNAL_URL`・鍵・OpenTelemetry の送り先を、この Worker に向けます（[repositories.md](../design/repositories.md) の「Webhook と Routine の環境」・[routines.md](../design/routines.md)）。
10. **Slack・Axiom（人。使うときだけ）**: [slack.md](slack.md)・[axiom.md](axiom.md) に従います。
11. **確かめる**: App で書くときは、Issue を 1 つ流して、ラベルとコメントが `<App の slug>[bot]` の名前で書かれるのを見ます。影で入れたときは [shadow.md](shadow.md) の「配って確かめる」「突き合わせ方」、書き込みありに替えるときは「書き込みありに替える」に従います。

## 台帳に足す（同じアカウントの Worker が、もうあるとき）

そのアカウントの Worker がもう動いていれば、Worker・キュー・GitHub の環境は作らず、Worker の台帳（D1 の `repositories`）にリポジトリを足します（Epic #746 の波 2）。行を足したリポジトリは、Webhook の出来事・Routine の呼び出し・毎時の突き合わせと人待ちのまとめを、その Worker が受けます。今ある Worker を寄せるときは [consolidate.md](consolidate.md) に従います。

Webhook を GitHub App で受けている Worker（[app-webhook.md](app-webhook.md)）では、1 で App を入れると、Worker が 2 の行を `shadow` で足し、3 のラベルを作ります。2 は設定を書くときだけ、3 は要りません。

1. **GitHub App を入れる（人）**: その Worker の App（`GITHUB_APP_ID`）を、足すリポジトリに入れます。
2. **台帳に足す（人）**: D1 に行を足します（値は作り物）。`mode` は `shadow`・`live`・`paused` のどれかで、書き損じは影として読みます。`settings` に置ける名前と読み方は [repositories.md](../design/repositories.md) の「リポジトリの台帳」です。

   ```bash
   npx wrangler d1 execute routines-metrics --remote --command \
     "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('example-owner/example-repo', 'shadow', '{\"BASE_BRANCH\":\"develop\"}', unixepoch() * 1000) ON CONFLICT (repository) DO UPDATE SET mode = excluded.mode, settings = excluded.settings, updated_at = excluded.updated_at"
   ```

   足した後、`GET /state` の `repositories` で、その行の `mode` と、読まれた設定の名前（`settings`）・読まれなかった名前（`ignored`）・JSON の壊れ（`malformed`）を確かめます。書き換えた `mode` は、配り直さずに効きます。キューの受け手と受け口には次の依頼・呼び出しから、オーケストレーターには次の出来事かアラームで効きます（オーケストレーターは、前に読んでから 30 秒より近ければ読み直さない）。

3. **ラベルと Webhook を作る（スクリプト）**: 下の「スクリプトで作る」を、`--queue-prefix`・`--account-id` の代わりに `--registry` を付けて流します（キューは作らない）。`--worker-url` は Worker の URL そのまま（頭を付けない）、Webhook の秘密の値は、その Worker の `GITHUB_WEBHOOK_SECRET` です。Webhook を GitHub App で受けている Worker では、`--no-webhook` も付けます（リポジトリの Webhook を作ると、同じ出来事が 2 回届く）。
4. **Routine を向ける（人）**: Routine と起動の口は、リポジトリごとに 1 つ作ります（1 つの Routine に複数のリポジトリを付けると、リポジトリのフックが効かない。下の「フックが動く条件」）。環境は、その Worker の Routine の環境を、そのまま使います（URL に頭を入れない）。

   | 名前                              | 値                                   |
   | --------------------------------- | ------------------------------------ |
   | `FACTORY_WORKER_URL`              | `https://<Worker の URL>`            |
   | `FACTORY_SIGNAL_URL`              | 同じ（フックの知らせを使うときだけ） |
   | `OTEL_EXPORTER_OTLP_ENDPOINT`     | `https://<Worker の URL>/otlp`       |
   | `OTEL_METRICS_INCLUDE_REPOSITORY` | `true`                               |

   起動の口には、`repository` に台帳の行と同じ綴りで書きます（[routines.md](../design/routines.md)）。ほかの誤りやすい所は [live.md](live.md) の 2-2 です。

   頭まで入れた URL の環境（前の形）から移すときは、次の順にします。逆にすると、Routine が毎回何もせずに終わるか、生存の印が届かずに期限切れになります。
   1. 起動の文に `repository` を入れる版の Worker を配る。
   2. 対象の各リポジトリの既定のブランチのフック（`.claude/hooks/owner-guard.mjs`）が、`done_url` を読む版であることを確かめる（写しを置いているリポジトリは、写しも替える）。古いままだと、頭の無い `/owner` に聞いて断られ、フックは通すので、古い回の push を止められません。
   3. 各 Routine の指示文を、[prompt.md](../routine/prompt.md) の今の版に貼り替える（順は [routines.md](../design/routines.md) の「指示文を貼り替える順」。この後は、手順が変わっても貼り替えない）。
   4. Routine の環境を、頭の無い 1 つにまとめる。

5. **確かめる**: `GET /state` に頭（`/r/example-owner/example-repo`）を付けると、そのリポジトリのオーケストレーターを読みます。影の確かめ方は [shadow.md](shadow.md) の「配って確かめる」です。

   人と進めるセッションの PR を bot の名前で作るプラグインを配ってあれば（[setup.md](setup.md) の「オーケストレーターの入ったリポジトリで、bot の名前で PR を作る」）、台帳に足したリポジトリで自動で効きます。そのリポジトリに足す設定はありません。

6. **動かし方を書く（人。勧める）**: そのリポジトリの `AGENTS.md` に「動かし方」の節を置くと、AI が PR ごとに変更前と変更後を動かして証拠を付けやすくなります。書くことは [verify.md](../jobs/verify.md) の「動かし方をリポジトリに書いておく」です。無くても動きますが、画面の証拠が「確かめられなかった」になりやすくなります。PR の Artifacts のタブは、見る人が GitHub の Feature preview で有効にします。

7. **AI の回に変えさせないファイルを決める（人。使うときだけ）**: 下の「AI の回に変えさせないファイルを決める」に従います。

8. **`live` にする前に、draft の PR に付くチェックと commit status を見る（人）**: 下の「draft の間に通らないものが無いかを確かめる」に従います。

D1 の書き込みの上限（`D1_WRITE_ROWS_PER_HOUR`・`D1_DAILY_WRITE_LIMIT`）と見直しの読みの任意の上限（`PLAN_READS_PER_HOUR`。無ければ、GitHub の残りだけで止める）は、オーケストレーター（リポジトリ）ごとに数えます。置いているなら、リポジトリを足すときに、数で割った値に置き直します。

## フックが動く条件

AI の回がリポジトリの `.claude/settings.json` のフック（push の前の検査・古い回の push を断る守り）を読み込むのは、次の 2 つがそろったときだけです（[Settings in cloud sessions](https://code.claude.com/docs/en/settings#settings-in-cloud-sessions)）。外れても回は動き続け、フックだけが黙って効かなくなります。

- Routine に付けたリポジトリが 1 つだけ。
- セッションの途中で、リポジトリを足していない。

外れると、Slack のまとめのチャンネルに「リポジトリのフックが動いていません」と、起動の口の名前が出ます。出たら、次の順で直します（人）。

1. 知らせの口の名前（`login:<ログイン名>/<仕事の種類>#<番号>`。`default` は既定の口。種類と番号は無いこともある）から、管理画面（[console.md](console.md)）の「起動用 API」の一覧で、どの Routine かを決めます。
2. その Routine の設定を開き、付けるリポジトリを、知らせに出たリポジトリの 1 つだけにします。ほかのリポジトリの仕事にも使っていたら、そのリポジトリ用に Routine と口を別に作ります。
3. もう 1 つだけなら、知らせの最初の回のセッションを開き、途中でリポジトリを足していないかを見ます。
4. 確かめるには、同じ口で次の回が動くのを待ちます。フックが読み込まれれば、1〜2 時間ほどで「また動きました」と出ます。別の口の回では出ません。

知らせが無いことは、動いている証拠になりません（テレメトリの届かない回は見分けられない。限りは [worker.md](../design/worker.md) の「リポジトリのフックの見張り」）。

## AI の回に変えさせないファイルを決める

台帳の行の `settings` に `PROTECTED_PATHS` を置きます。AI の回がそのファイルを変えると、PR を作る前に断るか、PR を持ち主の Approve まで待たせます（決めた理由は [repositories.md](../design/repositories.md) の「AI の回に変えさせないファイル」）。

```bash
npx wrangler d1 execute routines-metrics --remote --command \
  "UPDATE repositories SET settings = json_set(settings, '$.PROTECTED_PATHS', '.claude/,.github/workflows/,AGENTS.md'), updated_at = unixepoch() * 1000 WHERE repository = 'example-owner/example-repo'"
```

- リポジトリの一番上からのパスを、カンマで区切った 1 つの文字列で書きます。ディレクトリは中身すべてに当たります（末尾の `/` は、あってもなくても同じ）。大文字と小文字は区別します。区切りはカンマだけです。空白や `;` で区切ると、1 つの長いパスとして読まれ、誤りも出ずに何にも当たりません。
- 読めない書き方: 空の項目（終わりのカンマも）・`/` か `!` で始まる・`*`・`\`・改行を含む・`.` や `..` や `//` を含む。1 つでもあると、AI の回の PR は、変えたファイルによらず持ち主を待ち、どれが読めないかがチェック `merge-approval` に出ます。配列など、文字列でない値も同じです。
- 前もって要るもの: `merge-approval` は、「レビューする対象」を選んでいなくても付きます（既定は「振る舞いの変更」）。待たせるときの結果は `neutral` で、必須チェックに入れただけでは止まりません。リポジトリのマージの決まりに「`merge-approval` が `success` でなければ、持ち主の Approve を待つ」を入れます（このリポジトリの `.mergify.yml` の形）。
- この設定で待つ PR が draft でなくなると、回の持ち主（その Issue の実装を始めた人）にレビューを頼みます。PR ごとに 1 回だけです。持ち主が分からない・持ち主が PR の作者のときは頼めないので、チェック `merge-approval` で見ます。
- PR を作る前に断るのは、AI の回が `/done` で PR を作らせるときです。PR を作る App の値が無いリポジトリでは、その前に AI の実装が止まります。
- 台帳に行の無いリポジトリ（Worker の環境変数だけで動く）では、Worker の変数 `PROTECTED_PATHS` に同じ形で置きます。行を足したら、行に書き直します（継がない）。

## draft の間に通らないものが無いかを確かめる

draft の PR は、付いたチェックと commit status が全部通るまで Ready になりません（[director.md](../design/director.md) の「付いたチェックが全部通ったら Ready にする」）。人の承認やほかの記録を待つ間に `failure` や `pending` を出すものがあると、draft のまま止まるか、直しの回が無駄に起動します。Ready の後に付いて落ちるものも同じです。リポジトリごとに外す設定は無いので、`live` にする前に、draft の PR と Ready の PR の頭の commit で見ます。

```bash
gh api "repos/example-owner/example-repo/commits/<sha>/status" --jq '.statuses[] | {context, state, description}'
gh api "repos/example-owner/example-repo/commits/<sha>/check-runs" --jq '.check_runs[] | {name, app: .app.slug, status, conclusion}'
```

承認や記録を待つだけのものがあれば、出す側（そのリポジトリのワークフローなど）を、待つ間は check run の `neutral` にするように直します。Mergify が付けるものと、`Trunk Merge Protection` は数えないので、そのままで構いません。

## スクリプトで作る（`scripts/provision-repository.ts`）

流す人の `gh` のログインと、`npx wrangler` のログイン（キューを作れる Cloudflare のアカウント）を使います。新しいトークンは作りません。

キューを作る Cloudflare のアカウントの ID は、必ず渡します（`--account-id` か環境変数 `CLOUDFLARE_ACCOUNT_ID`）。リポジトリの直下で流すと、wrangler は `wrangler.jsonc` の作り物の `account_id`（`000…0`）を拾うためです。スクリプトは、この値を wrangler に環境変数 `CLOUDFLARE_ACCOUNT_ID` で渡します（設定のファイルの値より先に読まれる）。無い・形が違う（16 進の 32 文字でない）・作り物の値のままなら、何も読まずに止まります。どのアカウントに向けたかは、dry-run の出力の 1 行めに出ます。

```bash
# dry-run（既定）。今あるものを読み、作るもの・ずれているものを出す。何も作らない
node --experimental-strip-types scripts/provision-repository.ts \
  --repo example-owner/example-repo \
  --queue-prefix factory-example-owner \
  --worker-url https://factory-example-owner.example.workers.dev \
  --account-id 0123456789abcdef0123456789abcdef

# 作る。Webhook を作るときだけ、秘密の値を環境変数から読む（引数・出力に出さない）
read -rs GITHUB_WEBHOOK_SECRET && export GITHUB_WEBHOOK_SECRET
node --experimental-strip-types scripts/provision-repository.ts \
  --repo example-owner/example-repo \
  --queue-prefix factory-example-owner \
  --worker-url https://factory-example-owner.example.workers.dev \
  --account-id 0123456789abcdef0123456789abcdef \
  --apply
```

- 値は、引数の代わりに環境変数 `PROVISION_REPOSITORY`・`QUEUE_PREFIX`・`WORKER_PUBLIC_URL`・`CLOUDFLARE_ACCOUNT_ID` でも渡せます。欠けたら、何も読まずに止まります。
- 作るもの:
  - キュー: `<頭>-github-sync`・`<頭>-fire`・`<頭>-issue-label`・`<頭>-slack`（名前の終わりは `src/repository/core/queues.ts` から取る）。
  - ラベル: `src/flow/core/labels.ts` の `LABEL_SPECS`（色と説明は `src/flow/core/flow.json` の `labels`）。
  - Webhook: 送り先 `<Worker の URL>/github`・Content type `json`・出来事は Issues・Pull requests・Pull request reviews・Issue comments・Check runs・Check suites・Sub issues・Issue dependencies・Statuses（[setup.md](setup.md) の「GitHub の Webhook を置く」と同じ）。今ある Webhook は送り先の URL で見分けます。
- 何度流しても同じ結果になります。あるものは作り直しません。ラベルの色・説明がずれていれば、dry-run で出し、`--apply` で直します（`PATCH`）。
- Webhook がずれている（出来事・Content type・止まっている）ときは、出すだけで直しません。GitHub の画面で人が直します。今ある Webhook・ラベルは消しません。
- `--apply` で Webhook を作る必要があるのに `GITHUB_WEBHOOK_SECRET` が無ければ、Webhook だけ作らずに理由を出します（キューとラベルは作ります）。
- 判定（あるべき一式と、今あるものとの差分）は `src/repository/core/provision.ts` にあります。

| 終わりの値 | 意味                                                                           |
| ---------- | ------------------------------------------------------------------------------ |
| `0`        | そろった（dry-run は差分を出せた）                                             |
| `1`        | 誤り（入力が欠けた・形が違う・外の呼び出しが落ちた・Webhook の秘密の値が無い） |
| `2`        | Webhook がずれていて、人が直す必要がある（`--apply` のとき）                   |
