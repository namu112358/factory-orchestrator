# 影から live に替える手順

オーケストレーター（Director）を影（`DIRECTOR_MODE` が `shadow`）から live に替え、本物の Routine を起動するまでの手順です。人が行います。エージェントは、デプロイも、画面の操作もしません。

別のリポジトリに、まず影で並べて入れるときの手順（Webhook・秘密の値の名前・確かめ方・書き込みありに替える条件）は、[shadow.md](shadow.md) にあります。

## 先に結論

- 替えるのは、Cloudflare の 1 つの値（`DIRECTOR_MODE` を `live`）です。その前に、Routine・Routine 用の環境・Cloudflare の秘密の値をそろえます。
- D1 のマイグレーション（`0006_pre_live.sql`）は、Issue #13 の版の Worker を（影でも）デプロイする**前**に当てます。後だと、新しい列に書けず、オーケストレーターの記録が溜まります。
- 同じ値を 2 か所に置く鍵が 4 つあります（下の「値の対応」）。値そのものは、この文書にもファイルにも書きません。
- 試しの Issue を 1 つ流し、`GET /state` と D1 の 6 つの表で、起動・着手・終わり・OpenTelemetry の記録がそろうことを確かめます。
- 止めるときは、`DIRECTOR_MODE` を `shadow` に戻してデプロイします。キューに残った依頼と写しは、外へ出ません。急ぐときは、配り直さずに `paused` にします（[6. 止め方](#6-止め方) の 5）。

## 1. 前提

| 確かめること                                     | どう確かめるか                                                                                                                                                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issue #13 の直しが入っている                     | `main` に `migrations/0006_pre_live.sql` がある                                                                                                                                                                         |
| マイグレーションを、デプロイの前に当てた         | `npx wrangler d1 migrations list routines-metrics --remote` で `0006_pre_live.sql` が当たっている（当ててから、Issue #13 の版を影でデプロイする）                                                                       |
| 影でデプロイ済みで、Webhook を受けている         | D1 の `github_events` に、本物の Webhook の行がある                                                                                                                                                                     |
| 試しで作った記録を消してある                     | D1 の `routine_*`・`director_actions`・`turn_transitions` に、作り物の行が無い                                                                                                                                          |
| オーケストレーターの SQLite に新しい表と列がある | 影のまま、Issue #13 の版をデプロイした後に、何か 1 つ出来事を受けている（オーケストレーターは作られるときに `labels` の表と、`fires.started_at`・`issues.stalled`・`claims.session_id` の列を足す。今ある行は壊さない） |

## 2. 持ち主が画面ですること

### 2-1. Routine を作る

1. Routine を新しく作ります。開くリポジトリは、Issue を実装するリポジトリの 1 つだけにします（2 つ以上だと、リポジトリのフックが動かない。[add-repository.md](add-repository.md) の「フックが動く条件」）。
2. 指示文には、`docs/routine/prompt.md` の「指示文」の節を、そのまま貼ります。手順は起動のたびに Worker から取るので、手順が変わっても貼り直しは要りません。
3. API のトリガーを足し、トリガーの URL とトークンを控えます。トークンは、この後すぐに Worker の GitHub の環境の Secrets に置き、ほかには残しません（人ごとの口・台帳のリポジトリの口は `ROUTINE_FIRE_PORTS_BY_LOGIN`、環境の値で指すリポジトリの既定の口は `WORKER_SECRET_ROUTINE_FIRE_TOKEN`）。
4. Routine を動かす環境に、次の 2-2 で作る環境を選びます。

### 2-2. Routine 用の環境を作る

環境は持ち主だけが使う形（個人の環境）にします。環境変数は平文で保存されるためです。

1. **ネットワーク**: Worker のホスト（`<Worker の URL>` のホスト名）を、許可するホストに足します。
2. **環境変数**: 下の表の名前を置きます。OpenTelemetry の鍵も環境変数です（ネットワークの秘密の値では届かない。理由は [setup.md](setup.md) の「OTLP の受け口を使う」の 3）。

誤りやすい所:

- URL は、どれも `https://` から書きます。
- URL にリポジトリの頭（`/r/<owner>/<repo>`）は入れません。環境は Worker ごとに 1 つで、同じ Worker が見るリポジトリの Routine で使い回します（[add-repository.md](add-repository.md) の「台帳に足す」の 4）。
- Worker を替えたら、環境変数だけでなく、1 の許可するホストも、新しい Worker のものに替えます。
- `FACTORY_SIGNAL_URL`・`FACTORY_SIGNAL_KEY` は、フックの知らせを足すまで要りません。

| 名前                                  | 値                                                       | 読むもの                                |
| ------------------------------------- | -------------------------------------------------------- | --------------------------------------- |
| `FACTORY_WORKER_URL`                  | Worker の URL（`https://` から、末尾の `/` なし）        | 指示文（手順を取る先）・手順・フック    |
| `FACTORY_CLAIM_KEY`                   | `/claim` の鍵（下の「値の対応」。札に移す間だけ）        | 前の指示文と、札の無いときのフック      |
| `FACTORY_SIGNAL_URL`                  | Worker の URL（フックを有効にするときだけ）              | フック（`.claude/hooks/notify.mjs`）    |
| `FACTORY_SIGNAL_KEY`                  | フックの知らせの鍵（フックを有効にするときだけ）         | フック（`X-Factory-Signal-Key` で送る） |
| `CLAUDE_CODE_ENABLE_TELEMETRY`        | `1`                                                      | Claude Code（OpenTelemetry）            |
| `OTEL_LOGS_EXPORTER`                  | `otlp`                                                   | 同上                                    |
| `OTEL_METRICS_EXPORTER`               | `otlp`                                                   | 同上                                    |
| `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` | `1`（トレースを出す。ベータ）                            | 同上                                    |
| `OTEL_TRACES_EXPORTER`                | `otlp`（トレースを `/v1/traces` へ送る）                 | 同上                                    |
| `OTEL_EXPORTER_OTLP_PROTOCOL`         | `http/json`                                              | 同上                                    |
| `OTEL_EXPORTER_OTLP_ENDPOINT`         | `<Worker の URL>/otlp`（送り手が `/v1/logs` などを足す） | 同上                                    |
| `OTEL_METRICS_INCLUDE_REPOSITORY`     | `true`                                                   | 同上                                    |
| `OTEL_EXPORTER_OTLP_HEADERS`          | `Authorization=Bearer <OTLP の鍵>`                       | 同上                                    |

- 指示文が手順を取る先も、手順が確かめる送り先も `FACTORY_WORKER_URL` です（`/fire` の本文の `claim_url` が、この URL の直下か、その下の `/r/<repository>/` にあるかを確かめる）。
- フックの知らせは、環境に `FACTORY_SIGNAL_URL`・`FACTORY_SIGNAL_KEY` を置くまで送られません（[setup.md](setup.md) の「フックの知らせを有効にする」）。

### 値の対応（同じ値を 2 か所に置くもの）

| 鍵・値                     | Worker の GitHub の環境（Secrets） | Routine の側                                                                                           |
| -------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `/claim` の鍵              | `WORKER_SECRET_ROUTINE_CLAIM_KEY`  | 環境変数 `FACTORY_CLAIM_KEY`                                                                           |
| フックの知らせの鍵         | `WORKER_SECRET_SIGNAL_KEY`         | 環境変数 `FACTORY_SIGNAL_KEY`                                                                          |
| OpenTelemetry の鍵         | `WORKER_SECRET_OTLP_KEY`           | 環境変数 `OTEL_EXPORTER_OTLP_HEADERS`（`Authorization=Bearer <鍵>`）                                   |
| Routine を起動するトークン | `WORKER_SECRET_ROUTINE_FIRE_TOKEN` | Routine の API のトリガー（2-1 で控えたもの）                                                          |
| Routine のトリガーの URL   | `WORKER_VAR_ROUTINE_FIRE_URL`      | Routine の API のトリガー                                                                              |
| Worker の URL              | `WORKER_VAR_WORKER_PUBLIC_URL`     | 環境変数 `FACTORY_WORKER_URL`・`FACTORY_SIGNAL_URL`・`OTEL_EXPORTER_OTLP_ENDPOINT`、ネットワークの許可 |

- 3 つの口（`/claim`・`/done`・`/signal`）は、口ごとのヘッダ（`X-Factory-Claim-Key`・`X-Factory-Done-Token`・`X-Factory-Signal-Key`）で鍵を受けます。プロキシは、Worker のホストへの `Authorization` を OpenTelemetry の鍵で上書きするので、`Authorization` で送ると届きません。

### 分かっている制約: OpenTelemetry の記録と、Issue・回の結び方

- `OTEL_RESOURCE_ATTRIBUTES` は、環境に固定の値しか置けません。起動ごとに変わる Issue の番号と回（`factory.issue`・`factory.round`）は、付けられません。
- そこで、Routine は `/claim` の本文に、自分のセッションの ID（環境変数 `CLAUDE_CODE_SESSION_ID`）を `session_id` として添えます（`docs/routine/entry.md`）。Worker は `routine_claims.session_id` に残します（Issue #13 の PR で作った）。
- OpenTelemetry の記録は、`otel_events.session_id`（Claude Code の `session.id`）と `routine_claims.session_id` を結んで、Issue と回に当てます。トレースのスパン（`otel_spans.session_id`）も同じに結びます（`queries/otel-spans-by-issue.sql`）。

```sql
SELECT c.issue, c.run, e.name, SUM(e.events) AS events, SUM(e.cost_usd) AS cost_usd
FROM otel_costs e -- 30 日たった分は合計から読む
JOIN (
  -- 回を取ったセッションの呼び直しも claimed = 1 で残るので、重ねて足さないよう畳む
  SELECT DISTINCT issue, run, session_id FROM routine_claims WHERE claimed = 1
) c ON c.session_id = e.session_id
GROUP BY c.issue, c.run, e.name
ORDER BY c.issue, c.run, e.name;
```

- まだ確かめていないこと: Routine のセッションに `CLAUDE_CODE_SESSION_ID` があり、その値が OpenTelemetry の `session.id` と同じか。クラウドのセッション（このリポジトリで作業したもの）には、この名前の変数がありました。試しの Issue で、上の問い合わせが行を返すかで確かめます。返さなければ、`/fire` の答えのセッションの ID（`routine_fire_attempts.session_id`）と `otel_events.ccr_session_id` を結ぶ形を試します。

## 3. Cloudflare の側ですること

1. D1 のマイグレーションが当たっていることを確かめます（前提の表。まだなら、Worker をデプロイする前に当てる。今ある行は壊さない）。ただし `0019_runs.sql`（Issue #96）だけは逆で、**Worker を先にデプロイし、その後で当てます**（先に当てると、前の Worker の `/signal` と OTLP の logs が、回の列の名前が替わって落ち、生存の知らせがオーケストレーターに届かない。ファイルの頭と [records.md](../design/records.md) の「回とセッション」を参照）。

   当てる前に、書く行数を見積もり、1 日の残りと比べます（Issue #299。D1 の無料枠は 1 日 100,000 行で、索引の行も数える。今日の書き込みは Cloudflare のダッシュボードの D1 で見る）。超えるなら、ファイルを分けて、日をまたいで当てます。手順と道具（`scripts/estimate-d1-writes.ts`・`queries/table-row-counts.sql`）は [setup.md](setup.md) の「D1 の表を作る」にあります。

   ```bash
   npx wrangler d1 execute routines-metrics --remote --json --command="$(cat queries/table-row-counts.sql)" > counts.json
   node --experimental-strip-types scripts/estimate-d1-writes.ts migrations/00NN_xxx.sql --rows-file counts.json --remaining <1 日の残り>
   ```

   ```bash
   npx wrangler d1 migrations apply routines-metrics --remote
   ```

2. Worker の GitHub の環境の Secrets に、秘密の値を本物にして置きます（名前は `WORKER_SECRET_` の後ろに下の名前を付ける。[deploy.md](deploy.md) の「置き場」）。

   | 名前                 | 中身                                                                                                                                                                                                                                                                                                                                                                                                                                         |
   | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `ROUTINE_FIRE_TOKEN` | 2-1 で控えた Routine のトリガーのトークン（環境の値で指すリポジトリで、既定の口を使うときだけ。下の 4 の `ROUTINE_FIRE_URL` と 2 つとも置く）                                                                                                                                                                                                                                                                                                |
   | `GITHUB_WRITE_TOKEN` | GitHub App で書かないときだけ置く（[setup.md](setup.md)）。Issue のラベルを書け、PR を Ready にし、PR のブランチに土台を取り込める（`update-branch`）トークン（対象のリポジトリだけ。Issues と Pull requests の書き込み。GitHub App のトークンなら Contents の書き込みも要る。門のチェックが付かない PR に空の commit を積むには、どのトークンでも Contents の書き込みが要る。実地で `update-branch` が 403 なら Contents の書き込みを足す） |
   | `ROUTINE_CLAIM_KEY`  | `/claim` の鍵（Routine の環境の `FACTORY_CLAIM_KEY` と同じ）                                                                                                                                                                                                                                                                                                                                                                                 |
   | `OTLP_KEY`           | OpenTelemetry の鍵（Routine の環境の `OTEL_EXPORTER_OTLP_HEADERS` と同じ）。フックの知らせを足していなければ、`live` にするのに要る（理由は [setup.md](setup.md) の「OTLP の受け口を使う」）                                                                                                                                                                                                                                                 |

3. live に替える前に、次を確かめます。

   - **待っている Issue に `next:implement` を付ける（Issue #66）。** 着手の合図は `next:implement` なので、それが無いまま待ち・AI の番に入っている Issue は、デプロイ後の毎時の突き合わせで人の番に戻ります（待ち・まだ取られていない回）。動かし続けたい Issue には、デプロイの前に `next:implement` を付けておきます。AI の番・外の番にいる Issue も、後で人の番（`state:needs-*`）になったときに、人が `state:needs-*` を外して AI に続けさせるには `next:implement` が要るので、同じく付けておきます。
   - **ラベルを作る。** 人だけが付ける `next:research` と、オーケストレーターが付けるラベル（`next:refine`・`next:implement`・`next:human`・`state:needs-answer`・`state:needs-help`・`state:working`）を、新しいリポジトリの一式を作るスクリプト（[add-repository.md](add-repository.md)）で作っておきます（無いと、GitHub が既定の色で作ってしまう）。
   - **ラベルで起動する古い Routine を止める。** `status:ready` のラベルで起動する Routine（前の PoC の形）が残っていると、オーケストレーターの起動と重なって、同じ Issue に 2 つのセッションが着手します。トリガーを無効にします。
   - **`GET /state` で、待ち・AI の番・外の番の Issue を確かめる。** 影の間に AI の番・外の番になっている Issue は、live に替えた後、次の期限切れ（着手までの 15 分・外の番の 30 分）で出し直すときに、本物の Routine を起動します。待ちの Issue は、枠が空いたときに起動します。動かしたくない Issue は、先に `next:implement` を外しておきます。

4. 配る対象の GitHub の環境の Secrets・Variables を置き換えます（`wrangler.jsonc` には書かない。名前は `WORKER_VAR_<名前>`。どちらに置くかは [deploy.md](deploy.md) の「置き場」の規則）。

   | 名前                | 置き換える値                                                                                                                                         |
   | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `ROUTINE_FIRE_URL`  | Routine のトリガーの URL（環境の値で指すリポジトリで、既定の口を使うときだけ）                                                                       |
   | `WORKER_PUBLIC_URL` | この Worker の URL                                                                                                                                   |
   | `GITHUB_REPOSITORY` | 台帳で指すなら置かない（ほかに置かない値も [setup.md](setup.md) の「見るリポジトリの指し方」）。環境の値で指すなら、対象のリポジトリ（`owner/name`） |
   | `DIRECTOR_MODE`     | `live`                                                                                                                                               |

   台帳のリポジトリは、行の `mode` で動きます。`DIRECTOR_MODE` に加えて、行の `mode` も `live` に書き換えます（[app-webhook.md](app-webhook.md) の「寄せた後のリポジトリの足し方」の 4）。

   既定の口（`ROUTINE_FIRE_URL`・`ROUTINE_FIRE_TOKEN`）を置かないときは、人ごとの口（[routines.md](../design/routines.md) の「口を登録する手順」）を置きます。どちらも無い人の Issue は、起動せずに人の番（`state:needs-help`）になります。

5. デプロイします。当てていないマイグレーションの中身を見てから、GitHub Actions の Deploy を起動します（途中では待たずに当たる。[deploy.md](deploy.md) の「データベースの変更を見る」。`/health` の `mode` が `live` になったことを、`deploy` のまとめで確かめる）。

## 4. 確かめ方

試しの Issue を 1 つ作り、`next:implement` を付けて、次の順に見ます。

| 順  | 起きること                 | 見るところ                                                                                                                                                                          |
| --- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 関門を通り、AI の番になる  | `GET /state`（`turn` が `ai`・`run` が 1）。D1 の `turn_transitions`（`ready`・`gate`）・`director_actions`（`fire` が `shadow = 0`）                                               |
| 2   | Routine が起動する         | D1 の `routine_fire_attempts`（`result` が `fired`）・`runs`（`fired_at` が入る）                                                                                                   |
| 3   | Routine が回を取る         | D1 の `routine_claims`（`claimed = 1`・`session_id` が入る）。GitHub の番のラベルが `state:working` だけになる（`next:implement` は残る）                                           |
| 4   | 作業中の記録が届く         | D1 の `otel_events`（上の問い合わせで Issue と回に結べる）・`otel_spans`（トレースを出す設定のとき。`queries/otel-spans-by-issue.sql`）。フックを有効にしていれば `session_signals` |
| 5   | Routine が終わりを知らせる | D1 の `routine_dones`（`result` が `accepted`）。`GET /state` の `turn` が `outside`（PR を作った）か `human`                                                                       |

- 起動から着手まで 15 分を過ぎても `routine_claims` に行が無ければ、オーケストレーターは回 2 で出し直します（`runs` の回 1 の `end_kind` が `expired`）。2 回続くと人待ち（期限切れ）になり、`state:needs-help` を書きます。
- 宛先が合わなければ、起動したセッションの知らせで、15 分を待たずに人待ち（`fire-mismatch`）になります。口の Routine に付けたリポジトリと、環境の `FACTORY_WORKER_URL` を直してから `state:needs-help` を外します。
- `routine_fire_attempts` の `http_status` が 401 なら、口のトークンの誤りです。
- `result` が `fired` なのに `routine_claims` に行が無ければ、口の URL が別の Routine を指しているか、Routine の環境の `FACTORY_WORKER_URL` が起動の文の `claim_url` と合っていません（合わないと、Routine は `/claim` を呼ばずに終わる）。`curl <Worker の URL>/entry/1` が手順を返すかも見ます（返らないと、手順を取れずに終わる）。どれも合っていれば、D1 の `rejected_requests` に `port` が `claim` の行が無いか（鍵の誤り）と、ネットワークの許可を見ます。
- 集計は `queries/` の SQL で見ます（[records.md](../design/records.md) の「集計の問い合わせ」）。

### 4-1. 古い回のセッションが降りるか（Issue #65）

`.claude/settings.json` の PreToolUse に、`owner-guard.mjs` が登録されています。`/claim` の答え（`/tmp/claim.json`）の合言葉で聞きます。無ければ、移す間は `FACTORY_CLAIM_KEY` で聞きます（足す値は無い）。`/owner` の入った版の Worker をデプロイする前は、`/owner` が 404 を返し、フックは通します。マイグレーション `0013_rejections_owner.sql` は、その版のデプロイの前に当てます（後だと、`/owner` で断った記録が書けない。応答は変わらない）。

1. 鍵で `/owner` を呼び、答えの形を見ます（鍵は対話で入れ、コマンドの履歴に残さない）。

   ```bash
   read -rs KEY
   curl -sS -X POST "$FACTORY_WORKER_URL/owner" -H "x-factory-claim-key: $KEY" \
     -H 'content-type: application/json' -d '{"session_id":"never-claimed"}'
   # → {"owner":"unknown"}
   ```

2. 試しの Issue で、Routine が回を取った後に、その回を古くします（`GET /state` で回を見て、着手までの期限を過ぎさせる。または、試しの Issue のラベルを人の番に戻す）。
3. 前のセッションが、次に `git push` か `gh pr create` を呼んだときに、道具の結果が「この回は古い」になり、セッションが何も送らずに終えることを、そのセッションの記録で見ます。D1 の `routine_dones` に、前の回の行が増えないことも見ます。
4. 今の回のセッション（出し直した後のもの）は、push と PR を作れることを見ます。

まだ確かめていないこと（試しで見る）:

- 本物の Routine のセッションで、PreToolUse のフックが呼ばれるか。
- フックの入力の `session_id` か、環境変数 `CLAUDE_CODE_SESSION_ID` が、`/claim` で名乗った値と合うか（どちらも合わなければ、答えは `unknown` で、フックは通す。D1 の `routine_claims.session_id` と、セッションの記録の ID を見比べる）。

## 5. 気を付けること

- **生存の知らせは、セッションの ID で回に結びます。** Routine では、起動ごとの Issue と回を、OpenTelemetry の属性（`factory.issue`・`factory.round`）にもフックの環境変数（`FACTORY_ISSUE`・`FACTORY_ROUND`）にも置けません。そこで受け口は、道具の結果と API の呼び出しの記録（`claude_code.tool_result`・`claude_code.api_request`。#48）とフックの `alive` について、セッションの ID から「今その回を取っているセッションか」をオーケストレーターに聞き、その回の生存にします（`/claim` で `session_id` を名乗ったセッションだけ）。
- **`/claim` で `session_id` を名乗れないと、生存が届きません。** その場合、作業中でも、回を取ってから 20 分（`AI_DEADLINE_MS`）で期限切れになり、回を上げて出し直します（前の回のセッションは動き続けるので、2 つが並ぶことがある。前の回の `/done` は 409 で断る）。着手した後に黙った期限切れが 2 回続くと、人の番になります。試しの Issue で、`routine_claims.session_id` に値が入り、作業中に `GET /state` の期限が延びることを確かめます。
- **起動を待つのは 1 時間までです。** `/fire` が 429・5xx を返し続けると、最初の試みから 1 時間で起動をあきらめ、人の番にします（`state:needs-help`）。

## 6. 止め方

1. 配る対象の GitHub の環境の Variables の `WORKER_VAR_DIRECTOR_MODE` を `shadow` に戻し、Deploy を起動して配り直します（[deploy.md](deploy.md)）。
2. 戻した後に起きること:
   - オーケストレーターは、新しく決めた「すること」をキューに送りません（`director_actions` に `shadow = 1` で残すだけ）。
   - キューに残っていた起動の依頼は、`/fire` を呼ばずに捨てます（`routine_fire_attempts` に `dropped-shadow` で残る）。ラベルの写しも、GitHub に書かずに捨てます。
   - もう起動したセッションは止まりません。そのセッションの `/claim`・`/done` は、今までどおり受けます（`/done` の `pull_request` で、オーケストレーターの App が PR も作ります）。止めるときは、Routine の画面でセッションを止めます。
3. 急ぐときは、Routine のトリガーを無効にします。人ごとの口に控えがあると（Issue #128）、1 つのトリガーが 4xx を返しても、オーケストレーターは次の口で起動します。止めるときは、その人の口のトリガーをすべて無効にし、登録の無い人の Issue も止めるなら既定の口のトリガー（`ROUTINE_FIRE_URL` と `ROUTINE_FIRE_PORTS_DEFAULT` の控え）もすべて無効にします。どの口も 4xx を返せば、オーケストレーターはすぐに起動をあきらめて人の番にします（5xx なら、口ごとに 5 回やり直した後か、起動を待つ上限の 1 時間の後）。秘密の値 `ROUTINE_FIRE_PORTS_<ログイン名>` を消しても止まりません（その人は登録の無い人になり、既定の口で起動する）。口の移り方は `docs/design/routines.md` の「次の口に移るとき」。
4. 台帳のリポジトリ（[repositories.md](../design/repositories.md)）を 1 つだけ止める・影に戻すときは、管理画面（[console.md](console.md)）の「動かし方と枠」で「stop」（`paused`）・「shadow」にします。配り直しは要らず、30 秒ほどで効きます。台帳のリポジトリは、行の `mode` が Worker の `DIRECTOR_MODE` より先に立つので、次の止め札では止まりません（`GET /health` は `paused` と答えるのに、行が `live` のリポジトリは起動と書き込みを続ける）。全部を止めるときは、止め札に加えて、台帳のリポジトリを 1 つずつ `paused` にします。
5. 配り直さずに、動いているセッションごと急いで止めるときは、止め札（`DIRECTOR_MODE` を `paused`）を使います。
   1. Cloudflare の画面で、配った Worker ごとに `DIRECTOR_MODE` を `paused` に書き換えて保存します。保存で同じコードの新しい版が出て、数秒で効きます。
   2. 同じ Worker の GitHub の環境の Variables の `WORKER_VAR_DIRECTOR_MODE` も `paused` にします。配りは GitHub の環境の値で上書きするので、忘れると次の版で動き出します。
   3. Mergify の画面で、マージの列を凍結します（オーケストレーターはマージを止めません）。
   4. `GET /health` の `mode` が `paused` になったことを確かめます。台帳のリポジトリは、管理画面の「リポジトリの一覧」で、どれも「stop」（`paused`）になったことを確かめます（4 のとおり、止め札だけでは止まらない）。
   5. 効くこと: 2 の影の止め方に加えて、`/owner` はどのセッションにも `stale` と答え（owner-guard のフックが、動いているセッションの push と PR の操作を断る）、`/claim` は取らせず、`/done` の `pull_request` では PR を作らずに 503（`not-live`）で断ります。フックは本体の Worker に届かない・答えが遅いと通すので、動いているセッションを確実に止めるには、Routine の画面でセッションを止めます。
   6. 戻すときは、画面ではなく、GitHub の環境の `WORKER_VAR_DIRECTOR_MODE` を `live`（か `shadow`）にして Deploy で配ります。画面でシークレットを保存したら `DIRECTOR_MODE` が `live` から `shadow` に戻ったことがある（[cloudflare-factory-poc.md](../results/cloudflare-factory-poc.md)。原因は未確認）ので、画面は止める向きだけに使います。

## 7. 流れのラベルの名前を替える版を配る

流れのラベルを `next:*`・`state:*` に替えた版は、前の名前のラベルを読みません。配った後に前の名前のまま残っていると、書き終えた `needs:*` が今の姿から消えたように見え、「人がラベルを外した」と読んで人待ちを解き、直しや実装を起動しえます。配る前に付け替えても、前の版のオーケストレーターが同じように解きます。そのため、影の間に配って付け替えます。

1. [6. 止め方](#6-止め方) の 1 と同じに、`WORKER_VAR_DIRECTOR_MODE` を `shadow` にして配り直します。
2. 新しい版を、影のまま配ります（版の PR をマージして Deploy が流れる）。
3. 新しいラベルを作ります（[add-repository.md](add-repository.md) の一式を作るスクリプト。今あるラベルは消さない）。
4. 開いている Issue のラベルを付け替えます。新しいラベルを付けてから、前のラベルを外します。

   | 前のラベル                                           | 新しいラベル                                                              |
   | ---------------------------------------------------- | ------------------------------------------------------------------------- |
   | `refine`                                             | `next:refine`                                                             |
   | `status:ready` と `implement:auto`                   | `next:implement`                                                          |
   | `implement:interactive`（`status:ready` があっても） | `next:human`                                                              |
   | `status:ready` だけ                                  | 付けない（進め方を人が決めて、`next:implement` か `next:human` を付ける） |
   | `status:in-progress`                                 | `state:working`                                                           |
   | `needs:answer`・`needs:help`                         | `state:needs-answer`・`state:needs-help`                                  |

5. `GET /state` で、人待ちの Issue と待ちの Issue を確かめます。影の間に前の名前の人待ちは解けたと記録されるので、付け替えた `state:needs-*` は「人が止めた」人待ちとして読み直されます（理由が替わることがあるが、起動はしない）。理由が要る Issue は、Slack の知らせと Issue のコメントで確かめます。
6. 付け替えを終えたら、前の名前のラベルを消し、`WORKER_VAR_DIRECTOR_MODE` を `live` に戻して配り直します。
