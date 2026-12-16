# 監視のダッシュボードの材料（5 つの JSON）

監視の画面（#52）に載せるデータを、D1 から決まった形の JSON 5 つで集める道具です（Issue #198）。持ち主の手元で動かします。CI・Cron では動かしません。

- 入り口: `scripts/collect-dashboard.ts`（引数を読み、D1 と GitHub を読み、書き出す）
- 決め方: `scripts/dashboard.ts`（純な関数。GitHub も Cloudflare も読まず、時刻は引数で受ける。テストは `test/scripts/dashboard.test.ts`）
- 問い合わせ: `queries/dashboard-reviews.sql`（見直し）・`queries/dashboard-reads.sql`（読み）・`queries/dashboard-fires.sql`（起動）・`queries/dashboard-costs.sql`（費用）

## 使い方

```bash
# 直近 24 時間（既定）を、本番の D1 から
node --experimental-strip-types scripts/collect-dashboard.ts --repository owner/name --out ./dashboard

# 期間の始まりを決める（ISO 8601 か UNIX 時刻のミリ秒）。ログイン名が出ていないかも確かめる
node --experimental-strip-types scripts/collect-dashboard.ts --repository owner/name --out ./dashboard \
  --since 2031-01-01T00:00:00Z --deny-logins alice,bob

# 手元の D1（先に npx wrangler d1 migrations apply routines-metrics --local で表を作っておく）
node --experimental-strip-types scripts/collect-dashboard.ts --repository owner/name --out ./dashboard --local
```

Node 22 で動きます。依存は足していません（`wrangler` はリポジトリの `npm ci` で入るもの）。D1 は手元の `wrangler` の認証で、Issue の題は手元の `gh` の認証で読みます。鍵・トークンは道具が扱いません（ファイルにも書かない）。

道具は、問い合わせの仮の文字（`__REPOSITORY__`・`__SINCE__`）を置き換えた SQL を、`npx wrangler d1 execute <DB> --remote|--local --json --command <SQL>` で 1 つずつ流して行を読みます。

Issue #198 の本文は `--file` で流す形でしたが、`--command` に変えました。`wrangler` は `--remote` と `--file` を合わせると D1 の import の API を通り、`SELECT` の行を返さず（実行の要約の 1 行だけ）、その間は D1 が問い合わせに応えなくなるためです。`--command` なら、`--remote` でも `--local` でも行が返ります。SQL はシェルを通さずに渡し（`execFileSync`）、置き換える値は先に形を確かめている（リポジトリの形・整数の時刻）ので、`--command` に渡しても安全なままです。Issue の題は `gh api repos/<repository>/issues/<n> --jq .title` で読み、読めなければ `null` にして続けます。

## 引数

| 引数                      | 要るか | 既定               | 意味                                                                                    |
| ------------------------- | ------ | ------------------ | --------------------------------------------------------------------------------------- |
| `--repository owner/name` | 必須   | —                  | 絞るリポジトリ。`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` に合わなければ失敗（`'`・空白など） |
| `--out <ディレクトリ>`    | 必須   | —                  | 書き出す先（無ければ作る）                                                              |
| `--since <時刻>`          | 任意   | 今から 24 時間前   | 期間の始まり。ISO 8601 か UNIX 時刻のミリ秒                                             |
| `--remote` / `--local`    | 任意   | `--remote`         | 本番の D1 か、手元の D1 か                                                              |
| `--database <名前>`       | 任意   | `routines-metrics` | D1 の名前（`wrangler.jsonc` の `database_name`）                                        |
| `--deny-logins <a,b>`     | 任意   | なし               | 出さないログイン名（カンマ区切り）。出す前の守りに渡す                                  |

期間の終わりは、道具を動かした時刻（`until`）です。どの問い合わせも `repository` と期間の始まりで絞ります（D1 は複数のリポジトリで共有する。[repositories.md](repositories.md)）。

## 5 つの JSON の形

どのファイルも、頭に次の 3 つのキーを持ちます。

| キー         | 型   | 意味                                          |
| ------------ | ---- | --------------------------------------------- |
| `repository` | 文字 | `--repository` の値                           |
| `since`      | 文字 | 期間の始まり（ISO 8601 の UTC。末尾が `Z`）   |
| `until`      | 文字 | 期間の終わり＝動かした時刻（ISO 8601 の UTC） |

時刻はどれも ISO 8601 の UTC の文字、時間の長さはミリ秒の数、費用は米ドルの数（小数 6 桁で丸める）です。

### `board.json`（今の盤面）

`issues`: 期間の中で見直しに出た Issue ごとに 1 つ（番号の順）。

| キー    | 型            | 意味                                                  |
| ------- | ------------- | ----------------------------------------------------- |
| `issue` | 数            | Issue の番号                                          |
| `title` | 文字か `null` | Issue の題（読めなければ `null`）                     |
| `phase` | 文字か `null` | 期間の中で最後の見直しの状態（`implementing` など）   |
| `wait`  | 文字か `null` | 最後の見直しの人待ちの理由（人待ちでなければ `null`） |
| `at`    | 文字          | 最後の見直しの時刻                                    |

### `lead.json`（工程ごとの時間）

`issues`: Issue ごとに 1 つ（番号の順）。見直しの行を時刻の順に並べ、隣の行との差を、前の行の `phase` の時間として足します。最後の行は `until` までを足します。期間の始まりより前の時間は入りません。

| キー       | 型                   | 意味                                                              |
| ---------- | -------------------- | ----------------------------------------------------------------- |
| `issue`    | 数                   | Issue の番号                                                      |
| `title`    | 文字か `null`        | Issue の題                                                        |
| `phases`   | `{ 状態の名前: 数 }` | 状態ごとの時間（ミリ秒）。状態の名前が無い行は `(unknown)` に足す |
| `total_ms` | 数                   | `phases` の合計（ミリ秒）                                         |

### `hourly.json`（時間帯ごとの起動と読み）

`hours`: UTC の 1 時間ごとに 1 つ（時刻の順）。期間の始まりと最初の行の遅いほうの時間帯から、`until` と最後の行の遅いほうの時間帯まで、間を空けずに並べます。行が 1 つも無ければ空の配列です。

| キー          | 型             | 意味                                                                                                                                   |
| ------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `hour`        | 文字           | 時間帯の始まり（例 `2031-01-06T09:00:00.000Z`。09:00:00.000 から 09:59:59.999 まで）                                                   |
| `fires`       | `{ 結果: 数 }` | `routine_fire_attempts` の `result` ごとの本数。`fired`・`rate-limited`・`error`・`fatal`・`dropped-shadow`・`(unknown)` は 0 でも出す |
| `fires_total` | 数             | 起動の本数の合計（`(unknown)` も含む）                                                                                                 |
| `api_calls`   | 数             | 読み＝指揮が見直しで GitHub を読んだ回数（`plan_shadow.api_calls` の合計。読めなかった見直しも数える）                                 |

`(unknown)` は、結果の分からない起動（`result` が NULL の行）です。指揮は `/fire` を呼ぶ前に結果の無い行を書き、結果を受けてから埋めます。その間に落ちると NULL のまま残るので、除かずに起動として数えます（`summary` も同じ）。

### `waits.json`（待ちと人待ち）

期間の中で最後の見直しを、Issue ごとに見て数えます。

| キー                | 型                   | 意味                                                      |
| ------------------- | -------------------- | --------------------------------------------------------- |
| `phase_waits`       | `{ 状態の名前: 数 }` | 最後の `phase` が `-wait` で終わる Issue の数（状態ごと） |
| `human_waits`       | `{ 理由: 数 }`       | 最後の `wait` が `null` でない Issue の数（理由ごと）     |
| `phase_waits_total` | 数                   | `phase_waits` の合計                                      |
| `human_waits_total` | 数                   | `human_waits` の合計                                      |

### `summary.json`（全体の数字）

| キー              | 型             | 意味                                                                                       |
| ----------------- | -------------- | ------------------------------------------------------------------------------------------ |
| `issues`          | 数             | 見直し・起動・費用のどれかに出た Issue の数（番号の無い費用は数えない）                    |
| `fires`           | 数             | 起動の本数                                                                                 |
| `fires_by_result` | `{ 結果: 数 }` | 起動の結果ごとの本数（`hourly` の `fires` と同じ形）                                       |
| `api_calls`       | 数             | 読みの合計                                                                                 |
| `cost_usd`        | 数             | 費用の合計（米ドル。`otel_events.cost_usd`）                                               |
| `cost_by_issue`   | 配列           | `{ issue: 数か null, cost_usd: 数 }`。番号の順で、番号の無い費用は最後に `null` でまとめる |

## 出さないもの

- 問い合わせは、人やセッションに結びつく列（`session_id`・`ccr_session_id`・`owner`・`attributes` など）を `SELECT` で選びません。
- 書く前に、5 つとも守りの関数（`assertSafe`）を通します。次のどれかがあれば失敗し、どのファイルも書きません。
  - 禁止のキー（`session_id`・`ccr_session_id`・`owner`・`login`・`user`・`host`・`hostname`・`email`。大文字小文字を問わない）
  - `--deny-logins` のログイン名（大文字小文字を問わず、英数字と `-` の並びとして一致するもの。Issue の題の中にあっても断る）
  - ただし `--repository` の値と全く同じ文字は、ログイン名を見ません（リポジトリの名前は出すと決めた値のため）。
- ホスト名・鍵・トークンは、道具が読みも書きもしません。
