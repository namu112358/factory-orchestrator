# 監視のダッシュボードの材料（5 つの JSON）

監視の画面（#52）に載せるデータを、D1 から決まった形の JSON 5 つで集める道具です（Issue #198）。持ち主の手元で動かします。CI・Cron では動かしません。

- 入り口: `scripts/collect-dashboard.ts`（引数を読み、D1 と GitHub を読み、書き出す）
- 決め方: `scripts/dashboard.ts`（純な関数。GitHub も Cloudflare も読まず、時刻は引数で受ける。テストは `test/scripts/dashboard.test.ts`）
- 問い合わせ: `queries/dashboard-reviews.sql`（見直し）・`queries/dashboard-reads.sql`（読み）・`queries/dashboard-fires.sql`（起動）・`queries/dashboard-costs.sql`（費用）

## 使い方

```bash
# 直近 24 時間（既定）を、本番の D1 から（非公開のリポジトリは、題を読むために GH_TOKEN を渡す）
GH_TOKEN="$(gh auth token)" node --experimental-strip-types scripts/collect-dashboard.ts --repository owner/name --out ./dashboard

# 期間の始まりを決める（ISO 8601 か UNIX 時刻のミリ秒）。ログイン名が出ていないかも確かめる
node --experimental-strip-types scripts/collect-dashboard.ts --repository owner/name --out ./dashboard \
  --since 2031-01-01T00:00:00Z --deny-logins alice,bob

# 手元の D1（先に npx wrangler d1 migrations apply routines-metrics --local で表を作っておく）
node --experimental-strip-types scripts/collect-dashboard.ts --repository owner/name --out ./dashboard --local
```

Node 26 で動きます。依存は足していません（`wrangler` はリポジトリの `pnpm install` で入るもの）。D1 は手元の `wrangler` の認証で、Issue の題は GitHub の API で読みます。非公開のリポジトリは、環境変数 `GH_TOKEN` に `gh auth token` の値を渡します（公開のリポジトリは無くても読める）。道具はトークンをファイルにも出力にも書きません。

道具は、問い合わせの仮の文字（`__REPOSITORY__`・`__SINCE__`）を置き換えた SQL を、`wrangler d1 execute <DB> --remote|--local --json --command=<SQL>` で 1 つずつ流して行を読みます。`wrangler` は PATH から探さず、リポジトリに入れた版（`node_modules/wrangler/bin/wrangler.js`）を、道具を動かしている `node` で動かします。

Issue #198 の本文は `--file` で流す形でしたが、`--command` に変えました。`wrangler` は `--remote` と `--file` を合わせると D1 の import の API を通り、`SELECT` の行を返さず（実行の要約の 1 行だけ）、その間は D1 が問い合わせに応えなくなるためです。`--command` なら、`--remote` でも `--local` でも行が返ります。SQL はシェルを通さずに渡し（`execFileSync`）、置き換える値は先に形を確かめている（リポジトリの形・整数の時刻）ので、`--command` に渡しても安全なままです。SQL は `--command=` に続けて 1 つの引数で渡します。問い合わせは SQL のコメント（`-- `）で始まるので、`--command` と分けて渡すと `wrangler` が SQL を引数と読み、流せません（`You must provide either --command or --file`）。D1 の名前は、流す先にある D1 の名前（`--local` はリポジトリの `wrangler.jsonc` の `d1_databases`、`--remote` は `wrangler d1 list --json` が返すアカウントの D1 の一覧）だけを受け、`wrangler` には一覧の側の文字を渡します（引数の文字は形を確かめても SonarQube Cloud が `wrangler` の引数になりうる値と見る。S8705）。Issue の題は `GET https://api.github.com/repos/<repository>/issues/<n>` の `title` で読み、読めなければ `null` にして続けます。`gh` を道具から呼ばないのは、PATH から探した別の物を動かさないためです。

## 引数

| 引数                      | 要るか | 既定               | 意味                                                                                                                    |
| ------------------------- | ------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `--repository owner/name` | 必須   | —                  | 絞るリポジトリ。`^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9_.-]+$` に合わなければ失敗（`'`・空白・頭の `-` など）           |
| `--out <ディレクトリ>`    | 必須   | —                  | 書き出す先（今のディレクトリの中。無ければ作る。親のディレクトリは要る）                                                |
| `--since <時刻>`          | 任意   | 今から 24 時間前   | 期間の始まり。ISO 8601 か UNIX 時刻のミリ秒                                                                             |
| `--remote` / `--local`    | 任意   | `--remote`         | 本番の D1 か、手元の D1 か                                                                                              |
| `--database <名前>`       | 任意   | `routines-metrics` | D1 の名前。流す先にある D1 のどれか（`--local` は `wrangler.jsonc`、`--remote` はアカウントの D1 の一覧。無ければ失敗） |
| `--deny-logins <a,b>`     | 任意   | なし               | 出さないログイン名（カンマ区切り）。出す前の守りに渡す                                                                  |

期間の終わりは、道具を動かした時刻（`until`）です。どの問い合わせも `repository` と期間の始まりで絞ります（D1 は複数のリポジトリで共有する。[repositories.md](../design/repositories.md)）。

## 5 つの JSON の形

形は `scripts/dashboard.ts` の型（`Board`・`Lead`・`Hourly`・`Waits`・`Summary`）にあります。どのファイルも頭に `repository`・`since`・`until`（期間の終わり＝動かした時刻）を持ちます。時刻は ISO 8601 の UTC の文字、時間の長さはミリ秒、費用は米ドル（小数 6 桁で丸める）です。

## 出さないもの

- 問い合わせは、人やセッションに結びつく列（`session_id`・`ccr_session_id`・`owner`・`attributes` など）を `SELECT` で選びません。
- 書く前に、5 つとも守りの関数（`assertSafe`）を通します。次のどれかがあれば失敗し、どのファイルも書きません。
  - 禁止のキー（`session_id`・`ccr_session_id`・`owner`・`login`・`user`・`host`・`hostname`・`email`。大文字小文字を問わない）
  - `--deny-logins` のログイン名（大文字小文字を問わず、英数字と `-` の並びとして一致するもの。Issue の題の中にあっても断る）
  - ただし `--repository` の値と全く同じ文字は、ログイン名を見ません（リポジトリの名前は出すと決めた値のため）。
- ホスト名・鍵・トークンは、道具が読みも書きもしません。
