# OTel の細かい記録を Axiom へ流す

Worker の OTLP の受け口（`POST /otlp/v1/logs`・`/otlp/v1/traces`・`/otlp/v1/metrics`）が受けた記録を、外のサービス Axiom にも流します（Issue #320）。調べるときに Axiom で引けるようにするためです。設定が 1 つでも欠けていれば流さず、今の動き（D1 に書く・生存の印を指揮へ渡す）のままです。

この段では、D1 への書き込みは変えません。回ごとのまとめを D1 に足し込むことと、細かい記録を D1 に書かない設定は、本物の Axiom に届くことを確かめてから、別の Issue で進めます。

## 置き場の分け方

Issue #320 の元の本文の表です。この段で作るのは「Axiom」の行だけです。

| 記録                                                                                                           | 置き場                    | 理由                                                   |
| -------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------ |
| Issue・PR・回・レビュー・工程の時間                                                                            | D1（今のまま）            | ずっと残し、SQL で結んで分析する                       |
| 回ごとのまとめ（費用・入力と出力のトークン・API の呼び出しの数・道具の数と失敗の数・モデル・最初と最後の時刻） | D1 に 1 回 1 行（別の段） | 月をまたぐ分析に使うのは、まとめだけ                   |
| OTel の細かい記録（ログ・トレース・メトリクス）                                                                | Axiom（この段）           | 量が多い。調べるときに見られれば足りる（保存は 30 日） |
| 生存の印                                                                                                       | 指揮（今のまま）          | 受けた記録すべてから作る。Axiom に頼らない             |

## 流れ

1. 受け口は、今までどおり記録を D1 に書き、生存の印を指揮へ渡します。
2. 設定があれば、受けた OTLP の JSON をキュー（名前の終わりが `-axiom`。1 つめのリポジトリでは `routines-metrics-axiom`）に入れます（`src/axiom.ts` の `enqueueAxiom`）。
   - resource に `factory.issue`・`factory.round` が無ければ、resource と記録の `session.id`・`ccr.session.id` で指揮に回を聞き（`sessionRun`。生存の印と同じ）、分かった回がちょうど 1 つなら、resource の属性に `factory.issue`・`factory.round` を文字列で足します。聞けない・分からない・違う回が混じるときは足さずに送ります。どちらかが既にある resource は、そのままです。
   - キューの 1 件の上限（128KB）に収まるよう、本文が 120,000 バイトを超えたら、記録の件数で分けて複数の件に入れます（resource・scope の形は保つ。メトリクスは 1 つのメトリクスを 1 件の記録として数える）。1 件の記録だけで上限を超えるものは送らず、数えます（`tooLarge`）。
   - 本文は UTF-8 のバイト列にして、`contentType: "v8"` で入れます（文字列で入れると、日本語が混じったときにキューが 1 字 2 バイトで数えるため）。
   - キューに入れられなくても、受け口の答え・生存の印・D1 への書き込みは変わりません（数える: `enqueueFailed`）。
3. キューの受け手（`handleAxiomBatch`）は、種類ごとに Axiom の受け口へ `POST` します。

| 種類       | 送り先                              | データセットのヘッダー    |
| ---------- | ----------------------------------- | ------------------------- |
| ログ       | `https://<AXIOM_DOMAIN>/v1/logs`    | `x-axiom-dataset`         |
| トレース   | `https://<AXIOM_DOMAIN>/v1/traces`  | `x-axiom-dataset`         |
| メトリクス | `https://<AXIOM_DOMAIN>/v1/metrics` | `x-axiom-metrics-dataset` |

- ヘッダーは `Authorization: Bearer <AXIOM_TOKEN>`・`Content-Type: application/json` と、上のデータセットのヘッダーです。
- 2xx は送れた（`sent`）。429・5xx・届かないときは、30 秒・60 秒…と倍の間をおき（10 分で止める）、キューの `max_retries`（5。`src/core/axiom.ts` の `AXIOM_MAX_RETRIES` と合わせる）まで受け直します。上限で諦めて数えます（`gaveUp`）。429 以外の 4xx（認証・データセット・形式の誤り）は、受け直さずに諦めます。
- 判定（分け方・属性の足し方・受け直すか・送り先とヘッダー）は `src/core/axiom.ts`、テストは `test/core/axiom.test.ts`・`test/worker/axiom.test.ts` です。

### 送る形式（JSON）

受け口が受けた JSON（OTLP/HTTP の JSON）のまま送ります（Issue #320 の回 1 の答えの 2）。Axiom の公式の文書では、ログとトレースの受け口は JSON を受けます。メトリクスの受け口は、前の文書では protobuf だけでした。今の文書と変更履歴では JSON も受けるとされていますが、組織ごとに有効にする必要があるとの記述もあります。本物の Axiom でメトリクスが 415 で断られたら、受け手は 4xx として諦め、`/state` の `axiom.gaveUpBy.consumer` が増えます。そのときは、Axiom の側で JSON のメトリクスを受ける設定を確かめるか、protobuf に直して送る形を別の Issue で足します。

### 重複

OTLP の送り手の送り直しと、キューの受け直しで、同じ記録が Axiom に 2 回届くことがあります。Axiom の側で 1 回にはしません。数を引くときは、重複がありうる（多めに出うる）誤差として読みます。

## 設定（持ち主の作業）

値は、リポジトリ（`wrangler.jsonc`・文書・テスト）に書きません。Worker の GitHub の環境に置き、配ります（トークンは Secrets、ほかは Variables。[deploy.md](deploy.md)）。5 つのうち 1 つでも無い・空のとき、またはドメインにスキーム（`https://`）・パス・空白が混じるときは、流しません。

| 環境の名前                                      | 値                                                                                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WORKER_ENV_AXIOM_DOMAIN`（Variables）          | 取り込み先のドメイン。地域の edge のホスト名（`us-east-1.aws.edge.axiom.co` か `eu-central-1.aws.edge.axiom.co`。Axiom の Settings → General の Edge deployment で見る）。`https://` とパスは付けない |
| `WORKER_ENV_AXIOM_TOKEN`（Secrets）             | Basic の API トークン。Dataset access で 3 つのデータセットの ingest だけを許す（edge の取り込みは個人のトークンを受けない）                                                                          |
| `WORKER_ENV_AXIOM_DATASET_LOGS`（Variables）    | ログのデータセットの名前（種類は Events）                                                                                                                                                             |
| `WORKER_ENV_AXIOM_DATASET_TRACES`（Variables）  | トレースのデータセットの名前（種類は Events）                                                                                                                                                         |
| `WORKER_ENV_AXIOM_DATASET_METRICS`（Variables） | メトリクスのデータセットの名前（種類は Metrics。Events のデータセットは使えない）                                                                                                                     |

- キューは、配る前に作ります: `npx wrangler queues create routines-metrics-axiom`（2 つめのリポジトリでは、名前の頭をそのリポジトリのものにする。`docs/repositories.md`）。
- 止めるときは、環境から `WORKER_ENV_AXIOM_TOKEN` を消して配り、Cloudflare の秘密の値 `AXIOM_TOKEN` も消します（`npx wrangler secret delete AXIOM_TOKEN`。配りは秘密の値を消さないため）。キューに残った件は、受け手が「設定が無い」として諦めて数えます。

## `GET /state` の `axiom`

数は指揮（Durable Object）の表 `axiom_counts`（1 行）に持ちます。D1 には書きません。受け口は 1 回の受け取りにつき 1 回、受け手は 1 つの batch につき 1 回、指揮へ足します（足す分が 0 なら呼ばない）。指揮に届かなければ数は落とします（少なめに出る）。

```json
{
  "axiom": {
    "enabled": true,
    "enqueued": 120,
    "sent": 117,
    "gaveUp": 2,
    "pending": 2,
    "gaveUpBy": { "consumer": 1, "tooLarge": 1, "enqueueFailed": 0 }
  }
}
```

| 項目       | 意味                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `enabled`  | 設定がそろっているか（`/state` を答えた Worker の設定）                                               |
| `enqueued` | キューに入れた件                                                                                      |
| `sent`     | 受け手が Axiom に送れた件                                                                             |
| `gaveUp`   | 諦めた数の合計（`gaveUpBy` の 3 つを足したもの）                                                      |
| `pending`  | 待ち。入れた件 − 送れた件 − 受け手が諦めた件（`gaveUpBy.consumer`）。0 より下にはしない               |
| `gaveUpBy` | `consumer`: 受け手が諦めた件・`tooLarge`: 1 件で上限を超えた記録・`enqueueFailed`: 入れられなかった件 |

配り直しの直後に指揮が前の版のまま動き、`axiomCounts` が無いときは、`axiom` を答えから抜き、`unavailable` に `axiom` を入れます（ほかの項目と同じ）。指揮の読み書きの行は、動き `axiom` として `sqlUsage.byOp` に出ます。

## Axiom での引き方の例（APL）

データセットの名前は、設定に入れた名前に置き換えます（下の `['<ログのデータセット>']` など）。Issue と回の属性は、resource の属性として届きます。列の名前は、Axiom の画面のスキーマで確かめてください（OTLP の resource の属性は `resource.` で始まる列になるのが普通です）。

```kusto
// Issue #320 の回 3 のイベントを、名前ごとに数える
['<ログのデータセット>']
| where ['resource.factory.issue'] == "320" and ['resource.factory.round'] == "3"
| summarize count() by ['attributes.event.name']
```

```kusto
// 1 つのセッションの道具の結果を、時刻の順に
['<ログのデータセット>']
| where ['attributes.session.id'] == "<セッションの ID>"
| where ['attributes.event.name'] == "tool_result"
| project _time, ['attributes.tool_name'], ['attributes.success'], ['attributes.duration_ms']
| order by _time asc
```

```kusto
// Issue ごとのスパンの数と、かかった時間の合計（トレース）
['<トレースのデータセット>']
| where isnotempty(['resource.factory.issue'])
| summarize spans = count(), total = sum(duration) by ['resource.factory.issue'], name
```
