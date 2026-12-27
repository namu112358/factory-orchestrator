# 別のリポジトリに影で入れる手順

今の仕組みで動いている別のリポジトリに、このオーケストレーターを**影**で並べて入れる手順です（Issue #286）。影のオーケストレーターは、出来事を受けて読む・決める・記録するだけで、GitHub への書き込み（ラベル・Ready・ステータス・コメント）と Routine の起動（`/fire`）と Slack の送信をしません。人が、影の記録と GitHub に残る今の仕組みの結果を問い合わせで突き合わせ、書き込みありに替えるかを決めます。

デプロイ・画面の操作・秘密の値を入れるのは人の作業です。エージェントは行いません。この文書の名前（リポジトリ・Worker・キュー・URL）は作り物で、本物の値・ホスト名・ID は書きません。

## 先に結論

- 影の設定は `DIRECTOR_MODE` の 1 つだけです。`live` 以外の値・値が無いときは影です（`src/director/contract.ts` の `isShadow`。`wrangler.jsonc` の既定は `shadow`）。新しい設定はありません。
- 配り方は [repositories.md](../design/repositories.md) のとおりです。Worker・Queues は GitHub のアカウントごと、オーケストレーター（Durable Object）はリポジトリごと、D1 は共有します。
- 影の間にしようとした書き込みは、`queries/shadow-writes.sql` で Issue・時刻・種類・中身として引けます。影の記録のために表・列は足していません（D1 の書き込みは、見直し 1 回あたり今と同じ）。
- 書き込みありに替える条件は数で決めていません。人が突き合わせて決め、替える手順は [live.md](live.md) に従います。

## 1. 前提

| 確かめること                                                 | どう確かめるか                                                                                                                                                                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1 のマイグレーションが、今の `migrations/` まで当たっている | `npx wrangler d1 migrations list routines-metrics --remote`                                                                                                                                                                 |
| 今ある行のリポジトリの列が埋まっている                       | `queries/repository-values.sql` で、どの表も値が 1 つだけ（`''` が無い）。手順は [repositories.md](../design/repositories.md) の「当てる順」                                                                                |
| `0031_repository_split.sql` を当てた                         | 共有の前に、Deploy で `migrations/0031_repository_split.sql` を当てる（持ち主が起動して承認する）。当てないと、移る間の一意の索引が、2 つめのリポジトリの同じ番号の行を断る（[repositories.md](../design/repositories.md)） |

- **D1 の 1 日の書き込みの上限は、D1 を共有するすべてのリポジトリの合計で効きます。** 影でも、出来事・見直しの記録（`plan_shadow`）・しようとしたこと（`director_actions`）は今と同じに書きます。入れる先の Issue と出来事の多さを見て、上限に近いなら入れる時期を選びます。上限に当たっても、記録はオーケストレーターの SQLite に残り、D1 が戻った後に書き直します（1 時間に書く行の上限あり。Issue #249・#284）。
- 入れる先のリポジトリで今動いている仕組み（ラベルで起動する Routine など）は、そのまま動かしておきます。影のオーケストレーターは書き込まないので、重なりません。

## 2. Worker を分けて作る

[deploy.md](deploy.md) の「初めて入れる」の 3 に従い、このリポジトリの Worker の GitHub の環境を作り、キューを作ります（[repositories.md](../design/repositories.md) の「Worker をもう 1 つ配る手順」）。環境に、次の値を置きます。

| 名前                                 | 値                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WORKER_NAME`                        | このリポジトリの Worker の名前（環境の名前と同じなら置かない）                                                                                   |
| `QUEUE_PREFIX`                       | このリポジトリのキューの頭（Worker の名前と同じなら置かない）                                                                                    |
| `D1_DATABASE_NAME`・`D1_DATABASE_ID` | 共有の D1（1 つめの Worker と同じ。1 つめで置いていなければ置かない）                                                                            |
| `WORKER_VAR_DIRECTOR_MODE`           | 置かない（無ければ影）。**ここを `live` にしない**                                                                                               |
| `WORKER_VAR_GITHUB_REPOSITORY`       | 入れる先のリポジトリ（`owner/name`）。D1 の `repository` の列に入る。台帳で指すなら置かない（[setup.md](setup.md) の「見るリポジトリの指し方」） |
| `WORKER_VAR_WORKER_PUBLIC_URL`       | この Worker の URL（workers.dev で受けるなら置かない）                                                                                           |
| `WORKER_VAR_ROUTINE_FIRE_URL`        | 置かない（影の間は呼ばない）。既定の口を使うなら、live に替えるときに置く                                                                        |

名前の設定（ブランチの形・PR を作るアカウント・元のブランチ・CI のチェックの名前・レビューの合否のチェック。`ISSUE_BRANCH`・`ROUTINE_PR_AUTHOR`・`BASE_BRANCH`・`CI_CHECK_NAMES`・`REVIEW_CHECK`・`MERGE_QUEUE_CHECK`・`MERGE_QUEUE_FAILED_TITLES`）は、入れる先のリポジトリに合わせて置きます（[naming.md](../design/naming.md)）。合わないと、影の決めたことが今の仕組みとずれて見えます。台帳で指すなら、環境ではなく台帳の行の `settings` に書き、`ROUTINE_PR_AUTHOR` は置きません。

## 3. 秘密の値（名前だけ）

秘密の値は Worker ごとに、その Worker の環境の Secrets に `WORKER_SECRET_<名前>` で置きます（配りが入れる）。鍵は、ほかのリポジトリと別の値にします。

| 名前                                                  | 影の間                                                                                                                                                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GITHUB_WEBHOOK_SECRET`                               | 要る。Webhook の署名を確かめる（4 の Secret と同じ値）                                                                                                                                                                                     |
| `GITHUB_READ_TOKEN`                                   | 要る。見直しが Issue の今の姿を読み、毎時の突き合わせが開いている Issue を読む（入れる先のリポジトリの read だけ）。非公開のリポジトリでは、代わりに GitHub App（`GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`）を置く（[setup.md](setup.md)） |
| `STATE_READ_KEY`                                      | 要る。`GET /state` を読む鍵                                                                                                                                                                                                                |
| `SIGNAL_KEY`                                          | `secrets.required` なので置く（影の間は Routine を起動しないので、知らせは来ない）                                                                                                                                                         |
| `ROUTINE_CLAIM_KEY`                                   | 同上                                                                                                                                                                                                                                       |
| `GITHUB_WRITE_TOKEN`                                  | GitHub App の 2 つを置かないときだけ置く（どちらも無いと配りが止まる）。影の間は GitHub に書かないので、書き込みの権限の無いトークンでよい。live に替えるときに本物にする                                                                  |
| `ROUTINE_FIRE_TOKEN`                                  | 置かない（`WORKER_VAR_ROUTINE_FIRE_URL` と 2 つで 1 組。片方だけ置くと配りが止まる）                                                                                                                                                       |
| `OTLP_KEY`・`ROUTINE_FIRE_PORTS_*`・`SLACK_BOT_TOKEN` | 任意。影の間は使わない（Slack は送らず、`slack_notices` に `not-live` で残す）                                                                                                                                                             |

- Slack の `SLACK_USERS`・`SLACK_DIGEST_CHANNEL` は変数です（Secrets に `WORKER_VAR_<名前>` で置く。[slack.md](slack.md)）。影の間は使いません。
- 影の間に書き込みのトークンを置かないのは、設定の取り違え（`DIRECTOR_MODE` を `live` にしてしまう）で書き込まないための二重の守りです。

## 4. Webhook を足す

入れる先のリポジトリの Settings → Webhooks で、1 つ足します。今の仕組みの Webhook は消しません（並べて動かす）。

| 項目         | 値                                                                                                                                                             |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payload URL  | `https://<この Worker の URL>/github`（受け口の `POST /github`）                                                                                               |
| Content type | `application/json`                                                                                                                                             |
| Secret       | この Worker の `GITHUB_WEBHOOK_SECRET` と同じ値                                                                                                                |
| 出来事       | Issues・Pull requests・Pull request reviews・Issue comments・Check runs・Check suites・Sub issues（[setup.md](setup.md) の「GitHub の Webhook を置く」と同じ） |

Webhook を取りこぼしても、毎時の突き合わせ（Cron）が開いている Issue を読み、見直しに積みます。

## 5. 配って確かめる

この配りは人が起動します。環境の名前をリポジトリの変数 `DEPLOY_ENVIRONMENTS` に足し、GitHub Actions の Deploy を、`only` にこの環境の名前を入れて起動します（マイグレーションがあれば approve で承認する。[deploy.md](deploy.md)）。配った後、次の順に確かめます。

| 順  | 確かめること                          | 見るところ                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 影で動いている                        | `GET /health`（鍵なし）の `mode` が `shadow`                                                                                                                                                                                                                                                 |
| 2   | Webhook が届いている                  | GitHub の Webhook の Recent Deliveries が 200。D1 の `github_events` に、`repository` がこのリポジトリの行が増える                                                                                                                                                                           |
| 3   | 見直している                          | D1 の `plan_shadow`（`engine = 'plan'`）に、このリポジトリの行が増える。`GET /state` に Issue の状態が出る                                                                                                                                                                                   |
| 4   | しようとした書き込みが記録に残る      | `queries/shadow-writes.sql` の `scope` をこのリポジトリにして流し、起動（`fire`）・ラベル（`label`）・Ready（`ready`）・ステータス（`status`）の行が増える                                                                                                                                   |
| 5   | GitHub に書いていない・起動していない | 入れる先のリポジトリの Issue の履歴（ラベル・ステータスの変化）に、このオーケストレーターのトークンのアカウントの操作が無い。D1 の `github_writes`・`status_writes` に、このリポジトリの行が無い。`routine_fire_attempts` に `fired` の行が無い（キューに残っていた依頼は `dropped-shadow`） |

```bash
npx wrangler d1 execute routines-metrics --remote --command="$(cat queries/shadow-writes.sql)"
```

- 1 つのリポジトリだけを見るときは、`queries/shadow-writes.sql` の頭の `scope` の `'*'` を `'owner/name'` に替えます。時間帯で絞るときは `span` の `since`・`until`（UNIX 時刻のミリ秒）を替えます。
- ステータスの行は、見直しの記録（`plan_shadow`）から引きます。`plan_shadow` には影かどうかの列が無いので、影で動かしている時間帯に絞って読みます（問い合わせの頭の「前提」）。

## 6. 突き合わせ方

人が、`queries/shadow-writes.sql` の結果と、GitHub に残る今の仕組みの結果を、Issue ごとに並べて見ます。

- **ラベル**: 影の `label` の行（`label_add`・`label_remove`）と、Issue の履歴のラベルの変化（今の仕組みが付けた・外したもの）。
- **ステータス**: 影の `status` の行（`status_name`）と、Issue のステータスの変化。
- **起動**: 影の `fire` の行（`job`・`run`）と、今の仕組みが Routine を起動した時刻・回数。
- 時刻は、影は決めた時刻（`at`）、GitHub は操作の時刻です。見直しをまとめる間（数秒）と、今の仕組みの遅れの分だけずれます。
- 食い違いがあれば、どちらの決め方が合っているかを人が決め、オーケストレーターの決め方を直すなら Issue を作ります。

## 7. 書き込みありに替える

- **条件**: 人が、上の突き合わせの結果を見て決めます。日数や食い違いの件数の決まりは置いていません。
- **手順**: [live.md](live.md) に従います（Routine・Routine の環境・本物の秘密の値（`GITHUB_WRITE_TOKEN`。GitHub App で書くなら、App の書き込みの権限）・起動の口・ラベルを作る・`DIRECTOR_MODE` を `live`）。今の仕組み（ラベルで起動する Routine など）は、替える前に止めます（同じ Issue に 2 つのセッションが着手しないため）。
- **戻す**: `DIRECTOR_MODE` を `shadow` に戻して配ります（[live.md](live.md) の「止め方」）。

## 影で止まっていることの確かめ（テスト）

- `test/worker/shadow.test.ts`: 影の設定で、出来事を受けてから見直し・送る口・キューの受け手・人待ちの知らせと再通知・毎時の突き合わせとまとめまで通し、偽の GitHub の書き込み・偽の `/fire`・Slack の呼び出しが 0 回であること。しようとした起動・ラベル・Ready・ステータスが `queries/shadow-writes.sql` で引けること。
- `test/worker/shadow-writes-queries.test.ts`: `queries/shadow-writes.sql` が、live の行・ステータスでない見直し・読めなかった見直し・plan でない記録を引かないこと、`scope`・`span` で絞れること。
