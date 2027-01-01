# 複数のリポジトリを受ける（Issue #135・Epic #746）

同じコードを、GitHub のアカウントごとに配り、1 つの Worker で同じアカウントのリポジトリを受けます。D1 は 1 つを共有し、記録の表にリポジトリの列（`repository`。`owner/name`）を足して、リポジトリをまたいで分析できるようにします。

この文書の値（リポジトリの名前・キューの名前・URL）は、どれも作り物です。本物の値は、リポジトリに書きません。

新しいリポジトリを足す流れ（どの段でどの文書を読むか・キューとラベルと Webhook を作るスクリプト）は、[add-repository.md](../runbooks/add-repository.md) にあります。

今の仕組みで動いている別のリポジトリに、まず影（書き込みと起動をしない）で並べて入れるときは、[shadow.md](../runbooks/shadow.md) の手順に従います。

## 決めたこと

- コードは 1 つです。Worker・Durable Object（オーケストレーター）・Queues は、**GitHub のアカウント（個人・組織）ごとに 1 組**です（Epic #746 の波 2。2026-12-21 に決めた）。1 つの Worker が、同じアカウントのリポジトリをいくつも受けます。オーケストレーターは、リポジトリごとに 1 つずつです（Durable Object の名前で分ける）。
- 前は、Worker もリポジトリごとに分けていました（Issue #135）。変えたのは、GitHub App の Webhook の送り先が App ごとに 1 つだけだからです。App を入れるだけでリポジトリを足せる形（波 3）にするには、App と Worker を 1 対 1 にするほかありません。リポジトリを足すたびに Worker・キュー・環境の値を作る手間も無くなります。
- 代わりに、秘密の値と障害の閉じる範囲が、リポジトリからアカウントに広がります。同じ Worker のリポジトリは、GitHub App の鍵・Webhook の秘密の値・Routine の受け口の鍵・Slack の値を共有し、Worker の障害も一緒に受けます。アカウントをまたいでは共有しません（全部のアカウントを 1 つの Worker にまとめることはしない）。リポジトリごとに止めるのは、台帳の行の `mode` でできます。
- リポジトリごとに違ってよい設定（動かし方・ブランチの名前・チェックの名前など）は、D1 の台帳（`repositories`）に置きます（下の「リポジトリの台帳」）。
- D1 は 1 つを共有します。記録の表に `repository` の列を持ち、書く所は、そのリポジトリの名前を入れます（`src/repository/repository.ts`）。
- 共有できるのは、同じ Cloudflare アカウントの Worker の間だけです（D1 はアカウントをまたいで束ねられない）。別のアカウントに置く Worker は、そのアカウントの D1 を使い、記録も分析もアカウントごとに分かれます（[deploy.md](../runbooks/deploy.md) の「別の Cloudflare アカウントに配る」）。
- リポジトリごとに配った今までの Worker は、そのまま動きます（台帳が空なら、今までの形と同じ）。1 つに寄せる手順は [consolidate.md](../runbooks/consolidate.md) です。

## D1 のリポジトリの列（`migrations/0025_repository.sql`）

| 表                                                                                                                                                                                              | 直し方                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`                                                                                                                                                                                          | 主キーを `(repository, issue, run)` にして作り直す                                                                                                   |
| `pull_requests`・`pr_revisions`                                                                                                                                                                 | 主キーを `(repository, pr)`・`(repository, pr, sha)` にして作り直す                                                                                  |
| `director_inbox`                                                                                                                                                                                | 主キーを `(repository, delivery_id)` にして作り直す（突き合わせ・生存の知らせの配送の ID は Issue の番号から作るので、別のリポジトリとぶつかりうる） |
| `slack_notices`                                                                                                                                                                                 | 主キーを `(repository, id)` にして作り直す（毎時のまとめの ID は時間帯から作るので、ぶつかる）                                                       |
| `rejected_requests`                                                                                                                                                                             | 主キーの頭に `repository` を足して作り直す（分・口ごとの数が、リポジトリごとになる）                                                                 |
| ほかの記録の表（`github_events`・`turn_transitions`・`director_actions`・`routine_*`・`otel_*`・`sessions`・`check_results`・`reviews`・`approval_waits`・`plan_shadow`・`status_writes` など） | 列を足すだけ。ID が乱数・GitHub の ID・セッションの ID なので、リポジトリをまたいでもぶつからない                                                    |

- Issue の番号・PR の番号で引く索引は、リポジトリを頭に足した形に作り直しました。
- ビュー `review_rounds`・`run_costs`・`turn_intervals` は、リポジトリで結ぶ形に作り直し、出す列の頭に `repository` を足しました。
- 受け箱の渡し直し（毎時の Cron）は、自分のリポジトリの行だけをオーケストレーターに渡します。Slack の知らせの行も、自分のリポジトリの行だけを読み書きします。
- 前の決まりだけが書いていた表（`routine_fires`・`reconcile_fixes`・`director_stale_events` など）は、列を足すだけにしました。Issue #154 で前の決まりを消したので、今のオーケストレーターはこれらの表に書きません。
- OpenTelemetry の記録（`otel_*`・`sessions`）のリポジトリは、受け口の頭・回を取ったリポジトリ・作業フォルダのリポジトリの順に決めます（下の「受け口のリポジトリの決め方」）。Routine の環境は、リポジトリごとに分けなくてかまいません。

### リポジトリの分からない行

足した列の既定の値は空文字（`''`）です。`''` の行は、リポジトリの分からない記録（断ったリクエスト・台帳に無いリポジトリの OpenTelemetry の記録など。Issue #1155）なので、後から埋めません（埋めると、その記録が別のリポジトリに混ざる）。列を足す前の行を埋める問い合わせと当てる順の手順は、どの D1 も `0031_repository_split.sql` まで当て終えたので消しました（Issue #1209。初めて置く D1 は空なので、`migrations/` を順に当てるだけで済む）。

### マイグレーションを流す責任

D1 は 1 つなので、マイグレーションも 1 度だけ流します（どの設定ファイルから流しても、D1 の中の `d1_migrations` の表で、当てたものは飛ばされます）。流すのは、1 つめのリポジトリの持ち主とします。マイグレーションの頭に書いた配る順は、D1 を使うすべてのリポジトリの Worker に当てはまります（「先に当て、その後で Worker を配る」なら、すべての Worker を続けて配る）。

## リポジトリの台帳（`migrations/0033_repositories.sql`。Issue #800）

同じアカウントのリポジトリを 1 つの Worker で受ける（Epic #746 の波 2）ために、Worker が見るリポジトリを D1 の表 `repositories` に持ちます。行のあるリポジトリは、受け口・オーケストレーター・キューの受け手・毎時の仕事が、行の動かし方と設定で受けます（下の 3 つの段）。

- 行の無いリポジトリは、今までどおり環境変数で動きます。台帳が空なら、リポジトリごとに配る形のままです。環境変数のリポジトリに行を足すと、行が勝ちます。
- 動かし方（`mode`）だけを列にし、ほかの設定は JSON の 1 列（`settings`）にしました。設定の名前が増えるたびにマイグレーションを足さずに済み、どの名前をリポジトリごとに変えられるかは `src/repository/core/env-names.ts` の `perRepository` の 1 か所で決まります。表に無い名前・Worker で 1 つの名前は読まず、`GET /state` の `ignored` に名前を出します。
- 秘密の値は台帳に置きません（D1 は平文で、問い合わせの結果に出る）。起動の口のトークン・Slack の値は Worker の秘密の値のままです。起動の口は、値の 1 組ごとに書く `repository` でリポジトリに分けます（[routines.md](routines.md) の「リポジトリごとの口」）。
- 人ごとの枠（`WIP_LIMIT_PER_OWNER`・`WIP_LIMIT_REFINE_*_PER_OWNER`）は、リポジトリごとに変えられます（[console.md](console.md) の「同時に進める数を変える」）。全体の上限（`WIP_LIMIT_TOTAL`）と起動の回数（`FIRE_LIMIT*`）は Worker で 1 つの設定にし、数えるのはオーケストレーターごと（リポジトリごと）のままにします。今も Worker ごとに別々に数えているので、寄せても数え方は変わりません。人の Routine の枠をリポジトリをまたいで数える仕組みは、足りなくなってから足します。

### AI の回に変えさせないファイル（`PROTECTED_PATHS`。Issue #1595）

持ち主が「AI の回には変えさせない」と決めたファイルを、リポジトリごとの設定に置き、AI の回が変えたら機械で止めます（書き方は [add-repository.md](../runbooks/add-repository.md) の「AI の回に変えさせないファイルを決める」）。指示文に書くだけでは、AI が見落とすと、そのまま進むためです。

- 止める所は 2 つで、判定は同じ関数（`src/dispatch/core/protected-paths.ts`）です。`/done` の `pull_request` は、PR を作らずに断り、AI に自分で戻させます。チェック `merge-approval` は、PR ができた後の push も見て、持ち主を待たせます。前だけだと後の push で変えられ、後だけだと AI は自分で直せません。
- AI の回の PR は、どれもオーケストレーターが `/done` で作るので、`/done` の守りは全部の PR に当たります（`/claim` の答えの `pr_creator` が `app` でないリポジトリでは、回は PR を作らずに止まる）。
- `merge-approval` は、待たせるときも失敗ではなく `neutral` です。必須チェックに入れただけでは止まりません。マージの決まりで「`success` でなければ Approve を待つ」と読むリポジトリ（このリポジトリの `.mergify.yml` の形）でだけ効きます。`MERGE_MODE` を選んでいないリポジトリには付きません（例外は、下の `settings` が壊れたとき）。
- 当てるのは、Issue のブランチの形（`ISSUE_BRANCH`）の PR だけです。ほかのブランチから出した、人と進めるセッションの PR と人の PR は止めません。人がこの形のブランチから PR を作ると止まりますが、止まる側なので受け入れます。
- 読めないものは、設定なしと取り違えずに待たせます。読めない項目・文字列でない値・JSON の壊れた `settings`・台帳を読めない間が当たります。`settings` が壊れると `MERGE_MODE` も読めないので、そのときは AI の回の PR にだけチェックを書きます。壊れた `settings` と、台帳を読めない間は、行の `ISSUE_BRANCH` も読めないので、AI の回の PR は Worker の値か既定の形で見分けます（行だけに別の形を置いたリポジトリでは、その間は見分けられません）。
- `/done` は、差分を読めない・300 件の上限で読み切れない・設定に読めない項目があるだけ・台帳を読めないときなら、断りません。一時的な失敗や設定の書き損じは AI には直せず、回が失敗を繰り返すためです。後のチェックは、どれも待たせます。
- Worker に置いた値は、台帳に行のあるリポジトリに継ぎません（`MERGE_MODE` と同じ）。
- ディレクトリと同じ名前のファイルや、上の階層の名前のファイル（`.github/workflows/` を書いたときの `.github`）にも当てます。シンボリックリンクに替えて、中身を差し替えられるためです。

選ばなかった案: 対象のリポジトリの `CODEOWNERS` を読む（人のレビューを頼む一覧で、意味が違い、人と進める PR も止まる）・GitHub の push ruleset（AI の回は持ち主の資格で push するので、人の push と見分けられない）・手順書に書き足すだけ（見落としたときに止まらない）。

### リポジトリの受け渡し（`src/repository/scope.ts`。Issue #801）

台帳のリポジトリの仕事は、Worker の環境変数に台帳の行（動かし方・設定）を重ねた「そのリポジトリ用の環境変数」で動かします。リポジトリを引数で配り直すと、`GITHUB_REPOSITORY`・`DIRECTOR_MODE` などを読む 30 余りの所を全部書き換えることになるので、入り口で 1 回重ねて下へ渡す形にしました。

- オーケストレーターの名前は、環境変数のリポジトリが `main`、台帳のリポジトリがリポジトリの名前（`owner/name`）です。`main` は中身（Durable Object の台帳）が名前に付いているので変えません。
- 台帳を読むのは、名前に `/` があるオーケストレーターだけです。`main` と試験のオーケストレーターは、Worker の環境変数のまま動きます（D1 を読みません）。
- 台帳のリポジトリのオーケストレーターは、合図とアラームのたびに行を読み直します（30 秒より近ければ読みません）。行が無い・読めないときは、`paused` として動きます（外へ出しません）。
- 台帳のリポジトリのオーケストレーターが送るキューの依頼には `repository` を載せ、受け手はその行の環境変数で受けます。載っていない依頼は、今までどおり Worker の環境変数で受けます（前の版が積んだ依頼を落とさない。前の版の受け手は、知らない項目を読み飛ばす）。台帳に無いリポジトリの依頼は、記録して捨てます。台帳を読めないだけのときは、捨てずに受け直します。
- オーケストレーター `main` も、環境変数のリポジトリの行があれば、行の動かし方と設定で動きます（行が勝つ）。台帳を読めない間は、前に読んだもののまま動きます。

### 受け口のリポジトリの決め方（Issue #802）

- `POST /github` は、本文の `repository.full_name` で決めます。対象でないリポジトリの出来事は、200 で受け取って何もしません（記録は Worker のログだけ。`github_events.ignored` は取りうる値を表の CHECK で縛っていて、足すには表の作り直しが要るので、書きません）。本文にリポジトリの無い出来事は、今までどおり環境変数のリポジトリのものとして受けます。台帳を読めないときは、環境変数のリポジトリの出来事だけを受け、ほかは 503 で断ります。断った出来事は、毎時の突き合わせが拾います（GitHub は失敗した配送を自分では送り直さない）。
- Routine が呼ぶ受け口（`/claim`・`/done`・`/owner`・`/signal`・OTLP）と `GET /state` は、パスの頭（`/r/<owner>/<name>`）で決めます。頭の無い呼び出しは、環境変数のリポジトリのものです。Issue の番号だけでは、別のリポジトリの同じ番号と見分けられません。
- Routine は、頭を次の 2 つで知ります（Issue #846）。Routine の環境の URL（`FACTORY_WORKER_URL` など）には頭を入れず、環境を Worker ごとに 1 つで済ませます。リポジトリごとに環境まで作り分けると、App を入れるだけでは足せないためです。
  - 起動の文の `repository` と `claim_url`（頭付き）。`/claim` の前の手順（`docs/routine/entry.md`）は、`repository` が作業フォルダの `origin` と同じこと、`claim_url` が `$FACTORY_WORKER_URL` の直下か `/r/<repository>/` の下であることを確かめてから、`claim_url` に送ります。口の URL を取り違えて別のリポジトリの Routine に届いた起動は、ここで止まります。
  - `/claim` の答えの `done_url`（頭付き）。手順の `/done` と、フックの `/owner`・`/signal` は、同じ頭の受け口に送ります（頭は、作業中のリポジトリの `origin` から組み立て、`done_url` と一致するときだけ使う）。
- OTLP の送り先は環境に 1 つしか置けず、起動ごとに変えられません。頭の無い `/otlp/v1/*` は、記録のセッションの ID を、対象のリポジトリのオーケストレーターに順に聞き（`owner`。止めたリポジトリにも聞く）、回を取ったことのあるリポジトリのものとして受けます。`sessionRun` は `/done` の後に答えなくなり、終わり際の記録の行き先が変わるので使いません。表も索引も足さず、引けた答えは Worker が覚えます。
- 回を取っていないセッション（`/claim` の前・人と進めるセッション）の記録は、Claude Code が付ける作業フォルダのリポジトリ（`vcs.*`。環境に `OTEL_METRICS_INCLUDE_REPOSITORY=true` を置いたときだけ届く）で決めます（Issue #1155）。
  - 変えるのは、D1 の行と Axiom の `factory.repository` だけです。環境変数は使う人が書き換えられるので、名乗りだけで、生存の印の届く先は変えません。
  - 台帳に無いリポジトリは、リポジトリの無い行にします。1 つの環境を何人もで使うと、関係のない非公開のリポジトリの名前が残りうるためです。環境変数のリポジトリの費用にも混ぜません。
  - `vcs.*` が無い・台帳を読めないときは、環境変数のリポジトリのものです。セッションの始めの数件（フックやプラグインの読み込みの記録）には付かないので、それだけの送信もこちらになります。セッションの行は、後の記録で書き直されます。
- 頭まで入れた URL を置いた環境（前の形）は、そのまま動きます。`claim_url` が `$FACTORY_WORKER_URL/claim` と同じになり、`done_url` も同じ頭の下だからです。
- 環境変数のリポジトリには、行があっても頭を付けません（今ある Routine の環境の URL を変えずに済ませる）。
- 台帳に無いリポジトリの頭は、知らないパスと同じ 404 で断ります。
- Slack の「相談の文を出す」のボタンは、台帳のリポジトリ（環境変数のリポジトリでない）の知らせだけ、値にリポジトリを載せます。押しは、そのリポジトリのオーケストレーターと GitHub で確かめます。載っていない押し（環境変数のリポジトリ・載せる前に出した知らせ）は、今までどおり環境変数のリポジトリのものです。台帳から外れた・台帳を読めないときは、確かめられなかったと答え、貼る文を出しません。
- `ROUTINE_CLAIM_KEY`・`SIGNAL_KEY`・`OTLP_KEY`・`STATE_READ_KEY` は Worker で 1 つのままです。あるリポジトリの Routine の鍵で、同じ Worker のほかのリポジトリの受け口を呼べます（鍵の閉じる範囲が、リポジトリごとからアカウントごとに広がる）。回を取るのは起動ごとの札（その回のオーケストレーターだけが知っている）なので、ほかのリポジトリの回は取れません。

### 毎時の仕事（Issue #803）

毎時の Cron は、対象のリポジトリ（環境変数のリポジトリと台帳の行）ごとに、受け箱の渡し直し・突き合わせ・人待ちのまとめを順に回し、記録（`reconcile_runs`）をリポジトリごとに残します。

- 1 つのリポジトリで落ちても、ほかのリポジトリは続けます。
- D1 を共有する別の Worker が受け持つリポジトリは回しません（`src/github/other-account.ts`）。台帳は 1 つなので、回すと、読めずに飛ばした記録が毎時残るうえ、相手の受け箱の出来事を自分のオーケストレーターに渡し、渡せた印を付けて、相手に届かなくします。飛ばすのは、読む手段が無いと言い切れるとき（`GITHUB_READ_TOKEN` が無く、App の持ち主のアカウントでなく、App も入っていない）だけです。GitHub が答えないとき、インストールが多くて 10 ページ（1,000 件）で読み切れないとき、App の値が無いとき（管理画面から App を作る前など）は、受け持ちを落とさないよう、今までどおり全部を回します。飛ばしたことは Worker のログにだけ残ります。受け口・キュー・オーケストレーターの引き方は変えません。
- 台帳の行で止めたリポジトリ（`paused`）は回しません。行の無い環境変数のリポジトリは、止め札でも今までどおり回します（リポジトリが 1 つの配りの動きを変えない）。
- 1 回の Cron の中で順に回すので、GitHub の読みの数と時間は、リポジトリの数だけ足し算になります。Worker の 1 回の呼び出しで使える量（subrequest の数・時間）に収まらない数になったら、リポジトリごとにキューへ流す形に変えます（今は決めていません。アカウントごとの数個を見込んでいます）。
- 共有の上限は、まだオーケストレーター（リポジトリ）ごとに数えます。D1 の書き込みの量（`D1_WRITE_ROWS_PER_HOUR`・`D1_DAILY_WRITE_LIMIT`）と、置いたときの見直しの読みの数（`PLAN_READS_PER_HOUR`。既定は無し）は、リポジトリの数だけ使える量が増えます。D1 は Worker で 1 つなので、リポジトリを足すときは、この値を数で割って置きます（[add-repository.md](../runbooks/add-repository.md)）。全体で数える形にはしていません。

行を足す・直す手順は [add-repository.md](../runbooks/add-repository.md) の「台帳に足す」にあります。

### App のインストールで足す・止める（`src/ingest/installation.ts`）

GitHub App の Webhook を Worker の `POST /github` に向けると、インストールの出来事（`installation`・`installation_repositories`）で、台帳を Worker が書きます（Epic #746 の波 3）。

- App を入れたリポジトリは、`shadow` で足します。Routine の環境と起動の口は人が作るので、`live` にはしません（人が確かめてから書き換える）。
- もう行のあるリポジトリは変えません（人が決めた動かし方と設定を残す）。環境変数のリポジトリも足しません（行を足すと行が勝ち、動いているリポジトリが影になる）。
- 1 回の出来事で足すリポジトリが 10 を超えたら、`paused` で足します。アカウントの全部のリポジトリに入れたときに、毎時の突き合わせと D1 の書き込みを一度に増やさないためです。
- App を外した・一時停止したリポジトリは、行と設定を残して `paused` にします。入れ直しても、人が `mode` を戻すまで止まったままです（外す前の動かし方は覚えない）。
- 影で足したリポジトリには、流れのラベル（`src/flow/core/flow.json`）のうち無いものを作ります（GitHub への写しのキューに頼みを積み、`src/dispatch/label-setup.ts` が作る）。影でも作るのは、App を入れたことがラベルを作る承諾で、ラベルが無いと人が合図を付けられないからです。今あるラベルの色と説明は変えません（そろえるのは [add-repository.md](../runbooks/add-repository.md) のスクリプト）。止め札で足したリポジトリには作りません。
- Worker の `DIRECTOR_MODE` が `paused` の間（[live.md](../runbooks/live.md) の「止め方」）に入れたリポジトリは、数によらず `paused` で足し、ラベルも作りません。止めている間に、GitHub への書き込みを増やさないためです。
- 受けるのは、Worker の App（`GITHUB_APP_ID`）の出来事だけです。足すのは、Worker のアカウントのリポジトリだけです（Worker はアカウントごとに 1 つ。App を誤って公開にしても、よそのアカウントが入れたリポジトリを読みに行かない）。Worker のアカウントは、環境変数のリポジトリ（`GITHUB_REPOSITORY`）があればその持ち主、無ければ App の持ち主（`GET /app` の `owner.login`）です。非公開の App は持ち主のアカウントにしか入らないので、App の持ち主が Worker のアカウントになります。App の持ち主を読めないときは、台帳を書かずに 503 を返します（出来事のアカウントを信じて足すと、よそのアカウントの守りが無くなる）。
- よそのアカウントの出来事は、どれも受けません。App を公開にすると、だれでも自分のアカウントに App を入れられ、その出来事も同じ秘密の値で署名されて届くためです。受けると、よそのインストールの操作で、同じ名前の行が止まったり、D1 を共有する別の Worker が受け持つリポジトリを二重に処理したりします。
  - 「よそ」は、環境変数のリポジトリの持ち主とも、App の持ち主とも違うアカウントです。2 つが違う配り（個人の App で組織のリポジトリを見るなど）で、どちらの出来事も落とさないためです。足す先は、上のとおり 1 つのアカウントだけです。
  - 外す・一時停止の出来事では、よそのアカウントのリポジトリの行を止めません。リポジトリの出来事は、台帳に行があっても、受け取って何もしません（`unwatched`）。
  - 確かめるのは、本文に `installation` のある出来事（App の Webhook）だけです。リポジトリの Webhook は、秘密の値を知る人がそのリポジトリに置いたものなので、よそのアカウントでも台帳の行で決めます。
  - App の持ち主を読まないと決められず、読めなければ、何も書かずに 503 を返します。GitHub は送り直しません。リポジトリの出来事の抜けは毎時の突き合わせが拾いますが、外す・一時停止の出来事の抜けは拾わず、行が `paused` にならずに残ります。App の配送の一覧から送り直すか、人が行を止めます。
- よそのアカウントのインストールは、消します（`src/ingest/uninstall.ts`）。残すと、`otherAccountCheck` が、別の Worker の受け持つリポジトリを自分のものと読むためです。消すのは、App が入った出来事（`installation` の `created`）を受けたときと、毎時の仕事です。
  - 出来事では、GitHub が Webhook を 10 秒で切るので、短く諦めます。消せなくても 200 を返し、台帳には進まず、毎時の仕事に任せます。消してよいかを決められないとき（App の持ち主を読めないなど）は消さず、今までどおり台帳の判定に進みます。
  - 消すと、相手が入れ直すまで戻りません。よそのものと言い切れないものは残します。残すのは、アカウントの ID が App の持ち主と同じもの、名前が環境変数のリポジトリの持ち主か `GITHUB_ACCOUNT` と同じもの、ID か名前を読めないものです。
  - App の持ち主は、控えを使わずに `GET /app` を読み直し、ID で比べます。名前の変更や App の移転の後に、古い控えで消さないためです。ID か名前を読めなければ（Enterprise が持つ App には名前が無い）、何も消しません。
  - 環境変数には名前しか無いので、`GITHUB_REPOSITORY` の持ち主が App の持ち主と違う配りで、その持ち主が GitHub の名前を変えるときは、先に Worker を `paused` にし、環境変数を新しい名前に直してから戻します。古い名前のままだと、よそのものとして消えます。
  - 台帳の行は、残す理由にしません（行だけで動くよそのアカウントのインストールも消えます）。
  - 毎時の仕事が 1 回に消すのは 10 件までで、選び始める所を毎時ずらします。消せないものが先頭に並んでも、後ろのものが後の回で消えるようにするためです。
  - Worker の `DIRECTOR_MODE` が `paused` の間は消しません（止めている間に、戻らない書き込みをしない）。`shadow` では消します（影でも、よそのインストールは残す理由が無い）。
- 環境変数のリポジトリは、置かなくても動きます（Issue #839）。置かない Worker は、台帳のリポジトリだけを見ます。台帳に無いリポジトリの出来事は、受け取って何もしません。頭（`/r/<owner>/<name>`）の無い受け口と、`repository` を書かない起動の口は、どのリポジトリにも使われません。配りは、`WORKER_VAR_GITHUB_REPOSITORY` も `WORKER_VAR_GITHUB_APP_ID` も `WORKER_VAR_GITHUB_ACCOUNT`（App を管理画面から作る Worker が置く。[console.md](console.md) の「GitHub App を作る」）も無いときだけ止めます（何も見ない Worker を配らない）。App を使っていない配りは、今までどおり人が台帳を書きます。
- 台帳に書けなければ 500 を返します。GitHub は送り直さないので、管理画面に「登録されていないリポジトリ」として出ます（[console.md](console.md) の「見られるリポジトリ」）。App の設定の Advanced（配送の一覧）から送り直すか、人が行を足します。

## Worker をもう 1 つ配る手順（別のアカウントのリポジトリ）

同じアカウントのリポジトリは、配らずに台帳に足します（[add-repository.md](../runbooks/add-repository.md) の「台帳に足す」）。

### 値を分ける（Worker ごとの GitHub の環境。`env` は使わない）

Worker ごとに GitHub の環境（Environment）を 1 つ作り、そこに値を置きます。配りが、`wrangler.jsonc` とその環境の値から、Worker ごとの設定のファイルを作ります（`scripts/render-wrangler-config.ts`。[deploy.md](../runbooks/deploy.md)）。

`wrangler.jsonc` の環境（`env`）で分ける形は選びませんでした。理由は次のとおりです。

- 分けたいもの（Durable Object・Queues・D1・`vars`）は、どれも `env` に引き継がれない設定なので、`env` ごとに全部を書き直すことになり、ファイルが 1 つでも食い違いは減りません。
- `env` に書くと、リポジトリの名前・Worker の URL・キューの名前が、公開のリポジトリの `wrangler.jsonc` に入ります。GitHub の環境に置けば、本物の値はリポジトリに入りません。

### 環境に置く値

| 名前                                 | 値の例（作り物）                                   | 説明                                                                                                                                                                                                                |
| ------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WORKER_NAME`                        | `factory-second-owner`                             | Worker の名前。GitHub のアカウントごとに別にする（付け方は [deploy.md](../runbooks/deploy.md) の「名前の決め方」）                                                                                                  |
| `QUEUE_PREFIX`                       | `factory-second-owner`                             | キューの名前の頭。キューの名前は Cloudflare のアカウントの中で 1 つなので、Worker ごとに変える。終わり（`-fire` など）は `wrangler.jsonc` のまま（受け手は名前の終わりで見分ける。`src/repository/core/queues.ts`） |
| `D1_DATABASE_NAME`・`D1_DATABASE_ID` | 同じアカウントの 1 つめの Worker と同じ            | D1 は共有する（別のアカウントに置くときは、そのアカウントの D1）。1 つめで置いていなければ、ここでも置かない（配りが名前から引く）                                                                                  |
| `WORKER_VAR_GITHUB_REPOSITORY`       | `second-owner/second-repo`                         | 環境の値で指すときだけ置く。D1 の `repository` の列に入る。App を入れたリポジトリを台帳で動かす Worker は置かない（[setup.md](../runbooks/setup.md) の「見るリポジトリの指し方」）                                  |
| `WORKER_VAR_WORKER_PUBLIC_URL`       | `https://factory-second-owner.example.workers.dev` | この Worker の URL。workers.dev で受けるなら置かない（配りが組み立てる）                                                                                                                                            |
| `WORKER_VAR_ROUTINE_FIRE_URL`        | このリポジトリの Routine の起動の URL              | 既定の口の Routine（環境の値で指すリポジトリで、使うときだけ。`WORKER_SECRET_ROUTINE_FIRE_TOKEN` と 2 つで 1 組）                                                                                                   |

ほかの配りの値（API トークン・アカウント）と、置き場の規則は [deploy.md](../runbooks/deploy.md) の「置き場」にあります。

キューを作ります（名前は作り物。`scripts/provision-repository.ts` でも作れる。[add-repository.md](../runbooks/add-repository.md)）。

```bash
npx wrangler queues create factory-second-owner-fire
npx wrangler queues create factory-second-owner-github-sync
npx wrangler queues create factory-second-owner-issue-label
npx wrangler queues create factory-second-owner-slack
```

### 秘密の値

秘密の値は Worker ごとです。`secrets.required` の 4 つ（`GITHUB_WEBHOOK_SECRET`・`SIGNAL_KEY`・`STATE_READ_KEY`・`ROUTINE_CLAIM_KEY`）と、GitHub に書く資格（GitHub App の `GITHUB_APP_PRIVATE_KEY` か、個人のトークンの `GITHUB_WRITE_TOKEN`）と、使う任意の値（`GITHUB_READ_TOKEN`・`OTLP_KEY`・既定の口の `ROUTINE_FIRE_TOKEN`・Slack の値など）を、その Worker の環境の Secrets に `WORKER_SECRET_<名前>` で置きます。人ごとの起動の口だけは、名前にログイン名が入るので、`ROUTINE_FIRE_PORTS_BY_LOGIN` にまとめて置きます（[routines.md](routines.md) の「口を登録する手順」）。配りが入れます。鍵は、1 つめのリポジトリと別の値にします（片方が漏れても、もう片方に届かない）。`SESSION_PULL_KEY` だけは同じ値です（[worker.md](worker.md) の「`POST /pull`」）。

GitHub のトークンは、そのリポジトリだけに権限のあるものにします。

Worker が読む秘密の値・変数の名前と、要るかどうか（`required`・`optional`）・用途の一覧は、`src/repository/core/env-names.ts` の表 1 か所にあります（Issue #323）。配った後、鍵のある `GET /state` の `missingEnv` で、値の入っていない名前を確かめます（`required`: 必ず要るもの・`optional`: 機能を使うときだけ要るか既定の値があるもの。名前だけで、値は出ません。空の文字列は無いとみなします）。`required` が空なら、必ず要る秘密の値はそろっています。人ごとの `ROUTINE_FIRE_PORTS_<ログイン名>` は名前が変わるので、判定に入りません。`GET /health` には出しません（鍵なしの公開 URL のため）。

```bash
curl -sS -H "Authorization: Bearer $STATE_READ_KEY" https://<Worker の URL>/state | jq .missingEnv
```

### Webhook と Routine の環境

- 2 つめのリポジトリの Webhook の送り先を、2 つめの Worker の `/github` にします（Secret は、その Worker の `GITHUB_WEBHOOK_SECRET`）。出来事の選び方は [setup.md](../runbooks/setup.md) の「GitHub の Webhook を置く」と同じです。
- 2 つめのリポジトリの Routine の環境の `FACTORY_SIGNAL_URL`・`FACTORY_WORKER_URL`・鍵・OpenTelemetry の送り先を、2 つめの Worker に向けます。

### 配る

環境の名前を、リポジトリの変数 `DEPLOY_ENVIRONMENTS` の並びに足します。初めての配りは、人が GitHub Actions の Deploy を起動します（`only` にこの環境の名前を入れると、この Worker だけに配る。[deploy.md](../runbooks/deploy.md) の「起動する」）。その後は、版を出したときに、並べた Worker すべてに配ります。

D1 のマイグレーションは、もう当ててあれば、ワークフローは当てずに配ります（当てたものは飛ばされます）。

## 問い合わせで絞る・分ける（`queries/`）

- 1 行が Issue・回・PR などの問い合わせ（`approval-waits`・`ignored-events`・`otel-*`・`plan-durations-by-issue`・`rejections`・`rebuild-*`・`review-fix-by-issue`（#199））は、出す列の頭に `repository` を足し、リポジトリごとに分けて出します。1 つのリポジトリだけを見るときは、`SELECT * FROM (問い合わせ) WHERE repository = 'owner/name'` で絞ります。
- D1 の書き込みの量（`d1-writes-by-day`・`otel-events-by-name`・`GET /state` の `d1Writes`。#271。[d1-writes.md](d1-writes.md)）は、リポジトリで分けず、D1 全体で数えます（1 日の書き込みの上限を、リポジトリをまたいで共有するため）。`otel-events-by-name` は `otel-*` の中で、これだけが `repository` の列を出しません。
- 全体を 1 つの数にまとめる問い合わせ（`double-launch`・`empty-launch-ratio`・`inbox-backlog`・`phase-durations`・`phase-durations-by-task`・`plan-durations-by-phase`・`ready-to-launch`・`stop-reasons`）は、頭の `scope` の `'*'` を `'owner/name'` に替えると、そのリポジトリだけに絞ります（`'*'` のままなら全部）。Issue をまたいで数えるときも、Issue はリポジトリと組で数えます（別のリポジトリの同じ番号を 1 つにしない）。`phase-durations*`・`plan-durations-by-phase` は、いちばん長かった Issue のリポジトリ（`max_repository`）も出します。
