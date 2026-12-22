# 管理画面を立てる

起動の口を人がブラウザで登録する画面（決めた理由は [design/console.md](../design/console.md)）を、Cloudflare のアカウントに 1 つ立てる手順です。係の Worker（[deploy.md](deploy.md)）を配った後に行います。

## 1. 係の Worker に、口を開ける鍵を置く

GitHub のアカウント（係の Worker）ごとに 1 回。鍵は画面に出さずに、その Worker の GitHub の環境の Secrets へ流し込みます。

```bash
node scripts/generate-fire-ports-key.ts | gh secret set WORKER_SECRET_FIRE_PORTS_PRIVATE_KEY --env <係の Worker の環境の名前>
```

配った後、毎時の仕事が、公開鍵を D1 に置きます（1 時間以内）。置かれるまで、画面は「まだ鍵を置いていません」と出して、登録を断ります。鍵を作り直すと、前の鍵で登録した口は使えなくなり、画面に「登録し直してください」と出ます。

## 2. GitHub の環境を作る

リポジトリの Settings → Environments に、管理画面の環境を作ります（名前が Worker の名前になる。例 `factory-console`）。Secrets に置くもの:

| 名前                                      | 中身                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                    | 係の Worker と同じ権限のトークン（Workers の編集。D1 の ID を引くなら D1 の読み取り） |
| `CLOUDFLARE_ACCOUNT_ID`                   | Cloudflare のアカウントの ID                                                          |
| `D1_DATABASE_ID`                          | 任意。無ければ、名前（`D1_DATABASE_NAME`。既定 `factory-records`）から引く            |
| `CONSOLE_SECRET_CONSOLE_SESSION_KEY`      | ログインの控えに署名する鍵。32 文字以上の乱数（`openssl rand -base64 48`）            |
| `CONSOLE_SECRET_GITHUB_APP_CLIENT_ID`     | GitHub App の Client ID（App の設定の General）                                       |
| `CONSOLE_SECRET_GITHUB_APP_CLIENT_SECRET` | GitHub App の Client secret（同じ画面の Generate a new client secret）                |
| `CONSOLE_SECRET_ACCESS_TEAM_DOMAIN`       | `https://<チームの名前>.cloudflareaccess.com`（4 で分かる）                           |
| `CONSOLE_SECRET_ACCESS_AUD`               | Access のアプリケーションの AUD（4 で分かる）                                         |
| `CONSOLE_SECRET_CONSOLE_ADMINS`           | 任意。全員の口を見て消せる人の、GitHub のログイン名（コンマ区切り）                   |

リポジトリの Variables の `CONSOLE_ENVIRONMENT` に、この環境の名前を置きます。置くと、次の配り（Deploy）から、係の Worker の後に管理画面も配ります。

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

## 6. 確かめる

1. 管理画面の URL を開く → Access のログイン → 「GitHub でログイン」→ 自分の名前と、App を入れたアカウントが出る。
2. 口を登録する（Routine の API のトリガーの URL とトークン。作り方は [live.md](live.md) の 2-1）。
3. そのリポジトリの Issue を AI の番にし、一覧の「最後の起動」が `fired` になるのを見る。指揮が登録を読み直すのは 30 秒ごとです。「最後の起動」に出るのは、登録（上書き）より後の起動だけです（登録した直後は「まだ無い」）。

D1 に登録のある人は、環境の値の口（`ROUTINE_FIRE_PORTS_BY_LOGIN`）を使いません。画面に移した人の分は、環境の値から消して構いません。

## 7. リポジトリを動かす・止める

`CONSOLE_SECRET_CONSOLE_ADMINS` に入れた人は、画面の「リポジトリの動かし方」で、見るリポジトリを `shadow`・`live`・`paused` に切り替えられます。`live` にする前の気がかりは、係の Worker が毎時置く様子から出ます（係の Worker を配ってから 1 時間以内に出る。App の権限を足して承認した後も、次の毎時の仕事まで前のまま）。係の Worker に GitHub App も `GITHUB_ACCOUNT` も置いていないアカウントは、様子が置かれません。

## 8. 新しいアカウントの GitHub App を作る

1. そのアカウントの係の Worker を、App を置かずに配ります。変数 `GITHUB_ACCOUNT`（アカウントの名前）と、秘密の値 `FIRE_PORTS_PRIVATE_KEY` を置きます。`GITHUB_WEBHOOK_SECRET` は配りが必ず求めるので、でたらめな長い値を置きます（App を作った後は使いません）。
2. 配ってから 1 時間以内に、係の Worker が公開鍵と自分の URL を D1 に置きます。
3. 管理する人が、画面の「GitHub App」にアカウントの名前を入れて「GitHub App を作る」を押し、GitHub の画面で「作成」を押します（個人のアカウントに作るときは、チェックを入れる）。
4. 続けて出る画面で、App を入れるリポジトリを選びます。入れたリポジトリは、台帳に `shadow`（影）で足されます。
5. 画面の「このアカウントでログイン」から入り直すと、そのアカウントの口と動かし方を扱えます。
