# Fallow Cloud の実行時カバレッジ

配った Worker の中で実際に呼ばれた関数を、Fallow Cloud に送ります。静的な解析だけでは分からない「本番で一度も呼ばれない関数」を見るためです。あわせて、関数ごとの時間・本番で起きた誤り・受け口ごとの呼び出しの数も送ります。鍵が無い Worker では何もしません。

## 送る信号

| 信号       | 送るもの                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| カバレッジ | 呼ばれた関数の計数の差分                                                                                                                                                                                  |
| 時間       | 関数ごとの時間（`__fallow_wall_time__` の差分。測った回数・全体の時間・自分だけの時間）。100 回に 1 回の呼び出しだけを測る。カバレッジと同じ送りの `wallTime` に乗る                                      |
| 誤り       | 入り口（fetch・Cron・キュー）から投げられた誤り（`captureRequestError`）と、Cron とオーケストレーターのアラームで受け止めて続けた誤り（`captureError`）。内訳付き。カバレッジと同じ送りの `errors` に乗る |
| ルート     | `src/index.ts` の `ROUTES` で道と方法が合った呼び出しの数（`{route, method, requests, serverErrors}`。受け手が投げたら 500 として数える）。カバレッジとは別の送り                                         |

## 流れ

配り（`.github/workflows/deploy-worker.yml` の `deploy`）が、1 つの commit の 40 桁の SHA で、次の 5 つを揃えます。

| 段           | すること                                                                                                                                                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 計数を付ける | `scripts/instrument-coverage.ts` が、束ねる前の src の `.ts` に Istanbul の計数と関数ごとの時間の計数を付ける（commit せず、配った後に戻す）                                                                                                                           |
| beacon       | 配った Worker の中で `src/telemetry/coverage.ts` が計数の差分を `POST /v1/ingest` に送る。commit は `GIT_SHA`（配りが `--var` で入れる 40 桁の SHA）                                                                                                                   |
| source map   | `wrangler deploy --outdir dist` が書いた map を `fallow coverage upload-source-maps` で送る                                                                                                                                                                            |
| 関数の一覧   | `/health` を確かめた後に、計数を付ける前の src から作り、`fallow coverage upload-inventory --with-callers --include-paths 'src/**'` で送る（呼ばれなかった関数を「未計測」と分けるため。呼び出し元の辺は、ルートの数と突き合わせるため。一覧を送ると配りも登録される） |
| 配りの登録   | 一覧の後に `POST /v1/deployments` でも知らせる                                                                                                                                                                                                                         |

最後に、確かめの口（`GET /v1/repos/<プロジェクト>/activation?sha=<SHA>`）で `complete` を読み、まとめに出します。Fallow Cloud が落ちていても配りは止めません（source map・一覧・登録の段は失敗しても続ける）。計数を付けられないファイルがあるときだけ、マイグレーションを当てる前に止まります。配りが途中で止まったときは、一覧も登録も送りません。

## 決めたこと

- beacon は `@fallow-cli/beacon/cloudflare`（Workers 向け。Node 向けの `NODE_V8_COVERAGE` は Workers に無い）。Workers では V8 の計数を取れないので、配る前に Istanbul の計数を付けます。
- wrangler の束ね（esbuild）は Vite・Rollup の plugin を取れないので、束ねる前の src を書き換えます。beacon の `fallowCoveragePlugin` は計数の道具に `wallTime` を渡せないので、plugin と同じ引数（`sourceMap`・`nameCallbackArguments`・`trackOptionalChainBranches: false`）に `wallTime` を足して、計数の道具（`oxc-coverage-instrument` の `instrument()`）を直に呼びます。付けるファイルの選び方は plugin の `instrumentsPath` を使います。計数に入る道はリポジトリの根からの道（`src/...`）で、一覧の道と同じです。元の行は変換の map を埋めて保つので、wrangler の source map も元の src を指します。
- 関数ごとの時間を測るのは、100 回に 1 回の呼び出しです（計数の道具の既定。2026-12-21 に持ち主が決めた）。測る回は時計を 2 度読み、`async` の関数では約束をもう 1 度 `await` するので、全部は測りません。配った後に Fallow Cloud の件数を見て、足りなければ上げます。
- 関数ごとの時間の読み方: Workers の時計は I/O の後にしか進みません。出るのは I/O（fetch・D1・Durable Object・キューなど）を待った時間で、計算だけの関数は 0 になります。`async` の関数は、約束が片付くまでを測ります。
- 計数は isolate ごとに溜まります。Worker の受け手（fetch・Cron・キュー）に加え、オーケストレーター（Durable Object）のアラームの終わりでも送ります。オーケストレーターは別の isolate で動くことがあり、そこで呼ばれた関数を拾うためです。beacon は isolate に 1 つにし、同じ isolate で両方が動いても差分を 2 度送りません。
- 送る間は beacon の既定（isolate の最初はすぐ、後は 15 秒より空ける。Cron・キューは終わるたび）。呼び出しが少ないので、まとめ役の Durable Object（`FallowCoverageRelay`）は使いません。
- 一覧の入り口のルートは、Fallow の道具が枠組み（Express・Hono など）から見つけます。この Worker の受け口は手書きの表（`src/index.ts` の `ROUTES`）なので、入り口のルートは一覧に入りません。呼び出し元の辺だけが付きます（2026-12-21 の手元の試し: 1,667 関数のうち 406 関数）。
- beacon は受け手（fetch・Cron・キュー・オーケストレーターのアラーム）を呼ぶ前に作ります。誤りを集める口は `withErrorCapture` を呼ぶまで開かないので、呼び出しの終わりに作ると、isolate の最初の呼び出しの誤りを落とすためです。
- ルートの数は、`createRouteUsage` の間（タイマー）を 0 にして、`flush()` を `ctx.waitUntil` に渡して自分で送ります。Workers には呼び出しの外でタイマーを動かし続ける場が無いためです。間はカバレッジと同じにします。
- 受け止めて続ける誤りを数えるのは、Cron とアラームだけです。どちらも人が見ていない所で毎回動き、失敗が続いても応答に出ないためです。ほかの `console.error` の所は、足りなければ別に足します。
- 手書きの `ROUTES` のルートは、Fallow の関数の一覧（入り口のルートを枠組みから見つける）には入らない見込みです。Fallow Cloud の側で `ROUTE_USAGE` のフラグも要るかもしれません。ルートがどう見えるかは、配った後に持ち主が確かめます。
- 依存は、Workers 向けの beacon が送らないので、自分で足します。配りが、配らない束ね（`wrangler deploy --dry-run`）の source map から入った npm パッケージの名前を拾い（`scripts/bundled-packages.ts`）、Worker の変数 `BUNDLED_PACKAGES` に入れます。Worker は beacon の `beforeSend` で、送る物に `dependencies` を足します。形は Node 向けの beacon が読み込んだモジュールを送るときと同じ（呼び出しの数は 0）で、分かるのは「束ねに入った」ことだけです。呼ばれた数は取れません。Fallow Cloud がこの形を受けなければ外します。
- 計数を付けると、束ねた Worker が大きくなります。2026-12-21 の手元の試し（esbuild で `src/index.ts` を束ね、`gzip -9` で測る）で、計数なしが 816 KiB・gzip 201 KiB、Istanbul の計数だけが 3,252 KiB・gzip 500 KiB、関数ごとの時間の計数も足すと 4,528 KiB・gzip 630 KiB です。Cloudflare の上限（無料 3 MB・有料 10 MB。gzip の後）には収まります。

## 鍵を置く（持ち主）

1. Fallow Cloud で、このリポジトリのプロジェクト（`namu112358/factory-orchestrator`）の鍵を 2 つ作ります。
   - 全部の鍵（`fallow_live_k1_` で始まる）: CI が一覧・source map・登録・確かめに使う。
   - 送るだけの鍵（`fallow_srv_k1_` か `fallow_pub_k1_` で始まる）: Worker の beacon が使う。Worker から漏れても、計数を送ることしかできません。
2. GitHub のリポジトリの Secrets に、全部の鍵を `FALLOW_API_KEY` で置きます（全部の Worker で共用）。
3. 送りたい Worker の GitHub の環境の Secrets に、送るだけの鍵を `WORKER_SECRET_BEACON_API_KEY` で置きます。置かなかった Worker は、計数を付けずに今までどおり配ります。
4. 次の配りのまとめの「実行時カバレッジ」で、揃ったか（`complete`）を見ます。揃っていなければ、まとめに出た確かめの口の答えで、残りの段を見ます。

片方の鍵しか無いときは、計数を付けずに配り、まとめに出します。止めるときは、`FALLOW_API_KEY` を消して配り直します（どの Worker も計数を付けずに配る。Worker に残った送るだけの鍵は、計数が無いので使われない）。

## エージェントの skill を入れる・上げる

`.claude/skills/fallow/` は、`node_modules` の Fallow の説明を指すだけの skill で、標準の道具が書きます。

```bash
node_modules/.bin/fallow setup agent install --harness claude --without guide --without mcp --without hooks
rm -r .claude/skills/fallow-setup
```

- `fallow-setup` も一緒に書かれるので消します（入れるときにしか使わないため）。
- `node_modules` が symlink の作業ディレクトリでは流しません。指すだけの skill でなく、説明の全文の写し（43 ファイル）が書かれるためです。
