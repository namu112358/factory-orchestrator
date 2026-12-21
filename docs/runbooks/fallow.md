# Fallow Cloud の実行時カバレッジ

配った Worker の中で実際に呼ばれた関数を、Fallow Cloud に送ります。静的な解析だけでは分からない「本番で一度も呼ばれない関数」を見るためです。鍵が無い Worker では何もしません。

## 流れ

配り（`.github/workflows/deploy-worker.yml` の `deploy`）が、1 つの commit の 40 桁の SHA で、次の 5 つを揃えます。

| 段           | すること                                                                                                                                                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 計数を付ける | `scripts/instrument-coverage.ts` が、束ねる前の src の `.ts` に Istanbul の計数を付ける（commit せず、配った後に戻す）                                                                                                                                                 |
| beacon       | 配った Worker の中で `src/telemetry/coverage.ts` が計数の差分を `POST /v1/ingest` に送る。commit は `GIT_SHA`（配りが `--var` で入れる 40 桁の SHA）                                                                                                                   |
| source map   | `wrangler deploy --outdir dist` が書いた map を `fallow coverage upload-source-maps` で送る                                                                                                                                                                            |
| 関数の一覧   | `/health` を確かめた後に、計数を付ける前の src から作り、`fallow coverage upload-inventory --with-callers --include-paths 'src/**'` で送る（呼ばれなかった関数を「未計測」と分けるため。呼び出し元の辺は、ルートの数と突き合わせるため。一覧を送ると配りも登録される） |
| 配りの登録   | 一覧の後に `POST /v1/deployments` でも知らせる                                                                                                                                                                                                                         |

最後に、確かめの口（`GET /v1/repos/<プロジェクト>/activation?sha=<SHA>`）で `complete` を読み、まとめに出します。Fallow Cloud が落ちていても配りは止めません（source map・一覧・登録の段は失敗しても続ける）。計数を付けられないファイルがあるときだけ、マイグレーションを当てる前に止まります。配りが途中で止まったときは、一覧も登録も送りません。

## 決めたこと

- beacon は `@fallow-cli/beacon/cloudflare`（Workers 向け。Node 向けの `NODE_V8_COVERAGE` は Workers に無い）。Workers では V8 の計数を取れないので、配る前に Istanbul の計数を付けます。
- wrangler の束ね（esbuild）は Vite・Rollup の plugin を取れないので、beacon の `fallowCoveragePlugin` の変換を、束ねる前の src に当てます。計数に入る道はリポジトリの根からの道（`src/...`）で、一覧の道と同じです。元の行は変換の map を埋めて保つので、wrangler の source map も元の src を指します。
- 計数は isolate ごとに溜まります。Worker の受け手（fetch・Cron・キュー）に加え、指揮（Durable Object）のアラームの終わりでも送ります。指揮は別の isolate で動くことがあり、そこで呼ばれた関数を拾うためです。beacon は isolate に 1 つにし、同じ isolate で両方が動いても差分を 2 度送りません。
- 送る間は beacon の既定（isolate の最初はすぐ、後は 15 秒より空ける。Cron・キューは終わるたび）。呼び出しが少ないので、まとめ役の Durable Object（`FallowCoverageRelay`）は使いません。
- 一覧の入り口のルートは、Fallow の道具が枠組み（Express・Hono など）から見つけます。この Worker の受け口は手書きの表（`src/index.ts` の `ROUTES`）なので、入り口のルートは一覧に入りません。呼び出し元の辺だけが付きます（2026-12-21 の手元の試し: 1,667 関数のうち 406 関数）。
- 計数を付けると、束ねた Worker が大きくなります（2026-12-21 の手元の試し: 689 KiB・gzip 176 KiB → 3,149 KiB・gzip 490 KiB）。Cloudflare の上限（無料 3 MB・有料 10 MB。gzip の後）には収まります。

## 鍵を置く（持ち主）

1. Fallow Cloud で、このリポジトリのプロジェクト（`namu112358/factory-orchestrator`）の鍵を 2 つ作ります。
   - 全部の鍵（`fallow_live_k1_` で始まる）: CI が一覧・source map・登録・確かめに使う。
   - 送るだけの鍵（`fallow_srv_k1_` か `fallow_pub_k1_` で始まる）: Worker の beacon が使う。Worker から漏れても、計数を送ることしかできません。
2. GitHub のリポジトリの Secrets に、全部の鍵を `FALLOW_API_KEY` で置きます（全部の Worker で共用）。
3. 送りたい Worker の GitHub の環境の Secrets に、送るだけの鍵を `WORKER_SECRET_BEACON_API_KEY` で置きます。置かなかった Worker は、計数を付けずに今までどおり配ります。
4. 次の配りのまとめの「実行時カバレッジ」で、揃ったか（`complete`）を見ます。揃っていなければ、まとめに出た確かめの口の答えで、残りの段を見ます。

片方の鍵しか無いときは、計数を付けずに配り、まとめに出します。止めるときは、`FALLOW_API_KEY` を消して配り直します（どの Worker も計数を付けずに配る。Worker に残った送るだけの鍵は、計数が無いので使われない）。
