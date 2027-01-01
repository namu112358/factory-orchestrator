# 初めて入れる前に人がすること

Worker を初めて配るまでに、人が用意するものです。配りそのものは [deploy.md](deploy.md)、影から書き込みありに替えるのは [live.md](live.md) にあります。

初めて配るまでの準備（Worker の GitHub の環境・D1）は人の作業です。その後は、版（Release）を出したときに配られます（版の PR を人がマージする。[docs/runbooks/deploy.md](deploy.md) の「いつ配るか」。データベースの変更は、そのマージの前に持ち主が見る。配りの途中では待たない）。

配るのは GitHub Actions の Deploy（`.github/workflows/deploy.yml`）です。Worker の値（下の表の値・秘密の値・任意の設定）は、どれも Worker ごとの GitHub の環境に置きます。手順と名前は [docs/runbooks/deploy.md](deploy.md) にあります。下の表の値は `wrangler.jsonc` では置き換えず、環境に置きます（ワークフローが差し込んだ設定のファイルを作る）。

## 必須と任意

必須がそろえば、Issue の整理・実装・直しが回り、PR が Ready になるところまで進みます。任意のものは、後から 1 つずつ足せます。

### 必須

| 用意するもの                                                         | いつまでに      | 無いとどうなるか                                   | 手順                                                                                                                                  |
| -------------------------------------------------------------------- | --------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare のアカウント・API トークン・D1・キュー 4 つ               | 配る前          | 配れない                                           | [deploy.md](deploy.md) の「置き場」・下の「Worker の環境に置く値」「D1 の表を作る」                                                   |
| 秘密の値 4 つ（`wrangler.jsonc` の `secrets.required`）              | 配る前          | 配りが止まる                                       | 下の「秘密の値を置く」                                                                                                                |
| GitHub を読み書きする GitHub App（使えないときだけ、個人のトークン） | 配る前          | 書く資格が無ければ、配りが止まる                   | 下の「見るリポジトリの指し方」「秘密の値を置く」。配った後に管理画面から App を作るなら [console.md](console.md) の 8（先に置く値も） |
| GitHub の Webhook                                                    | 影で確かめる前  | 毎時の突き合わせでしか進まない                     | App で受けるなら [app-webhook.md](app-webhook.md)、リポジトリで受けるなら下の「GitHub の Webhook を置く」                             |
| CI のチェックの名前（`CI_CHECK_NAMES`）                              | 影で確かめる前  | 既定の名前のチェックを待ち、期限切れで人の番になる | 下の「入れていないツールを切る」                                                                                                      |
| Claude Code の Routine と、起動の口                                  | `live` にする前 | AI が起動せず、Issue は人の番になる                | [live.md](live.md) の 2・[routines.md](../design/routines.md) の「口を登録する手順」                                                  |
| 動いている回の生存の知らせ（OpenTelemetry かフックのどちらか）       | `live` にする前 | 動いている回が期限切れになり、出し直される         | 下の「OTLP の受け口を使う」か「フックの知らせを有効にする」                                                                           |

### 入れていないツールを切る

レビュー役とマージの列は無くても動きますが、**既定は Pullfrog と Mergify を入れている前提**です。入れていないなら、`none` を置いて切ります。

| 入れていないもの       | 置く値                        | 置かないとどうなるか                     | 置くとどうなるか                                                               |
| ---------------------- | ----------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| Pullfrog（レビュー役） | `REVIEW_CHECK` を `none`      | 来ない合否を待ち、期限切れで人の番になる | 付いたチェックがすべて通れば Ready にする。別の App を使うなら、その名前を置く |
| Mergify（マージの列）  | `MERGE_QUEUE_CHECK` を `none` | 閉じて開き直した PR が、人の番になる     | Ready の後は、開き直した PR も人のマージを待つだけになる                       |

`CI_CHECK_NAMES` は、ツールの有無に関わらず、そのリポジトリの PR に必ず付くチェックの名前に合わせます。付かない名前が 1 つでもあると、PR は Ready にならず、期限切れで人の番になります。会話で進めた PR でも、名前が付かない・終わらないチェックが残ると、4 時間で人待ちになり、1 回知らせます。

書いていないチェックも、draft の PR に付いたものは、全部通るまで Ready になりません（AI の PR では、Ready の後でも、落ちたら AI が直す）。外す設定は無いので、入れる前に、開いている PR に付いたチェックを見ます。AI が直せないまま落ち続けるものや、人の操作を待ち続けるものがあれば、そのチェックの側を直します（待つ間は `neutral` にするなど）。

台帳で指すリポジトリは、行の `settings` に書きます（[add-repository.md](add-repository.md) の「台帳に足す」の 2）。環境の値で指すなら `WORKER_VAR_<名前>` に置きます。値の形と、`none` にする前に読む注意は [naming.md](../design/naming.md) にあります。

### draft のレビューを切った Pullfrog を使う

Pullfrog の「Include draft PRs」を切っているリポジトリでは、`REVIEW_MENTION` を `true` にします。置かないと、AI の PR にレビューが付かず、4 時間の期限まで Ready になりません。切っていないリポジトリには置きません（レビューが二重に走り、費用が増える）。

1. そのリポジトリの `.claude/hooks/owner-guard.mjs` が、レビューを頼むコメントを通す版（`isReviewRequest` がある）であることを確かめます。写しを置いているリポジトリは、写しを替えます。古いままだと、`/done` の後のコメントが断られます。
2. 台帳で指すリポジトリは、行の `settings` に `"REVIEW_MENTION": "true"` を足します。環境の値で指すなら、`WORKER_VAR_REVIEW_MENTION` を `true` にして配ります。
3. 次の AI の PR に `@pullfrog review` のコメントが 1 つ付き、`pullfrog-approval` が通った後に Ready になることを確かめます。
4. Ready になった後に、同じ commit がもう一度レビューされていないかを見ます。されているなら、費用を見て、続けるかを決めます。

### 切る値の無いツール

SonarQube Cloud・Socket・Codacy・CodeScene は、切る値がありません。そのリポジトリの PR に実際に付いたものだけを待つので、入れていなければ何もしなくて済みます。

### 任意

置かなければ、その機能だけが動きません。

| 足すもの                              | 置かないとどうなるか                                   | 手順                                                                                              |
| ------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Slack の知らせ                        | 送るはずだった中身を D1 の `slack_notices` に残すだけ  | [slack.md](slack.md)                                                                              |
| 管理画面                              | 起動の口を GitHub の環境の Secrets で登録する          | [console.md](console.md)                                                                          |
| Issue のラベル付け                    | 優先度・危険度・手間のラベルを、人か Pullfrog が付ける | [console.md](console.md) の 9 か 10（管理画面が先に要る。既定は記録だけで、付けるには設定が要る） |
| Axiom                                 | OpenTelemetry の記録を D1 にだけ残す                   | [axiom.md](axiom.md)                                                                              |
| Fallow Cloud（実行時カバレッジ）      | 送らない                                               | [fallow.md](fallow.md)                                                                            |
| ブランチの形・元のブランチ・PR の作者 | 既定の値で動く                                         | [naming.md](../design/naming.md)                                                                  |
| 並行の上限・人ごとの起動の口の数      | 既定の値で動く                                         | [routines.md](../design/routines.md)                                                              |

名前の全部と使いみちは `src/repository/core/env-names.ts` の `ENV_NAMES` にあります。

## Worker の環境に置く値（`wrangler.jsonc` の仮の値）

| 項目                          | 今の値                | 置き換える値                                                                                                                         |
| ----------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `account_id`                  | 0 が 32 個            | Cloudflare のアカウントの ID                                                                                                         |
| `d1_databases[0].database_id` | 0 の UUID             | `npx wrangler d1 create routines-metrics` が返す ID                                                                                  |
| `vars.WORKER_PUBLIC_URL`      | `example.workers.dev` | この Worker の URL（`/fire` の本文に `/claim` の送り先として入れる）                                                                 |
| `vars.GITHUB_REPOSITORY`      | 空                    | 台帳で指すなら置かない。環境の値で指すなら、突き合わせで読み、ラベルを写すリポジトリ（`owner/name`）。下の「見るリポジトリの指し方」 |

`vars.ROUTINE_FIRE_BETA`（`/fire` に付ける beta のヘッダ。空にすると付けない）と `vars.GITHUB_API_URL` は、そのままで使えます。`vars.DIRECTOR_MODE`（`shadow`）と `vars.ROUTINE_FIRE_URL`（空。既定の口は無い）も、置かなければそのまま配ります（[deploy.md](deploy.md) の「置き場」）。

Queues は、`npx wrangler queues create <名前>` で先に作ります。名前は `routines-metrics-fire`（起動の依頼）と `routines-metrics-github-sync`（GitHub への写し）と `routines-metrics-issue-label`（作られた Issue のラベル付け）と `routines-metrics-slack`（人待ちの Slack の知らせ）です。

### 見るリポジトリの指し方

新しく入れるときは、GitHub App を入れて台帳（D1 の `repositories`）で指します。App を使わない・前から環境の値で動かしている Worker だけ、環境の値で指します。

**GitHub App と台帳で指す。** `WORKER_VAR_GITHUB_APP_ID` と `WORKER_SECRET_GITHUB_APP_PRIVATE_KEY` を置き、App の Webhook をこの Worker に向けます（[app-webhook.md](app-webhook.md)）。リポジトリは、App を入れると台帳に入ります。

- 次の値は**置きません**。

  | 置かない値                                                            | 置かない理由                                              |
  | --------------------------------------------------------------------- | --------------------------------------------------------- |
  | `WORKER_VAR_GITHUB_REPOSITORY`                                        | 置くと、そのリポジトリは台帳に足されず、環境の値で動く    |
  | `WORKER_VAR_GITHUB_PR_APP_ID`                                         | AI の PR も同じ App が作る（下の「秘密の値を置く」）      |
  | `WORKER_VAR_ROUTINE_PR_AUTHOR`                                        | PR の作者は上の App の bot に決まり、この値では変わらない |
  | `WORKER_SECRET_GITHUB_READ_TOKEN`・`WORKER_SECRET_GITHUB_WRITE_TOKEN` | 個人のトークン。App で読み書きする                        |

- 起動の口は、口の 1 組ごとに `repository` を書きます。書いていない口と `WORKER_VAR_ROUTINE_FIRE_URL` は台帳のリポジトリには使われず、Issue は起動されずに人の番になります。形は [routines.md](../design/routines.md) の「リポジトリごとの口」にあります。

**環境の値で指す。** `WORKER_VAR_GITHUB_REPOSITORY` に、リポジトリを 1 つ置きます。

## D1 の表を作る

`npx wrangler d1 migrations apply routines-metrics --remote` で、`migrations/` を当てます。初めて置くときは、Worker をデプロイする前に当てます（表が無いと、受け口が出来事・知らせ・記録を D1 に書けない）。動いている Worker に後から足したマイグレーションを当てるときは、そのファイルの頭に書いた配る順に従います（`0019_runs.sql` は **Worker を先に配り、その後で当てる**。先に当てると、配るまでの間、前の Worker の `/signal` が 500 を返し、OTel の記録の書き込みも 5xx で落ちる。`0022_owners.sql` は **先に当て、その後で Worker を配る**。逆にすると、受け箱（`director_inbox`）に新しい列で読み書きできず、受け箱に入れる GitHub の Webhook すべて・`/signal`・OTLP の記録・毎時の突き合わせと渡し直しが落ちる。`0027_fire_rate_limit.sql` は **先に当て、その後で Worker を配る**。逆にすると、配った Worker の `routine_fire_attempts` への書き込みが無い列で落ちる）。

**マイグレーションを足すときの番号の取り方（Issue #333・#2291）。** 新しいファイルの名前は `<UTC の作成時刻 14 桁>_<名前>.sql` にします（例: `20261231074500_name.sql`）。時刻は手で書かず、`date -u +%Y%m%d%H%M%S` で取ります。同じ PR で 2 つ作るときも、1 つずつ取り直します。「最新の番号 + 1」だと、並んで進む PR が同じ番号を取り、マージの列に入ってから落ちるためです。4 桁の番号は今あるものだけで、新しく足しません。形と重なりは、`pnpm test` の `test/core/migrations.test.ts` が確かめます（判定は `test/core/support/migrations.ts`）。

- `wrangler d1 migrations create` は使いません（「最大の番号 + 1」の名前を作るので、並んで進む PR と重なる）。
- 自分のファイルより新しい時刻のファイルが先に main に入り、同じ表かビューに触っていたら、当てる前に時刻を取り直します。D1 は、当てていないファイルを時刻が古くても当てるので、本番だけが作った順と違う順になります。誤りは出ないまま、ビューの定義や表の列が、空の D1（テスト）と本番で食い違うことがあります。書き込みの見積もりも、先に入ったファイルの索引を数えません。
- 番号が重なるか、4 桁で作っていて落ちたら、**まだ本物の D1 に当てていない側**の時刻を取り直します。当て済みのファイルの名前・中身は変えません（D1 は当てたファイルを名前で覚えているので、名前を変えると、もう一度当てようとする）。
- 両方とも当て済みで変えられないときだけ、`test/core/support/migrations.ts` の `APPLIED_OVERLAPS` にファイル名を足して許します。今は `0029_fewer_writes.sql` と `0029_rest_notice.sql` の 2 つです。例外はファイル名で持つので、同じ番号に 3 つめを足すと落ちます。

**当てる前に、書く行数を見積もります（Issue #299）。** D1 の無料枠の書き込みは 1 日 100,000 行で、索引に書く行も 1 行と数えます。表の作り直し・索引の作り直し・行の埋め直しをするマイグレーションは、1 回で上限に当たり、0 時 UTC まで記録を書けなくなることがあります。当てる前に見積もりを出し、1 日の残り（100,000 行から、Cloudflare のダッシュボードの D1 で見る今日の書き込みを引いた値）と比べます。超えるなら、ファイルを分けて、日をまたいで当てます。

```bash
# 見積もりに要る表の行数を取る（queries/table-row-counts.sql は見本。見積もるファイルに合わせて表を並べ直す）
# --file ではなく --command で流す（--remote --file は取り込みの API を使い、SELECT の行を返さない）
npx wrangler d1 execute routines-metrics --remote --json --command="$(cat queries/table-row-counts.sql)" > counts.json
# 見積もる（行数は --rows 表=行数 でも渡せる。migrations/ の外のファイルは --schema-dir migrations を足す）
node --experimental-strip-types scripts/estimate-d1-writes.ts migrations/00NN_xxx.sql --rows-file counts.json --remaining <1 日の残り>
```

道具は D1 にも外のサービスにもつながず、ファイルを読むだけです。`WHERE` は見ず表のすべての行を数えるので、見積もりは多めに出ます。行数が渡されていない表があると、その表の名前を出して止まります（終わりの値 1）。合計が `--remaining` を超えると、終わりの値が 2 になります。

2 つめのリポジトリに分けて配る（D1 は共有する）ときの手順・設定の値・秘密の値・Webhook・キューの名前の付け方は、`docs/design/repositories.md` にあります（Issue #135）。新しいリポジトリを足す流れと、キュー・ラベル・Webhook を作るスクリプトは、`docs/runbooks/add-repository.md` にあります（Issue #349）。

## GitHub の Webhook を置く

リポジトリの Webhook の送り先を `https://<Worker の URL>/github`、Content type を `application/json`、Secret を `GITHUB_WEBHOOK_SECRET` と同じ値にします。出来事は、Issues・Pull requests・Pull request reviews・Issue comments・Check runs・Check suites・Sub issues・Issue dependencies・Statuses を選びます。

Statuses は、draft の PR の commit status（Qlty や配りのサービスが付ける、チェックでない合否）が終わったときに、見直して Ready にするのに使います（届かなくても、毎時の突き合わせが拾います）。前から動いている Webhook には、持ち主が足します。GitHub App で受けているなら、App の Repository permissions の Commit statuses を Read-only にし、Subscribe to events で Status を選び、App を入れたアカウントで増えた権限を承認します。承認するまで、非公開のリポジトリでは commit status を数えずに、今までどおりチェックだけで Ready にします。読めていないことは、見直しの記録に残ります。

```bash
npx wrangler d1 execute routines-metrics --remote --command \
  "SELECT repository, MAX(at) AS last_at, detail FROM plan_shadow WHERE outcome = 'ok' AND detail IS NOT NULL GROUP BY repository, detail"
```

Sub issues は、閉じた親の Issue に開いた子が足されたときに、自動で閉じた親を開け直すのに使います（届かなくても、毎時の突き合わせが拾います）。前から動いている Webhook には、持ち主が Sub issues を足します（`scripts/provision-repository.ts` は「足りない出来事」と出すだけで直しません）。Webhook を GitHub App で受けているなら、App の Subscribe to events にも Sub issues を足し、Repository permissions の Issues が足りているかを確かめます。足した後、Webhook の Recent Deliveries で `sub_issues` の `sub_issue_added` の実物の本文を開き、`sub_issue`（`number`・`state`）と `parent_issue`（`state`）の欄があることを確かめます（オーケストレーターは GitHub の文書の形で読む）。

Issue dependencies は、Issue の前提（Blocked by）を外したときに、待っていた Issue をすぐに見直すのに使います（届かなくても、毎時の突き合わせが拾います）。前から動いている Webhook には、持ち主が Issue dependencies を足します。Webhook を GitHub App で受けているなら、App の Subscribe to events で Issue dependencies を選びます（要る権限は Repository permissions の Issues の Read だけなので、増やしません）。足した後、別のリポジトリの Issue を前提に付けて外し、Webhook の Recent Deliveries で `issue_dependencies` の `blocked_by_removed` の実物の本文を開いて、`blocked_issue` に `number`・`state`・`repository_url` があり、`repository_url` が `repository` と同じリポジトリを指すことを確かめます（オーケストレーターは GitHub の文書の形で読み、合わなければ何もせずに毎時の突き合わせに任せる）。

## 秘密の値を置く

秘密の値は、ファイルに書きません。`wrangler.jsonc` の `secrets.required` には名前だけを書きます。値は Worker の GitHub の環境の Secrets に `WORKER_SECRET_<名前>` で置き、配りが入れます（[docs/runbooks/deploy.md](deploy.md)）。手元で試すときは `.dev.vars` に書きます（`.gitignore` 済み。commit しない）。

名前・要るか・使いみちは `src/repository/core/env-names.ts` の `ENV_NAMES` にあります（`GET /state` の `missingEnv` が、足りない名前を出します）。Routine の側にも同じ値を置くもの（`SIGNAL_KEY`・`ROUTINE_CLAIM_KEY` など）は [docs/runbooks/live.md](live.md) の「値の対応」にあります。

- `GITHUB_WRITE_TOKEN` は、Issues と Pull requests の書き込みの権限が要ります。門のチェックが付かない PR に空の commit を積む（[director.md](../design/director.md) の Issue #878 の節）には、Contents の書き込みも要ります。PR のブランチに土台を取り込む（`update-branch`）のも、GitHub の文書の上ではこの権限で足ります（GitHub App のトークンなら Contents の書き込みも要ります。実地では確かめていないので、`update-branch` が 403 になったら Contents の書き込みを足します）。書き込みの権限が要るのはこれだけで、読むだけの `GITHUB_READ_TOKEN` とは分けます。
- GitHub を読むのは、GitHub App（`GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY` の 2 つで 1 組）か `GITHUB_READ_TOKEN` です。App があれば App を先に使います。
  - **非公開のリポジトリは App にします。** PR のチェックの結果（check-runs）は、公開のリポジトリなら権限なしで読めますが、非公開では Checks の read が要り、fine-grained の個人のトークンにはその権限がありません（classic のトークンの `repo` なら読めるが、書き込みまで持つ）。読めないと、開いた PR のある Issue の見直しが 403 で失敗し続けます。
  - App は、Repository permissions を Contents の Read-only、Checks・Issues・Pull requests の Read and write、Commit statuses の Read-only にし（App があれば、オーケストレーターは GitHub への書き込みと AI の PR を作るのも App でします。下の 2 つ。Contents は、土台とブランチを比べる読みに要る。Webhooks の Read-only も足すと、下の「落とした Webhook の配達を数える」が App のトークンでも働く）、Webhook は Active を外して作り（台帳で指すなら、[app-webhook.md](app-webhook.md) の手順で向けてから Active を入れる）、見るリポジトリにだけ入れます。App ID を `GITHUB_APP_ID`（変数）、生成した秘密鍵（`.pem` の中身をそのまま）を `GITHUB_APP_PRIVATE_KEY`（秘密の値）に置きます。インストールの ID は置きません（対象のリポジトリから引く）。
  - App のトークンを作れないとき（鍵が読めない・App が入っていない）は、理由を Worker のログに出して `GITHUB_READ_TOKEN` に倒します。
  - 読むトークンは、App に入っている権限のうち読むもの（Checks・Commit statuses・Contents・Issues・Metadata・Pull requests・Webhooks）だけを、read で頼んで作ります。下の書き込みの権限を App に足しても、読むトークンは読むだけです。
- GitHub に書くのも、同じ App です。App の Repository permissions の Issues と Pull requests が Read and write なら、オーケストレーターは書くたびに、使い道の権限だけに絞ったインストールのトークンを作って書きます（`src/dispatch/core/write-permissions.ts`）。書き手は `<App の slug>[bot]` になります。
  - PR のブランチに土台を取り込む（`update-branch`）トークンは、Contents の書き込みも頼みます。App の Contents を Read-only のままにすると、このトークンを作れず、`update-branch` は `GITHUB_WRITE_TOKEN` で書きます（Contents の書き込みを App に入れるかは、リポジトリごとに決めます。入れると、App のトークンでブランチに push できるようになります。土台が `.github/workflows/` を変えた後の取り込みは、Workflows の権限が無い App のトークンでは断られる見込みで、実地では確かめていません。断られても `GITHUB_WRITE_TOKEN` には倒れないので、入れるなら Workflows の書き込みも足すかを確かめてからにします）。
  - 非公開のリポジトリの PR を自動で Ready にするにも、App に Contents の書き込みが要る見込みです（読み取りだけでは断られた。GitHub の文書には無い。Issue #1679）。足すと、App のトークンでブランチに push できるようになります。足さなければ、Ready にするトークンは Pull requests の書き込みだけで作ります。公開のリポジトリはそれで Ready になり、非公開のリポジトリでは断られて、人が「Ready for review」を押します。
  - 第三者役が片付いたレビューのスレッドを閉じる（`REVIEW_THREAD_JUDGE`。[worker.md](../design/worker.md) の「判定をスレッドに書く」）にも、App に Contents の書き込みが要る見込みです（公開の報告による。GitHub の文書には無い。Issue #1640）。足さなければ、返信だけが付き、スレッドは開いたまま残って、Slack に知らせが出ます。
  - App に権限が無い・トークンを作れないときは、理由を Worker のログに出して `GITHUB_WRITE_TOKEN` に倒します（Ready にするときは、上のとおり、先に Pull requests の書き込みだけのトークンに倒す。レビューのスレッドへの返信と、閉じるのは倒さない）。
  - GitHub に書く資格は、App の 2 つか `GITHUB_WRITE_TOKEN` のどちらかがあれば配れます（どちらも無ければ、配りが止まり、`GET /state` の `missingEnv` の `required` に App の名前が出ます）。配りが見るのは値があるかだけで、App に書き込みの権限があるかは見ません。`GITHUB_WRITE_TOKEN` を外すのは、App の名前で書かれたのを Issue で確かめてからにします（外した後に App で書けないと、書き込みは再試行の末に捨てられます）。外すと、`update-branch` も App で書くので、Contents の書き込みが要ります。
  - 権限を足したら、App を入れたアカウントで、増えた権限を承認します（承認するまで、インストールの権限は前のまま）。
- 読み書きの App があれば、AI の PR もその App が作ります（App には Pull requests の Read and write と Contents の Read-only が要ります）。`GITHUB_PR_APP_ID` は置きません。秘密鍵は `GITHUB_APP_PRIVATE_KEY` を使います。
  - **Pull requests を Read-only にした App を置いている Worker は、配る前に Read and write に上げ、増えた権限を承認します。** `GITHUB_APP_ID` と秘密鍵があれば、オーケストレーターは `/claim` で PR を App に任せると答えます。権限が無いと `/done` が 502 になり、Routine は自分で PR を作らないので、実装の回が失敗で終わります（`GITHUB_WRITE_TOKEN` には倒れません）。
  - PR の作者は `<App の slug>[bot]` になります。見るリポジトリの `.mergify.yml` の `author=` は、この名前に合わせます。Mergify がマージするのは bot の PR だけです。人の名義の PR は、持ち主のものも必須チェックで止まるので、下の「人の名義の PR を、bot の名義で作り直す」のとおりに作り直します。
  - bot の PR が `.github/CODEOWNERS` のパスに当たるか、チェック `merge-approval`（変更の区分。`docs/jobs/classify.md`）が成功でないと、Mergify は持ち主の Approve の後にだけ列に入れます（`.mergify.yml` の `default`）。Approve の後に PR の中身が変わったら、本体の Worker が Approve を外して頼み直します（[worker.md](../design/worker.md) の「Approve の後に中身が変わった PR の承認を外す」。App の Pull requests の Read and write と Contents の Read-only で足ります）。GitHub の「Dismiss stale pull request approvals when new commits are pushed」は要りません。前に main の ruleset（Settings → Rules → Rulesets）で有効にしていれば、切ります（残すと、土台を取り込んだだけでも Approve が消える）。
  - 危険度の高い Issue の PR で、実装した人（回の持ち主）にレビューを頼むには、App が PR を作る必要があります。作者が持ち主の PR では、GitHub は作者その人にレビューを頼ませないので、頼まずに D1 の `pull_people_writes` に `skipped`（`author`）を残します。
  - PR を別の App に作らせるときだけ、`GITHUB_PR_APP_ID`（変数）に、その App の ID を置きます。
  - 別の App にするなら、`GITHUB_PR_APP_PRIVATE_KEY`（秘密の値）も置きます。
  - Routine は、GitHub への呼び出しの資格をクラウドの中継が持ち主のものに差し替えるので、自分で PR を作ると作者が持ち主になります。持ち主は自分の PR を Code Owner として Approve できません。そのため、Routine は push だけして、オーケストレーターが PR を作る App で draft の PR を作ります（作者は `<App の slug>[bot]`）。App の ID と秘密鍵がそろっていないと、AI の実装は始まる前に止まり、Issue で値を置くよう頼みます。
  - 別の App にするときは、Repository permissions は Pull requests の Read and write と Contents の Read-only だけにし（Contents が無いと、トークンを作れず、`/done` が 502 になる。前に Pull requests だけで作った App は、配る前に足し、増えた権限を承認する）、Webhook は Active を外して作り、オーケストレーターが PR を作るリポジトリにだけ入れます。分けると、PR を作る鍵が漏れても、コードを読めて PR を作れるだけで済みます（トークンは、どちらの形でも使うたびに使い道の権限に絞って作る）。
- `GITHUB_READ_TOKEN` は、公開のリポジトリなら Issues・Pull requests の read で足ります。リポジトリの Webhooks の read を足すと、オーケストレーターが書けない状態から戻ったときに、落とした Webhook の配達を数えます（無ければ `/state` の `catchUp.last.unreadable` が `forbidden`。`docs/design/director.md`）。Webhook を GitHub App で受けているときは、App の Webhook の配達を App の JWT で読むので、この権限が無くても数えます（App の Webhook の URL が受け口の `/github` を指していること）。
- `ROUTINE_FIRE_PORTS_<ログイン名>` の形は `docs/design/routines.md` にあります。

## フックの知らせを有効にする（持ち主の作業）

`.claude/settings.json` の `PostToolUse`・`Notification`・`Stop`・`SessionEnd` が `.claude/hooks/notify.mjs` を動かします。送り先と鍵の値が無い環境では何もしないので、値を置いた環境だけが知らせます。

1. クラウドの環境（Routine の環境と、このリポジトリを開発するセッションの環境）の環境変数に、`FACTORY_SIGNAL_URL`（受け口の URL）と `FACTORY_SIGNAL_KEY`（`SIGNAL_KEY` と同じ値）を置きます。任意で `FACTORY_ISSUE`・`FACTORY_ROUND` も置けます。値はファイルに書きません。
2. 環境のネットワークを絞っているときは、受け口のホストを許可に足します。
3. 次に始まったセッションから知らせが届きます。D1 の `session_signals` に、そのセッションの `alive`・`stop`・`end` の行が入るのを確かめます。

## クラウドの環境の Node を、CI と同じ 26 にする（持ち主の作業）

クラウドのセッションの既定の Node は 22 で、CI は 26 です。22 のままだと、CI で通るテストの一部が落ち、`local-ci.json` の検査のうち Node を使うものは「版が違う」と記録されて、CI と比べられません。

1. どの環境にも、セットアップスクリプトとして下の同じ 1 本を貼ります（環境の設定の今の中身と置き換えます）。置くのは、人と進めるセッションの環境と、Routine の環境の両方です。環境ごとに違うと、環境を足すたびに何を入れるかを考え直すことになります。もとのスクリプトにリポジトリだけの準備があれば、置き換える前に、下の分け方でリポジトリの側へ移します。

   - 環境のスクリプトには、どのリポジトリでも使う道具だけを置きます。環境とリポジトリの結び付きを外しても、どのリポジトリでも動くように、スクリプトの中でリポジトリのファイルは読みません。
   - 依存の導入や DB の用意など、そのリポジトリだけの準備は、リポジトリのスクリプトに置き、そのリポジトリの AGENTS.md に「最初に流す」と書きます。`SessionStart` フックは、プロジェクトのスレッドと、リポジトリが 2 つ以上のセッションでは動かないためです（[公式の説明](https://code.claude.com/docs/en/cloud-environments#limitations-in-cloud-sessions)）。

   ```bash
   #!/bin/bash
   # どの環境にも同じものを貼る。リポジトリごとの準備は、ここに書かず、リポジトリの側に置く。
   # 別の bash に渡す（|| の左の ( ) では set -e が効かず、ハッシュが合わなくても先へ進む）
   bash -euo pipefail <<'INSTALL' || echo "Node 26 を入れられなかった（既定の Node のまま始める）" >&2
   base=https://nodejs.org/dist/latest-v26.x
   work=$(mktemp -d)
   trap 'rm -rf "$work"' EXIT
   cd "$work"
   get() { curl -fsS --retry 3 --connect-timeout 10 --max-time 90 -O "$1"; }
   get "$base/SHASUMS256.txt"
   file=$(awk '/linux-x64\.tar\.xz$/ { print $2 }' SHASUMS256.txt)
   get "$base/$file"
   grep " $file\$" SHASUMS256.txt | sha256sum -c -
   # 別の場所で組み立て、動くと分かってから入れ替える（途中で失敗しても、前の Node 26 が残る）
   new=/opt/node26.new
   rm -rf "$new"
   mkdir -p "$new" /root/.local/bin
   tar xJf "$file" -C "$new" --strip-components=1
   # npm install -g の置き先を、PATH の通った /root/.local にする（無いと、入れた道具が見つからない）
   echo "prefix=/root/.local" >> "$new/lib/node_modules/npm/npmrc"
   "$new/bin/node" --version
   rm -rf /opt/node26
   mv "$new" /opt/node26
   for name in node npm npx; do ln -sfn "/opt/node26/bin/$name" "/root/.local/bin/$name"; done
   INSTALL
   exit 0
   ```

2. ネットワークを絞っている環境では、`nodejs.org` を許可に足します（既定の許可には入っています）。
3. 新しいセッションで、`node --version` が `v26` で始まることと、`pnpm test` が通ることを確かめます。22 のままなら、セットアップスクリプトの出力に「Node 26 を入れられなかった」と出ていないかを見ます。失敗した結果も控えに残り、後のセッションに使い回されることがあるので（[公式の説明](https://code.claude.com/docs/en/cloud-environments#environment-caching)）、スクリプトを少し変えて保存し、流れ直させます。

`/root/.local/bin` に置くのは、セッションの `PATH` で、もとの Node 22 より前にあるためです。ログインシェル（`bash -l`）では 22 のままです。取れなくても 0 で終えるのは、nodejs.org の一時的な失敗でセッションを始められなくしないためです。CI の Node の版を上げるときは、スクリプトの版と `/opt/node26` も合わせます。

## プロジェクトのスレッドでも、フックを動かす（持ち主の作業）

プロジェクトのクラウドのスレッドは、リポジトリの `.claude/settings.json` のフックを動かしません（[公式の表](https://code.claude.com/docs/en/claude-projects#what-threads-pick-up-from-your-repositories)）。そのままだと、push の前の検査が流れず、レビュー役の合格も記録されません。claude.ai のアカウントに入れたプラグインのフックは動くので、`.claude/hooks/prereview-bridge/` が、clone の `settings.json` を読んで同じフックを動かします。リポジトリの中で始めた手元の端末と、リポジトリが 1 つのクラウドのセッションでは何もしません（2 回流さないため）。代わりに動かすのはフックだけで、`settings.json` の `permissions` と `env` は効きません。フックも、`type` が `command` で、`if`・`args`・`async`・`onFailure` の無いものだけです。clone が 2 つ以上あるときは、今の場所（コマンドが `cd` で始まれば、その先）の clone と、`git -C`・`gh` の相手から読めた clone のフックを動かします。相手を決められないコマンドでは、ありうる clone のどれも動かします。レビュー役の合否を残せるのは、スレッドを始めた場所のすぐ下（クラウドの既定の置き場）か、今の場所の clone だけです。clone は `origin` の URL で見分けるので、`github.com` を直に指さない URL（SSH の別名のホストなど）の clone では動きません。このリポジトリの clone は、始めた場所か今の場所の、そのものかすぐ下にあるときだけ動きます。このリポジトリの clone が 2 つ以上あると、このリポジトリのレビュー役（`factory-prereview`）の合否は、今の場所に近い 1 つにだけ残ります（プラグインが、見た commit で clone を選ぶのは `prereview` の返事だけのため）。

**効くのは、オーケストレーターの入ったリポジトリだけです。** 本体の Worker（`GET /installed`）に聞き、入っていると分かったものだけを動かします。このリポジトリだけは、聞かずに動かします。`settings.json` のコマンドをそのまま実行するので、確かめられないときは動かしません。確かめるのはリポジトリだけで、ブランチは見ません。外の人の PR のブランチを取り出すと、その `settings.json` のコマンドも、セッションの環境変数を持ったまま動くので、スレッドでは取り出しません。submodule は、`origin` をリポジトリの中身が決めるので、入っているリポジトリのものでも動かしません。落としてきた圧縮ファイルに `.git` が入っていると見分けられないので、出どころの分からないものは、スレッドでは広げません。確かめられないときは push の前に、理由が Claude に伝わります。Worker を止めている間（`paused`）も、入っていないと読むので動きません。答えは clone の `.git/prereview-bridge.json` に、入っていれば 1 時間、入っていなければ 10 分、確かめられなければ 1 分覚えます（消すと聞き直す）。

ほかのリポジトリで効かせるには、プロジェクトの環境に次の 2 つが要ります。Worker は自分のアカウントのリポジトリしか知らないので、そのリポジトリを受け持つ Worker にします。

- 環境変数 `FACTORY_WORKER_URL`: Worker の URL。
- ネットワークの許可: Worker のホスト。

1. リポジトリの一番上で `(cd .claude/hooks/prereview-bridge && zip -r /tmp/prereview-bridge.zip .)` を流します。
2. [Customize > Plugins](https://claude.ai/customize/plugins) の「Add > Upload plugin」で zip を上げ、有効にします。前の版があれば外します。
3. 新しいスレッドで、`pnpm install` の前に `git push --dry-run` を流し、「依存（node_modules）が無い」と断られるのを確かめます。ほかのリポジトリでは、レビュー役に差分を見せた後、手で記録を残さずに `git push` が通るのを確かめます。

上げ直すのは、`.claude/hooks/prereview-bridge/` を変えたとき（どれかのリポジトリの `settings.json` に、`hooks/hooks.json` に無い種類の出来事か道具を足したときを含む）だけです。フックの中身や `settings.json` の変更は、clone から読むのでそのまま効きます。

### push の前の検査が終わらなかったとき

検査が終わらなかった push は断ります。Claude Code は、時間切れになったフックと、2 のほかの番号で終わったフックでは、操作を止めません（[公式の説明](https://code.claude.com/docs/en/hooks)）。そこで、フックの側で 2 にして終えます。

- **時間切れ**: `push-check.mjs` は、検査の全部で 270 秒を過ぎると自分で止め、どの検査の途中だったかを出します。`settings.json` の期限（300 秒）より先に断るためです。
- **異常終了**: 読み込みの失敗・強制終了・`node` が無いときは、呼び元の `push-check.sh` が断ります。commit を送るコマンドかどうかを文字の並びだけで見るので、壊れている間は `git stash push` のような紛らわしいコマンドも断ります。

`settings.json` の `onFailure: "block"` は使いません。matcher が `Bash` なので、壊れると `ls` まで止まり、`onFailure` の付いたフックは上のプラグインが動かさないためです。終了コード 2 は `onFailure` より前（v2.1.295 より前）の版でも効くので、版をそろえる必要も、プラグインを上げ直す必要もありません。

それでも通るのは、`push-check.sh` ごと打ち切られたときと、`sh` が動かないときです。`push-check.sh` の無い古いブランチでは、前と同じに `push-check.mjs` を直に動かすので、検査が落ちれば断り、終わらなければ通ります。そのときも、PR の CI とマージの列が同じ検査を流します。

## オーケストレーターの入ったリポジトリで、bot の名前で PR を作る（持ち主の作業・試し）

下の「人と進めるセッションを、自動の回とそろえる」の手順は、このリポジトリの `AGENTS.md` とスクリプトに頼ります。`.claude/hooks/factory-pull/` のプラグインは、同じことを、手順（スキル）と、`gh` や GitHub の MCP（コネクタ）での PR 作りを止めて案内するフックで、オーケストレーターの入ったリポジトリならどこでもできるようにします。

**効くのは、オーケストレーターの入ったリポジトリだけです。** 配るのは組織でも、フックが PR を作るたびに Worker（`GET /installed`）に聞き、台帳に無い・App を外した・止めているリポジトリと、`FACTORY_WORKER_URL` の無い環境では何もしません。Worker に聞けないとき（届かない・5xx など）は、どのリポジトリでも PR 作りだけを断り、時間をおいて流し直させます。スキルの説明の 1 行だけは、どのリポジトリの一覧にも出ます。リポジトリを台帳に足せば効き始め、足すときの作業は増えません。

リポジトリの `.claude/settings.json`（`extraKnownMarketplaces`・`enabledPlugins`）で有効にする形にはしません。クラウドのセッションは、信頼を確かめる画面を出せないので、リポジトリが指す配布元を足さないためです（[公式の説明](https://code.claude.com/docs/en/plugins/loading)）。手元でも、入れる操作が人ごとに要ります。

1. 版のタグを checkout し、`(cd .claude/hooks/factory-pull && zip -r /tmp/factory-pull.zip .)` で zip を作ります。0.21.0 までのプラグインは、入っていないリポジトリでも止めるので配りません。
2. 組織に配るなら、Owner が [Plugins & skills](https://claude.ai/admin-settings/skills?tab=inventory) の Add > Upload a plugin で zip を上げ、行のメニューの Default access を Required（全員に入り、外せない）か Installed by default（外せる）にします。上げ直すときは、行のメニューの Upload new version です。自分だけで試すなら、上と同じ画面で zip を上げます。自分に入れたものは、組織に配る前に[自分のプラグイン](https://claude.ai/customize/plugins/yours)から消します。

   管理設定（`extraKnownMarketplaces`・`enabledPlugins`）では配りません。プロジェクトのスレッドに届くと公式の文書に書かれていないためです。claude.ai に上げたプラグインは、スレッドの始まりに入ります（[公式の説明](https://code.claude.com/docs/en/plugins/loading)）。claude.ai の「Sync from GitHub」も、非公開のリポジトリしか受けないので使いません（[公式の条件](https://claude.com/docs/plugins/org-sync)）。

3. 環境ごとに、下の「人と進めるセッションを、自動の回とそろえる」の 1 と 2 の鍵と値を置きます。鍵は、どの環境でも同じ値です。環境を使える人は全員、その鍵を読め、この鍵を置いた Worker の台帳にあるリポジトリすべてに draft の PR を作れます。Worker は、だれが頼んだかを確かめません。
4. 新しいスレッドで `claude plugin list` に `factory-pull@synced` が loaded と出ることと、小さな PR の作者が bot になることを確かめます。
5. GitHub のコネクタのあるスレッドでは、コネクタで PR を作らせ、止まることも確かめます。当てるのは、名前の終わりが `__create_pull_request` の道具だけです（GitHub の公式の MCP サーバーの名前。コネクタでの名前は確かめていません）。止まらなければ、そのスレッドに出る道具の名前に、`.claude/hooks/factory-pull/hooks/hooks.json` の matcher と `.claude/hooks/factory-pull/scripts/guard.mjs` の関数 `isPullTool`（名前の始まりが `mcp__`、終わりが `__create_pull_request` かを見る）を合わせます。

bot で作れないときに `gh` へ切り替える案内を無くした版（Issue #2260）を配ったら、プラグインの zip を上げ直し、上の 4 と 5 を新しいスレッドで確かめます。上げ直すまでは、前の版が `gh` での作り方を案内し続けます。

このプラグインは、会話で PR の承認を頼む文とカード（道具の名前の終わりが `post_message`・`edit_message`・`request_decision`）に、「何が変わるか」「決めること」「おすすめ」のどれかが無いときも止めます。次のことに気を付けます。

- 前の版を入れてあるなら、プラグインの上げ直しが要ります（下の差分で見る）。
- 会話の取りまとめ役のセッションでもプラグインのフックが動くかは、確かめていません。上げ直した後に、番号と題だけで承認を頼ませ、止まるかを見ます。
- 止めるのは、直接の頼み（「承認してください」「承認してよいですか」など）と、「PR #12 は承認待ちです」のように言い切る文だけです。「承認待ちは PR #12 です」「承認依頼です」のようなほかの言い方は通ります。頼むものの無い報告まで止めると、書き直しようがないためです。
- PR の URL が無く番号だけの頼みは、作業ディレクトリの `origin` でリポジトリを決めます。`origin` を読めない場所（clone の無い取りまとめ役など）では、止まらずに通ります。
- 見るのは見出しか行の頭の語があるかだけで、中身が伝わるかは見ません。1 つの文で複数の PR を頼むときも、文全体で 1 回だけ見ます。

入っている版は、`claude plugin list` の `factory-pull@synced` の Version で見ます。zip を作った版のタグから `v` を除いた番号です。`unknown` なら、番号が入る前の版（0.27.0 まで）の zip なので、上げ直します。

番号は、プラグインの中身が同じでも、版が出るたびに上がります。上げ直すのは、このリポジトリの clone で `git fetch --tags origin` をしてから次を流し、`plugin.json` の `version` のほかにも差があるときだけです。

```bash
git diff v<入っている版> v<最新の版> -- .claude/hooks/factory-pull
```

## 手元の検査の記録が無い push を断り、記録を PR に残す（持ち主の作業・試し）

`.claude/hooks/local-ci/` のプラグインは、一番上に `local-ci.json` のあるリポジトリで、手元の検査を流して記録を残す手順（スキル）と、記録の無い push を断るフック、記録を PR のコメントに書くフックを足します。手元と CI の答えを比べるための記録で、CI は減りません。

**断る・コメントを書くのは、台帳の設定 `LOCAL_CI_MODE` が `observe` のリポジトリだけです。** Worker（`GET /local-ci`）に聞き、値が無い・届かないなら何もしません。選ぶまでは `off` なので、プラグインを入れただけでは、どのリポジトリの push も断られず、コメントも付きません。リポジトリを管理する人が、管理画面の「動かし方と枠」の「手元の検査（Local CI）」で選びます。断られて困ったら、同じ所で `off` に戻します。止めた（`paused`）間は、`observe` でも効きません。

コメントは、記録の置き場（clone）ごとに 1 つで、公開の PR では誰でも読めます。載るのは、commit と土台の SHA・検査の id・合否・数えなかった理由の種類・秒数・道具の版・CI のジョブの名前・流した時刻・全部流したかの印と、検査が知らせたときだけ、流したテストの範囲と件数です。検査の出力とコマンドは載りません。`local-ci.json` の `id` と `jobs` はそのまま載るので、秘密の値や手元のパスを書かないでください。

このリポジトリでは、同じフックが `.claude/settings.json` からも動きます。プロジェクトのスレッドでも、上の `prereview-bridge` が代わりに動かすので、このプラグインは要りません。要るのは、フックを `settings.json` に持たないほかのリポジトリです。両方が動いても、断るのも書くのも、先の 1 つだけです。

1. 版のタグを checkout し、`(cd .claude/hooks/local-ci && zip -r /tmp/local-ci.zip .)` で zip を作ります。
2. 上の節の 2 と同じ画面で上げます。環境には `FACTORY_WORKER_URL` と、Worker のホストの許可が要ります。Worker の鍵は要りません。コメントを書くには、PR にコメントできる資格の入った `gh`（`/usr/local/bin`・`/usr/bin`・`/opt/homebrew/bin` のどれか）も要ります。push したかは `origin` の追跡ブランチで見るので、1 本のブランチだけを追う clone（`--single-branch`・`--depth 1` の既定）では、コメントが付きません。
3. 対象のリポジトリの一番上に `local-ci.json` を置きます（形は、このリポジトリのものに合わせる）。変更に関わるテストだけを流す検査は、環境変数 `LOCAL_CI_SCOPE_FILE` のファイルに `{"scope":"changed","tests":<件数>}`（全部流したなら `all`）を書くと、記録に残ります。書かなくてもかまいません。
4. `observe` を選んだリポジトリの新しいスレッドで、commit した後に `git push` を流し、「手元の検査の記録が無い」と断られるのと、出てきたコマンドを流した後に送れるのを確かめます。`--dry-run` は何も送らないので、断られません。PR を作ってターンが終わると、「手元の検査の記録」のコメントが 1 つ付きます。

上げ直すかは、`factory-pull` と同じに、`git diff v<入っている版> v<最新の版> -- .claude/hooks/local-ci` で見ます。

## 人の名義の PR を、bot の名義で作り直す

このリポジトリでは、人の名義の PR は `main` に入りません（`.mergify.yml`。理由は [worker.md](../design/worker.md) の「`POST /pull`」）。ブランチはそのまま使えます。

1. 人の名義の PR を閉じます。開いたままだと、同じブランチの PR として、その PR が返ります。
2. 下の「人と進めるセッションを、自動の回とそろえる」の値があるセッションで、同じブランチを取り出し、閉じた PR の題と本文で `scripts/open-pull.ts` を流します（書き方は `AGENTS.md`）。Artifacts の証拠と、返事の要るレビューのスレッドは、新しい PR に移りません。

Worker や Mergify が動かず、急いで直すときだけは、持ち主が PR の画面から、規則を迂回してマージできます（main の ruleset の bypass に、管理者を「PR だけ」で残しているため）。

## OTLP の受け口を使う（持ち主の作業）

1. Worker の GitHub の環境の Secrets に `WORKER_SECRET_OTLP_KEY` で鍵を置き、配ります（影なら無くても配れるので `secrets.required` には書かない。置かなければ受け口はすべて断る）。**`live` にするなら要ります。** 動いている回の生存の知らせは、OTLP の記録か上のフックの知らせから取ります。フックの知らせを足していなければ、ほかに取る所が無く、動いている回が期限切れになって出し直されます。
2. Routine の環境に、次の環境変数を置きます。

| 環境変数                              | 値                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_ENABLE_TELEMETRY`        | `1`                                                                                       |
| `OTEL_LOGS_EXPORTER`                  | `otlp`                                                                                    |
| `OTEL_METRICS_EXPORTER`               | `otlp`                                                                                    |
| `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` | `1`（トレースを出す。ベータ）                                                             |
| `OTEL_TRACES_EXPORTER`                | `otlp`（トレースを `/v1/traces` へ送る）                                                  |
| `OTEL_EXPORTER_OTLP_PROTOCOL`         | `http/json`                                                                               |
| `OTEL_EXPORTER_OTLP_ENDPOINT`         | `https://<Worker の URL>/otlp`（送り手が `/v1/logs`・`/v1/metrics`・`/v1/traces` を足す） |
| `OTEL_METRICS_INCLUDE_REPOSITORY`     | `true`（必須。無いと、人と進めるセッションの費用がどのリポジトリのものか分からない）      |
| `OTEL_RESOURCE_ATTRIBUTES`            | 任意。`factory.issue=<Issue の番号>,factory.round=<回>`                                   |

3. 鍵は環境変数 `OTEL_EXPORTER_OTLP_HEADERS` に `Authorization=Bearer <OTLP_KEY>` の形で置きます。ネットワークの秘密の値では届きません。Claude Code の記録の送信は代理を通らず、秘密の値が付かないためです（[公式の説明](https://code.claude.com/docs/en/cloud-environments#requests-that-never-get-the-credential)）。環境変数は、その環境を使う人なら読めるので、公式は資格を置かず、組織で配る設定（server-managed settings）を使うよう勧めています。ここでは、環境を持ち主だけが使う個人のものにし、この鍵でできるのを記録を送ることだけにして（ほかの口と使い回さない）、環境変数に置きます。Worker のホストをネットワークの許可にも足します。

`OTEL_EXPORTER_OTLP_ENDPOINT` にリポジトリの頭（`/r/<owner>/<repo>`）は入れません。頭の無い受け口は、記録を、セッションが回を取ったリポジトリに結びます。回を取っていないセッションは、`OTEL_METRICS_INCLUDE_REPOSITORY` で付く作業フォルダのリポジトリに結びます（台帳にあるものだけ）。頭を入れると、同じ環境を使うほかのリポジトリの記録と生存の印まで、頭のリポジトリに届きます（[add-repository.md](add-repository.md) の「台帳に足す」の 4）。

## 人と進めるセッションを、自動の回とそろえる（持ち主の作業）

PR の作者を bot にし、費用を PR ごとに見られるようにします（理由は [worker.md](../design/worker.md) の「`POST /pull`」）。上の「OTLP の受け口を使う」が済んでいることが前提です。

1. 鍵を 1 つ作り（`openssl rand -base64 32`）、すべての Worker の GitHub の環境の Secrets に、同じ値を `WORKER_SECRET_SESSION_PULL_KEY` で置いて、配ります（Variables に置くと、公開のログに出ます）。GitHub の Secrets は読み出せないので、値はパスワードの管理の道具に控えます（後で足す Worker や環境にも同じ値を置くため）。同じ値にするのは、環境の作り方をそろえ、鍵の足りない環境から人の名義の PR が出るのを無くすためです（理由は [worker.md](../design/worker.md) の「`POST /pull`」）。
2. このリポジトリのプロジェクトだけが使うクラウドの環境を作ります。既定の環境に置くと、ほかの仕事のセッションの記録まで届きます。
   - 環境変数: `FACTORY_WORKER_URL` と、「OTLP の受け口を使う」の表の値（`OTEL_RESOURCE_ATTRIBUTES` は置かない）・`OTEL_EXPORTER_OTLP_HEADERS`。
   - ネットワークの許可: Worker のホスト。
   - 環境変数 `FACTORY_PULL_KEY`: 1 の鍵。
   - 前の手順で、ネットワークの秘密の値（Worker のホスト）に `X-Factory-Pull-Key` を置いた環境では、それを消します。環境変数とどちらが届くかを確かめていないためです。
3. プロジェクトの設定の Environment で、その環境を選びます。新しいスレッドから効きます。
4. 手元の Claude Code には、同じ環境変数と `FACTORY_PULL_KEY`・`OTEL_EXPORTER_OTLP_HEADERS`（`Authorization=Bearer <OTLP_KEY>`）を、リポジトリの外（シェルの設定など）に置きます。
5. 新しいスレッドで小さな PR を作り、作者が bot になることと、`queries/session-costs.sql` に PR の行が出ることを確かめます。作業の種類は、セッションが `AGENTS.md` のとおりに自分で伝えるので、足す設定はありません。

鍵を替えるとき（漏れたときなど）は、すべての Worker の GitHub の環境の Secrets を替えて配り、終わったらすぐに、すべてのクラウドの環境の `FACTORY_PULL_KEY`（まだネットワークの秘密の値で置いている環境は、上の 2 のとおり環境変数に移す）と、手元の Claude Code の値を替えます。Worker は 1 つずつ配られ、鍵は 1 つしか受けないので、替え終わるまでの間と、替える前に始まったスレッドでは、bot の名義で PR を作れません（401）。401 のセッションは PR を作らずに止まり、ブランチを残して、頼んだ人に伝えます。替え終わったら、新しいスレッドで同じブランチを取り出し、同じコマンドを流し直します。
