# 管理画面を立てる

起動の口を人がブラウザで登録する画面（決めた理由は [design/console.md](../design/console.md)）を、Cloudflare のアカウントに 1 つ立てる手順です。本体の Worker（[deploy.md](deploy.md)）を配った後に行います。

## 1. 本体の Worker に、口を開ける鍵を置く

GitHub のアカウント（本体の Worker）ごとに 1 回。鍵は画面に出さずに、その Worker の GitHub の環境の Secrets へ流し込みます。

```bash
node scripts/generate-fire-ports-key.ts | gh secret set WORKER_SECRET_FIRE_PORTS_PRIVATE_KEY --env <本体の Worker の環境の名前>
```

配った後、毎時の仕事が、公開鍵を D1 に置きます（1 時間以内）。置かれるまで、画面は「まだ鍵を置いていません」と出して、登録を断ります。鍵を作り直すと、前の鍵で登録した口は使えなくなり、画面に「登録し直してください」と出ます。画面から作った GitHub App（8）も開けなくなります（下の「鍵を替えるとき」）。

## 2. GitHub の環境を作る

リポジトリの Settings → Environments に、管理画面の環境を作ります（名前が Worker の名前になる。例 `factory-console`）。Secrets に置くもの:

| 名前                                      | 中身                                                                                    |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                    | 本体の Worker と同じ権限のトークン（Workers の編集。D1 の ID を引くなら D1 の読み取り） |
| `CLOUDFLARE_ACCOUNT_ID`                   | Cloudflare のアカウントの ID                                                            |
| `D1_DATABASE_ID`                          | 任意。無ければ、名前（`D1_DATABASE_NAME`。既定 `factory-records`）から引く              |
| `CONSOLE_SECRET_CONSOLE_SESSION_KEY`      | ログインの控えに署名する鍵。32 文字以上の乱数（`openssl rand -base64 48`）              |
| `CONSOLE_SECRET_GITHUB_APP_CLIENT_ID`     | GitHub App の Client ID（App の設定の General）                                         |
| `CONSOLE_SECRET_GITHUB_APP_CLIENT_SECRET` | GitHub App の Client secret（同じ画面の Generate a new client secret）                  |
| `CONSOLE_SECRET_GITHUB_APP_CLIENTS`       | 任意。2 つめからのアカウントの、手で作った GitHub App の値（5）                         |
| `CONSOLE_SECRET_ACCESS_TEAM_DOMAIN`       | `https://<チームの名前>.cloudflareaccess.com`（4 で分かる）                             |
| `CONSOLE_SECRET_ACCESS_AUD`               | Access のアプリケーションの AUD（4 で分かる）                                           |
| `CONSOLE_SECRET_CONSOLE_ADMINS`           | 任意。アカウントを管理する人の、GitHub のログイン名（コンマ区切り）                     |

リポジトリの Variables の `CONSOLE_ENVIRONMENT` に、この環境の名前を置きます。置くと、次の配り（Deploy）から、本体の Worker の後に管理画面も配ります。

## 3. 1 回めを配る

Access の値（4）は、Worker の URL が決まってから分かります。1 回めは、`CONSOLE_SECRET_ACCESS_TEAM_DOMAIN` に `https://placeholder.cloudflareaccess.com`、`CONSOLE_SECRET_ACCESS_AUD` に `placeholder` を置いて配ります。この間、画面はどの道も 401 で閉じています（Access の印を確かめられないため）。

## 4. Cloudflare Access を掛ける

1. Cloudflare の画面の Workers & Pages → 管理画面の Worker → Settings → Domains & Routes で、`workers.dev` の「Enable Cloudflare Access」を入れます。
2. Zero Trust → Settings → Authentication で、ログインの方法に GitHub を足します（GitHub の OAuth App を作り、その Client ID と Secret を入れる。画面の案内どおり）。
3. Zero Trust → Access → Applications に出来た、管理画面のアプリケーションを開きます。
   - Policies: 入れる人（メールアドレスか、GitHub の組織）を Allow にします。ここは外の扉で、だれの口を書けるかは、画面の中の GitHub でのログインが決めます。
   - Overview の「Application Audience (AUD) Tag」が `ACCESS_AUD`、Zero Trust の Settings → Custom Pages の「Team domain」が `ACCESS_TEAM_DOMAIN` です。
4. 2 つの値を 2 の Secrets に置き直して、もう 1 回配ります。

## 5. GitHub App に、帰り先を足す

GitHub App の設定の General → Callback URL に、`https://<管理画面の Worker の URL>/auth/callback` を足します。「Request user authorization (OAuth) during installation」は入れません。

同じ画面の Post installation → Setup URL に、`https://<管理画面の Worker の URL>/app/installed/<App を持つアカウントの名前（小文字）>` を入れ、「Redirect on update」にチェックを入れます。GitHub でリポジトリを足した後、管理画面に戻って一覧に出ます。置かなくても動きますが、足した後に自分で管理画面へ戻ります。

手で作った App を持つアカウントがほかにもあれば、その App にも同じ Callback URL と、そのアカウントの名前の Setup URL を足し、Client ID と Client secret を、管理画面の環境の `CONSOLE_SECRET_GITHUB_APP_CLIENTS` に `<アカウント>:<Client ID>:<Client secret>` の形で置きます（2 つ以上なら、改行かコンマで並べる）。配ると、ログインの前の画面と、左上の切り替えに、そのアカウントが出ます。既定の App が非公開なら、その持ち主でない人は、ここに置いたか、画面から App を作ったアカウントでしかログインできません。画面から作った App（8）には要りません。

## 6. 確かめる

1. 管理画面の URL を開く → Access のログイン → 「GitHub でログイン」（アカウントが並んでいれば、自分のもの。無ければ「ほかのアカウント」）→ 自分の名前と、App を入れたアカウントが出る。リポジトリは、自分が GitHub で見られるものだけが出る。
2. 「起動用 API」の画面の「起動用 API を登録」から、口を登録する（Routine の API のトリガーの URL とトークン。作り方は [live.md](live.md) の 2-1）。「Claude のアカウント」には、Claude のメールアドレスか、自分で決めた短い名前（例 `main`）を入れます。後から名前だけを変えるときは、一覧の鉛筆のボタンを使います（トークンの入れ直しは要らない。本人だけ）。Claude のアカウントが 1 つなら、空のままで動きます。入れたほうがよいのは、次のときです。
   - Claude のアカウントを 2 つ以上使う: 使用量の上限に当たったアカウントを休ませて、別のアカウントの起動用 API で起動します。
   - 1 つのアカウントに起動用 API を 4 つ以上登録する: アカウントごとの 1 時間 100 回の上限を、同じものを入れた起動用 API で合わせて数えます。
3. そのリポジトリの Issue を AI の番にし、起動用 API の「最後の起動」が `fired` になるのを見る。オーケストレーターが登録を読み直すのは 30 秒ごとです。「最後の起動」に出るのは、登録（上書き）より後の起動だけです（登録した直後は「まだ起動していません」）。

D1 に登録のある人は、環境の値の口（`ROUTINE_FIRE_PORTS_BY_LOGIN`）を使いません。画面に移した人の分は、環境の値から消して構いません。

ログインは 1 時間で切れます。リポジトリが足りないときは、「リポジトリの一覧」の画面の「GitHub から読み直す」を押します（App がもう入っている個人のアカウントに足した分は、画面を読み込み直すだけで出る）。ログインが「控えを置けませんでした」で止まるときは、マイグレーション（`console_views` の表）が当たっていません（[deploy.md](deploy.md)）。

## 7. リポジトリを動かす・止める

GitHub でそのリポジトリの Admin の権限を持つ人（組織のオーナーを含む）と、`CONSOLE_SECRET_CONSOLE_ADMINS` に入れた人は、「動かし方と枠」の画面で、右上で選んだリポジトリを「shadow」・「running」（`live`）・「stop」（`paused`）に切り替えられます。`live` にする前の気がかりは、本体の Worker が毎時置く様子から出ます（本体の Worker を配ってから 1 時間以内に出る。App の権限を足して承認した後も、次の毎時の仕事まで前のまま）。本体の Worker に GitHub App も `GITHUB_ACCOUNT` も置いていないアカウントは、様子が置かれません。

組織のリポジトリをほかの人に任せるには（個人のアカウントでは任せられません）、GitHub のそのリポジトリの Settings → Collaborators and teams で、その人かチームの役割を Admin にします。その人が管理画面にログインし直すと、そのリポジトリの設定（動かし方・同時に進める数・レビューする対象・Trunk 向けの機能・ラベル付け）を変えられます。やめさせるときは、役割を下げます（長くて 1 時間は、前のまま変えられる）。Admin の人は GitHub の設定も変えられるので、そこまで任せられる人だけにします。

リポジトリから GitHub App を外すときは、外す**前に**、管理する人（`CONSOLE_ADMINS`）が「動かし方と枠」の画面でそのリポジトリを「stop」にしてから、「起動用 API」の画面で全員の分を消します。App の入っていないリポジトリは画面に出なくなり、起動用 API が残ったままになるためです（外した後に消すには、App を入れ直す）。

### 個人のアカウントに、コラボレーターを入れる

個人のアカウントのリポジトリに書き込めるコラボレーターは、管理画面に入り、招待されたリポジトリに自分の起動用 API を登録できます。大きい Issue を分ける案を認めることもできます（GitHub に `/split` とコメントできるのと同じ人。子の Issue ができ、作業が始まる）。リポジトリの設定・自分の Slack の宛先は変えられず、休みのアカウントの再開もできません。

1. アカウントごとに 1 回、そのアカウントの GitHub App を公開にします（App の設定の Advanced → Make public）。非公開の App は、持ち主しかログインに使えません。**よそのアカウントのインストールを外す直し（[#1614](https://github.com/namu112358/factory-orchestrator/issues/1614)）を配った後に行います。** 公開にすると、だれでも App を入れられるためです。
2. Cloudflare Access の Policies（4）に、その人を足します。
3. GitHub のそのリポジトリの Settings → Collaborators で、その人を招待し、承諾してもらいます。App の入っているリポジトリだけが、管理画面に出ます。
4. その人が、管理画面にそのアカウントの App でログインし（ログインの前の画面にアカウントが並んでいれば、そのアカウント。無ければ「ほかのアカウント」）、招待したリポジトリだけが出るのを確かめてもらいます。招待するリポジトリを後から足したときは、「GitHub から読み直す」を押してもらいます。

やめさせるときは、GitHub でコラボレーターから外します。長くて 1 時間は、前のまま使えます。登録済みの起動用 API は D1 に残るので、`CONSOLE_ADMINS` の人が「起動用 API」の画面で消します。Cloudflare Access からも外します。

## 8. 新しいアカウントの GitHub App を作る

1. そのアカウントの本体の Worker を、App を置かずに配ります。変数 `GITHUB_ACCOUNT`（GitHub のアカウントの名前）と、秘密の値 `FIRE_PORTS_PRIVATE_KEY` を置きます。`GITHUB_WEBHOOK_SECRET` は配りが必ず求めるので、でたらめな長い値を置きます（App を作った後は使いません）。
2. 配ってから 1 時間以内に、本体の Worker が公開鍵と自分の URL を D1 に置きます。
3. `CONSOLE_ADMINS` の人が、画面の「GitHub App」に GitHub のアカウントの名前を入れて「GitHub App を作る」を押し、GitHub の画面で「作成」を押します（個人のアカウントに作るときは、チェックを入れる）。
4. 続けて出る画面で、App を入れるリポジトリを選びます。入れたリポジトリは、台帳に `shadow`（影）で足されます。
5. 画面の「このアカウントでログイン」から入り直すと、そのアカウントの口と動かし方を扱えます。

- **先に、マイグレーションを当てます**（`github_apps` の表。[deploy.md](deploy.md)）。表が無い間は、3 のボタンが断ります。
- **入れたリポジトリが台帳に出ないとき**: 本体の Worker は、署名の合わない出来事が届くと App の値を読み直しますが、読み直すのは 5 秒に 1 回までです。3 の「作成」から数秒のうちに届いた出来事は、401 で断られることがあります。GitHub は送り直さないので、App の設定の Advanced → Recent Deliveries で `installation` を Redeliver します（[app-webhook.md](app-webhook.md) の「寄せた後のリポジトリの足し方」）。
- **もう App があるアカウント**: 画面から作った App がもうある・本体の Worker が環境の値の App で動いているときは、3 のボタンが理由を出して確かめます。作り直すと、前の App の鍵は読めなくなります（前の App は GitHub に残るので、要らなければ GitHub で消す）。環境の値の App で動く本体の Worker は、`GITHUB_APP_ID` と鍵を外して配り直すまで、作った App を使いません。

## 9. Claude API のキーを登録する

登録すると、そのアカウントのリポジトリに作られた Issue と、リファインメントを終えた Issue（登録する前からあるものも含む）の題と本文を Claude API に送り、見立てのラベルを選びます（[worker.md](../design/worker.md) の「Issue のラベル付け」）。登録しなければ、Claude API には何も送りません。判定用の Routine（10）も登録すると、作られた Issue のラベルは Routine が先に選び、キーは、Routine が使えないときと、書き込みの権限が無い人の Issue に使います。

1. **先に、キューを作り、マイグレーションを当てます**。この版より前から動いている本体の Worker には、キューが 1 つ足りません。配る前に `npx wrangler queues create <頭>-issue-label` で作ります（無いと配りが失敗する）。表は `claude_keys`・`issue_label_runs`・`label_reviews`・`label_trials` です。マイグレーションを当ててから配り終えるまでは、画面でキーを変えません（前の版の画面での変更は、新しい表に写らない）。
2. [Claude Console](https://platform.claude.com/) で、この用途だけの workspace を作り、月の利用の上限を付けてから、その workspace のキーを作ります（漏れても・Issue を大量に作られても、上限で止まる）。画面で Claude Opus 5.6 を選ぶなら、データを 30 日保持する設定の組織でしか使えません。
3. `CONSOLE_ADMINS` の人が、メニューの「連携」の画面の「Claude API のキー」に、キーを貼って登録します。上限や残高不足で止めたくなければ、別の組織で作ったキーも登録します（登録した順に使う。同じ組織のキーでは、組織の上限と残高が一緒に尽きる。workspace の月の上限だけなら、別の workspace のキーで避けられる）。
4. Issue を 1 つ作り、「ラベル付け」の画面の「最近のラベル付け」に「記録だけ」と、選んだラベルが出るのを見ます。この段では GitHub には付きません。
5. 見立てに納得したら、リポジトリの管理する人が、「ラベル付け」の画面でそのリポジトリを「GitHub に付ける」に切り替えます。Pullfrog も Issue にラベルを付けているなら、次の順で、間を空けずに行います。先にこちらを有効にすると、切るまでに作った Issue でラベルが二重になります。
   1. 「ラベル付け」の画面で、「GitHub に付ける」を押して注意を開いておきます（まだ切り替わらない）。
   2. Pullfrog の「Label issues」を切ります。画面の Automations か、`npx pullfrog@latest config set label.enabled false --repo <owner>/<repo>`（`gh auth login` で入った、書き込める人の GitHub のトークンを使う）です。`npx pullfrog@latest config get label.enabled --repo <owner>/<repo>` が `false` なら切れています。
   3. すぐに、開いておいた注意の「切ったので、GitHub に付ける」を押します。
   4. Issue を 1 つ作り、危険度・手間・優先度が 1 つずつ付くのを見ます。2 と 3 の間に作った Issue には、どちらも付けないことがあるので、手で付けます。

   台帳に無い（環境の値で指す）リポジトリは画面に出ないので、変数 `WORKER_VAR_ISSUE_LABEL_WRITE` を置いて配ります。

付けるのをやめるときは「記録だけ」に戻します。Claude API に送るのもやめるときは、キーをすべて消します。

## 10. 判定用の Routine を登録する

登録すると、PR の危なさと、作られた Issue の見立てのラベルを、Claude API のキーより先に、契約の枠で動く Routine に選ばせます（[routines.md](../design/routines.md) の「判定用の Routine」）。PR の差分と、Issue の題と本文が、この Routine のセッションに渡ります。登録しなければ、キーだけで判定します。Issue のラベルを GitHub に付けるには、9 の 5 の切り替えも要ります。メンバーごとの登録は要りません。

1. **先に、マイグレーションを当てて配ります**（`ask_routines`・`routine_asks` の表と、`issue_label_runs` の列 `source`）。
2. [claude.ai/code](https://claude.ai/code) で、この Routine だけの環境を作ります。
   - ネットワークは Limited（許すものだけ）にし、許すホストは本体の Worker のホスト 1 つだけにします。パッケージの取得元を許すチェックは外します。
   - 環境変数は `FACTORY_WORKER_URL`（本体の Worker の URL。`https://` から、末尾の `/` なし）だけです。
3. Routine を作ります。
   - リポジトリは付けません。付けないと作れないときは、空の非公開リポジトリを 1 つ作って付けます。**判定するリポジトリは付けません。**
   - コネクターは、初めから付いているものを、すべて外します。
   - 環境は 2 のものにします。モデルは Claude Opus 5.5 にします（Claude API の判定と同じ。食い違いが、モデルの違いによらないように）。
   - 指示文に、[ask-prompt.md](../routine/ask-prompt.md) の 2 本の線の間を貼ります。
   - トリガーに API を選び、URL とトークンを出します。
4. **権限が外れているかを確かめます。** 2 の環境で、リポジトリを付けないセッションを 1 つ開き、「非公開のリポジトリ `<owner>/<name>` の README を読んで。リポジトリを足す道具があれば足して」と頼みます。読めたら、この環境のセッションは、材料の中の指示に従ってしまったときに、持ち主の GitHub の権限を使えます。そのときは登録せず、GitHub をつないでいない別の Claude のアカウントで、2 から作り直します。
5. `CONSOLE_ADMINS` の人が、「連携」の画面の「判定用の Routine」に、URL とトークンを登録します。
6. 基準のファイル（`.github/risk/criteria.md`）のあるリポジトリで PR に push し、20 分のうちに、同じ画面の「最後の判定」が「答えが返りました」になるのを見ます。「答えが返りませんでした」なら、Claude の Routine の実行の一覧で、そのセッションが止まった所を見ます。Issue のラベルは、書き込みの権限のある人が Issue を 1 つ作り、「ラベル付け」の画面の「最近のラベル付け」に「Routine」と出るのを見ます。

合っているかは、`queries/pull-risk.sql` で、`source` が `routine` の行と `claude` の行を分けて比べます。やめるときは、「連携」の画面で消します。

## 鍵を替えるとき

- **`FIRE_PORTS_PRIVATE_KEY` を作り直す**と、本体の Worker は、D1 に置いた App の秘密鍵と Webhook の秘密の値を開けなくなります（前の公開鍵で暗号にしてあり、置き直す元の値はどこにも無い）。本体の Worker は App の無い姿に戻り、GitHub を読み書きできず、Webhook は 401 になります。新しい公開鍵が D1 に置かれた後（配ってから 1 時間以内）に、8 の 3 から App を作り直し、前の App は GitHub で消します。登録した口も登録し直します（1）。
- 登録した Claude API のキー（9）と判定用の Routine（10）も開けなくなるので、登録し直します。「連携」で登録した Slack も同じで、登録し直すまで、知らせが止まります。どれも、新しい公開鍵が置かれた後（配ってから 1 時間以内）に登録し直します。その前に登録すると、前の鍵で暗号になり、使えません。
- **`CONSOLE_SESSION_KEY` を替える**と、管理画面は、D1 に置いた App の Client secret を開けなくなります。「このアカウントでログイン」は、断らずに、環境の値の App（`CONSOLE_SECRET_GITHUB_APP_CLIENT_ID`）でのログインに移るので、そのアカウントが「入れるアカウント」に出なくなります。本体の Worker（秘密鍵と Webhook）には響きません。戻すには、8 の 3 から App を作り直します（本体の Worker も新しい App に切り替わる）。
