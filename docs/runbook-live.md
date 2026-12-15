# 影から live に替える手順

指揮（Director）を影（`DIRECTOR_MODE` が `shadow`）から live に替え、本物の Routine を起動するまでの手順です。人が行います。エージェントは、デプロイも、画面の操作もしません。

## 先に結論

- 替えるのは、Cloudflare の 1 つの値（`DIRECTOR_MODE` を `live`）です。その前に、Routine・Routine 用の環境・Cloudflare の秘密の値をそろえ、D1 のマイグレーション（`0006_pre_live.sql`）を当てます。
- 同じ値を 2 か所に置く鍵が 4 つあります（下の「値の対応」）。値そのものは、この文書にもファイルにも書きません。
- 試しの Issue を 1 つ流し、`GET /state` と D1 の 6 つの表で、起動・着手・終わり・OpenTelemetry の記録がそろうことを確かめます。
- 止めるときは、`DIRECTOR_MODE` を `shadow` に戻してデプロイします。キューに残った依頼と写しは、外へ出ません。

## 1. 前提

| 確かめること                             | どう確かめるか                                                                                                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issue #13 の直しが入っている             | `probe/setup` に `migrations/0006_pre_live.sql` がある                                                                                                            |
| 影でデプロイ済みで、Webhook を受けている | D1 の `github_events` に、本物の Webhook の行がある                                                                                                               |
| 試しで作った記録を消してある             | D1 の `routine_*`・`director_actions`・`turn_transitions` に、作り物の行が無い                                                                                    |
| 指揮の SQLite に新しい表と列がある       | 影のまま、Issue #13 の版をデプロイした後に、何か 1 つ出来事を受けている（指揮は作られるときに `labels` の表と `fires.started_at` の列を足す。今ある行は壊さない） |

## 2. 持ち主が画面ですること

### 2-1. Routine を作る

1. Routine を新しく作ります。開くリポジトリは、Issue を実装するリポジトリです。
2. 指示文には、`docs/routine-prompt.md` の「指示文」の節を貼ります（貼る前に読み、直すところを直す）。
3. API のトリガーを足し、トリガーの URL とトークンを控えます。トークンは、この後すぐに Cloudflare の秘密の値（`ROUTINE_FIRE_TOKEN`）に入れ、ほかには残しません。
4. Routine を動かす環境に、次の 2-2 で作る環境を選びます。

### 2-2. Routine 用の環境を作る

環境は持ち主だけが使う形（個人の環境）にします。環境変数は平文で保存されるためです。

1. **ネットワーク**: Worker のホスト（`<Worker の URL>` のホスト名）を、許可するホストに足します。
2. **ネットワークの秘密の値**: Worker のホストに、`Authorization: Bearer <OTLP の鍵>` を置きます。OpenTelemetry の送り手は、鍵を環境変数に持ちません（プロキシが送るときに付ける）。
3. **環境変数**: 下の表の名前を置きます。

| 名前                           | 値                                                       | 読むもの                                |
| ------------------------------ | -------------------------------------------------------- | --------------------------------------- |
| `FACTORY_WORKER_URL`           | Worker の URL（`https://` から、末尾の `/` なし）        | 指示文（`/claim`・`/done` の送り先）    |
| `FACTORY_CLAIM_KEY`            | `/claim` の鍵（下の「値の対応」）                        | 指示文（`X-Factory-Claim-Key` で送る）  |
| `FACTORY_SIGNAL_URL`           | Worker の URL（フックを有効にするときだけ）              | フック（`.claude/hooks/notify.mjs`）    |
| `FACTORY_SIGNAL_KEY`           | フックの知らせの鍵（フックを有効にするときだけ）         | フック（`X-Factory-Signal-Key` で送る） |
| `CLAUDE_CODE_ENABLE_TELEMETRY` | `1`                                                      | Claude Code（OpenTelemetry）            |
| `OTEL_LOGS_EXPORTER`           | `otlp`                                                   | 同上                                    |
| `OTEL_METRICS_EXPORTER`        | `otlp`                                                   | 同上                                    |
| `OTEL_EXPORTER_OTLP_PROTOCOL`  | `http/json`                                              | 同上                                    |
| `OTEL_EXPORTER_OTLP_ENDPOINT`  | `<Worker の URL>/otlp`（送り手が `/v1/logs` などを足す） | 同上                                    |

- 指示文が読む送り先の名前は `FACTORY_WORKER_URL` です（`/claim` の URL は、指示文が `$FACTORY_WORKER_URL/claim` と組み立て、`/fire` の本文の `claim_url` と同じかを確かめる）。
- フックの知らせは、`.claude/settings.json` に `notify.mjs` を足すまで送られません（足すのは、受け口をデプロイした後に持ち主が行う。`AGENTS.md`）。

### 値の対応（同じ値を 2 か所に置くもの）

| 鍵・値                     | Cloudflare の側（`wrangler secret put`・`vars`） | Routine の側                                                                                           |
| -------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `/claim` の鍵              | 秘密の値 `ROUTINE_CLAIM_KEY`                     | 環境変数 `FACTORY_CLAIM_KEY`                                                                           |
| フックの知らせの鍵         | 秘密の値 `SIGNAL_KEY`                            | 環境変数 `FACTORY_SIGNAL_KEY`                                                                          |
| OpenTelemetry の鍵         | 秘密の値 `OTLP_KEY`                              | ネットワークの秘密の値（Worker のホストの `Authorization`）                                            |
| Routine を起動するトークン | 秘密の値 `ROUTINE_FIRE_TOKEN`                    | Routine の API のトリガー（2-1 で控えたもの）                                                          |
| Routine のトリガーの URL   | `vars.ROUTINE_FIRE_URL`                          | Routine の API のトリガー                                                                              |
| Worker の URL              | `vars.WORKER_PUBLIC_URL`                         | 環境変数 `FACTORY_WORKER_URL`・`FACTORY_SIGNAL_URL`・`OTEL_EXPORTER_OTLP_ENDPOINT`、ネットワークの許可 |

- 3 つの口（`/claim`・`/done`・`/signal`）は、口ごとのヘッダ（`X-Factory-Claim-Key`・`X-Factory-Done-Token`・`X-Factory-Signal-Key`）で鍵を受けます。プロキシは、Worker のホストへの `Authorization` を OpenTelemetry の鍵で上書きするので、`Authorization` で送ると届きません。

### 分かっている制約: OpenTelemetry の記録と、Issue・回の結び方

- `OTEL_RESOURCE_ATTRIBUTES` は、環境に固定の値しか置けません。起動ごとに変わる Issue の番号と回（`factory.issue`・`factory.round`）は、付けられません。
- そこで、Routine は `/claim` の本文に、自分のセッションの ID（環境変数 `CLAUDE_CODE_SESSION_ID`）を `session_id` として添えます（`docs/routine-prompt.md`）。Worker は `routine_claims.session_id` に残します（Issue #13 の PR で作った）。
- OpenTelemetry の記録は、`otel_events.session_id`（Claude Code の `session.id`）と `routine_claims.session_id` を結んで、Issue と回に当てます。

```sql
SELECT c.issue, c.run, e.name, COUNT(*) AS events, SUM(e.cost_usd) AS cost_usd
FROM otel_events e
JOIN routine_claims c ON c.session_id = e.session_id AND c.claimed = 1
GROUP BY c.issue, c.run, e.name
ORDER BY c.issue, c.run, e.name;
```

- まだ確かめていないこと: Routine のセッションに `CLAUDE_CODE_SESSION_ID` があり、その値が OpenTelemetry の `session.id` と同じか。クラウドのセッション（このリポジトリで作業したもの）には、この名前の変数がありました。試しの Issue で、上の問い合わせが行を返すかで確かめます。返さなければ、`/fire` の答えのセッションの ID（`routine_fire_attempts.session_id`）と `otel_events.ccr_session_id` を結ぶ形を試します。

## 3. Cloudflare の側ですること

1. D1 のマイグレーションを当てます（`0006_pre_live.sql`。今ある行は壊さない）。

   ```bash
   npx wrangler d1 migrations apply routines-metrics --remote
   ```

2. 秘密の値を本物にします（値は対話で入れる。コマンドの履歴にも残さない）。

   | 名前                 | 中身                                                         |
   | -------------------- | ------------------------------------------------------------ |
   | `ROUTINE_FIRE_TOKEN` | 2-1 で控えた Routine のトリガーのトークン                    |
   | `GITHUB_WRITE_TOKEN` | Issue のラベルを書けるトークン（対象のリポジトリだけ）       |
   | `ROUTINE_CLAIM_KEY`  | `/claim` の鍵（Routine の環境の `FACTORY_CLAIM_KEY` と同じ） |
   | `OTLP_KEY`           | OpenTelemetry の鍵（ネットワークの秘密の値と同じ）           |

   ```bash
   npx wrangler secret put ROUTINE_FIRE_TOKEN
   ```

3. `wrangler.jsonc` の `vars` を置き換えます。

   | 名前                | 置き換える値                     |
   | ------------------- | -------------------------------- |
   | `ROUTINE_FIRE_URL`  | Routine のトリガーの URL         |
   | `WORKER_PUBLIC_URL` | この Worker の URL               |
   | `GITHUB_REPOSITORY` | 対象のリポジトリ（`owner/name`） |
   | `DIRECTOR_MODE`     | `live`                           |

4. デプロイします（`npx wrangler deploy`）。

## 4. 確かめ方

試しの Issue を 1 つ作り、`status:ready` を付けて、次の順に見ます。

| 順  | 起きること                 | 見るところ                                                                                                                            |
| --- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 関門を通り、AI の番になる  | `GET /state`（`turn` が `ai`・`run` が 1）。D1 の `turn_transitions`（`ready`・`gate`）・`director_actions`（`fire` が `shadow = 0`） |
| 2   | Routine が起動する         | D1 の `routine_fire_attempts`（`result` が `fired`）・`routine_fires`（`status` が `fired`）                                          |
| 3   | Routine が回を取る         | D1 の `routine_claims`（`claimed = 1`・`session_id` が入る）。GitHub のラベルが `status:in-progress` だけになる                       |
| 4   | 作業中の記録が届く         | D1 の `otel_events`（上の問い合わせで Issue と回に結べる）。フックを有効にしていれば `session_signals`                                |
| 5   | Routine が終わりを知らせる | D1 の `routine_dones`（`result` が `accepted`）。`GET /state` の `turn` が `outside`（PR を作った）か `human`                         |

- 起動から着手まで 15 分を過ぎても `routine_claims` に行が無ければ、指揮は回 2 で出し直します（`turn_transitions` の `expire`）。2 回続くと人の番になり、`status:needs-human` を写します。
- 集計は `queries/` の SQL で見ます（`README.md` の「集計の問い合わせ」）。

## 5. 止め方

1. `wrangler.jsonc` の `vars.DIRECTOR_MODE` を `shadow` に戻し、デプロイします。
2. 戻した後に起きること:
   - 指揮は、新しく決めた「すること」をキューに送りません（`director_actions` に `shadow = 1` で残すだけ）。
   - キューに残っていた起動の依頼は、`/fire` を呼ばずに捨てます（`routine_fire_attempts` に `dropped-shadow` で残る）。ラベルの写しも、GitHub に書かずに捨てます。
   - もう起動したセッションは止まりません。そのセッションの `/claim`・`/done` は、今までどおり受けます。止めるときは、Routine の画面でセッションを止めます。
3. 急ぐときは、Routine のトリガーを無効にします。`/fire` が 4xx を返せば、指揮はすぐに起動をあきらめて人の番にします（5xx なら、5 回やり直した後か、起動を待つ上限の 1 時間の後）。
