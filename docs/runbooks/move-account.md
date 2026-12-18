# 別の Cloudflare アカウントへ引っ越す

動いている Worker を、別の Cloudflare アカウントへ移す手順です。新しいアカウントに影で並べ、確かめてから書き込みを入れ替えます。デプロイ・画面の操作・秘密の値を入れるのは人の作業で、エージェントは行いません。この文書の名前は作り物です。

## 移らないもの

| もの                                  | 新しいアカウントでは                                                                                                                                                                                                             |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 指揮（Durable Object）の台帳          | 空から始まる。アカウントの外へ出す手段が無い。開いている Issue の番は、次の出来事か毎時の突き合わせで、GitHub の今の姿から決め直す                                                                                               |
| 回の番号                              | Issue ごとに 1 から数え直す（指揮は自分の台帳だけを見て決める。`src/director/director.ts` の `runFloor`）                                                                                                                        |
| 動いている回                          | 引き継げない。Routine は起動のときに受けた前の Worker の URL へ `/claim`・`/done` を送る。動いている回が終わってから入れ替える                                                                                                   |
| D1 の記録                             | **新しい D1 に取り込まない。** 回の番号を数え直すので、開いている Issue の前の回と `(repository, issue, run)` が重なり、1 つの行に混ざる（前の回の値が残り、新しい回が記録されない）。前の D1 は書き出して、読むだけの控えにする |
| キューに残った依頼・Cloudflare のログ | 移らない。入れ替えの前に、前の Worker を影にして流し切る                                                                                                                                                                         |

前の記録を新しい D1 でも引きたいときは、回の番号を D1 から引き継ぐ直しが先に要ります（Issue を立てる）。

## 手順

1. **新しいアカウントに作る。** Cloudflare の画面で Workers & Pages を開き、workers.dev のサブドメインを決めます（無いと、Worker の URL が決まらない）。D1 を 1 つ作り（名前は [deploy.md](deploy.md) の「名前の決め方」）、配りの API トークンを作ります（権限は [deploy.md](deploy.md) の「配りの値」）。キュー 3 つは、新しいアカウントに `wrangler login` してから、[add-repository.md](add-repository.md) のスクリプトに `--account-id <新しい ID>` と新しい Worker の URL を渡して作ります（Webhook は 4 で作る）。
2. **Worker の環境を作る。** [deploy.md](deploy.md) の「初めて入れる」の 3 に従い、終わりに `-next` を付けた名前の環境（例: `factory-example-app-next`。[deploy.md](deploy.md) の「名前の決め方」）を作ります。
   - 配りの値のうち `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID` は新しいアカウントのものにします。D1 の ID と Worker の URL は、置かなければ配りが新しいアカウントから引きます（[deploy.md](deploy.md) の「配りの値」「名前の決め方」）。前の環境に `D1_DATABASE_ID`・`WORKER_VAR_WORKER_PUBLIC_URL` を置いていても、新しい環境には写しません（写すなら新しいアカウントの値にする）。
   - `WORKER_VAR_DIRECTOR_MODE` は `shadow` にします。
   - ほかの値は、前の環境と同じものを置きます。GitHub の Secrets は読み出せないので、控えが無い鍵は新しく作り、同じ値を置く所（[live.md](live.md) の「値の対応」）も 5 で替えます。
3. **影で配る。** 環境の名前を `DEPLOY_ENVIRONMENTS` に足し、`only` にその名前を入れて Deploy を起動します。`approve` で、空の D1 にすべてのマイグレーションを当てることを承認します。配った後、`GET /state` の `missingEnv` を確かめます。
4. **Webhook を足す。** 見ているリポジトリに、新しい Worker 宛ての Webhook を足します（[add-repository.md](add-repository.md) のスクリプト。前の Webhook は残す）。影の Worker が出来事を受け、開いている Issue を決め直すのを、[shadow.md](shadow.md) の「配って確かめる」で確かめます。
5. **入れ替える。**
   1. 前の環境の `WORKER_VAR_DIRECTOR_MODE` を `shadow` にして、`only` に前の環境を入れて配ります（新しい回を起動しなくなる）。
   2. 前の Worker の `GET /state` で、動いている回が無くなるのを待ちます。
   3. Routine の環境の `FACTORY_WORKER_URL`・`FACTORY_SIGNAL_URL`・`OTEL_EXPORTER_OTLP_ENDPOINT` とネットワークの許可を、新しい Worker に向けます。Slack を使っていれば、App の Request URL も替えます（[slack.md](slack.md)）。
   4. 新しい環境の `WORKER_VAR_DIRECTOR_MODE` を `live` にして、`only` に新しい環境を入れて配ります（[live.md](live.md)）。
6. **片付ける。** 新しい Worker で 1 つの Issue が終わりまで流れるのを確かめてから行います。
   1. 前の D1 を書き出して控えます（`npx wrangler d1 export <名前> --remote --output <ファイル>`。リポジトリの外に置く。`sqlite3` に読み込めば、`queries/` をそのまま流せる）。
   2. 前の環境の名前を `DEPLOY_ENVIRONMENTS` から外し、前の Worker 宛ての Webhook を消します。
   3. Cloudflare で前の Worker を消します（並びから外すだけでは残り、毎時の Cron も動き続ける）。続けてキュー・D1・API トークンを消し、GitHub の前の環境も消します。

## 戻す

片付ける前なら、新しい環境を `shadow`、前の環境を `live` にして配り直し、5 の 3 の向け先を戻します。新しい Worker が起動した回は、前の Worker は知りません。動いている回が終わってから戻します。
