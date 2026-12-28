# 別の Cloudflare アカウントへ引っ越す

動いている Worker を、別の Cloudflare アカウントへ移す手順です。新しいアカウントに影で並べ、確かめてから書き込みを入れ替えます。デプロイ・画面の操作・秘密の値を入れるのは人の作業で、エージェントは行いません。この文書の名前は作り物です。

## 移らないもの

| もの                                       | 新しいアカウントでは                                                                                                                                                                                                  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| オーケストレーター（Durable Object）の台帳 | 空から始まる。アカウントの外へ出す手段が無い。開いている Issue の番は、次の出来事か毎時の突き合わせで、GitHub の今の姿から決め直す                                                                                    |
| 回の番号                                   | 新しい D1 が空なら、Issue ごとに 1 から数え直す。空から始まるオーケストレーターは、D1 の `runs` にある回の上から数える（`src/director/run-floors.ts`）                                                                |
| 動いている回                               | 引き継げない。Routine は起動のときに受けた前の Worker の URL へ `/claim`・`/done` を送る。動いている回が終わってから入れ替える                                                                                        |
| D1 の記録                                  | この手順では新しい D1 に取り込まない（前の D1 は書き出して、読むだけの控えにする）。取り込むなら、新しい Worker が最初の出来事を受ける前にする（オーケストレーターが回の番号を読むのは、空から始まるときの 1 回だけ） |
| キューに残った依頼・Cloudflare のログ      | 移らない。入れ替えの前に、前の Worker を影にして流し切る                                                                                                                                                              |

## 手順

1. **新しいアカウントに作る。** Cloudflare の画面で Workers & Pages を開き、workers.dev のサブドメインを決めます（無いと、Worker の URL が決まらない）。D1 を 1 つ作り（名前は [deploy.md](deploy.md) の「名前の決め方」）、配りの API トークンを作ります（権限は [deploy.md](deploy.md) の「配りの値」）。キュー 4 つも、3 で配る前にここで作ります（無いと配りが止まる）。新しいアカウントに `wrangler login` してから、[add-repository.md](add-repository.md) のスクリプトに `--account-id <新しい ID>` と新しい Worker の URL を渡して作ります（Webhook は 4 で作る）。
2. **Worker の環境を作る。** [deploy.md](deploy.md) の「初めて入れる」の 3 に従い、終わりに `-next` を付けた名前の環境（例: `factory-example-owner-next`。[deploy.md](deploy.md) の「名前の決め方」）を作ります。
   - 配りの値のうち `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID` は新しいアカウントのものにします。D1 の ID と Worker の URL は、置かなければ配りが新しいアカウントから引きます（[deploy.md](deploy.md) の「配りの値」「名前の決め方」）。前の環境に `D1_DATABASE_ID`・`WORKER_VAR_WORKER_PUBLIC_URL` を置いていても、新しい環境には写しません（写すなら新しいアカウントの値にする）。
   - `WORKER_VAR_DIRECTOR_MODE` は `shadow` にします。
   - ほかの値は、前の環境と同じものを置きます。GitHub の Secrets は読み出せないので、控えが無い鍵は新しく作り（`SESSION_PULL_KEY` はすべての Worker で同じ値なので、新しく作ったら、[setup.md](setup.md) の「鍵を替えるとき」のとおりに全部を替えます）、同じ値を置く所（[live.md](live.md) の「値の対応」）も 5 で替えます。
3. **影で配る。** 環境の名前を `DEPLOY_ENVIRONMENTS` に足し、`only` にその名前を入れて Deploy を起動します。`approve` で、空の D1 にすべてのマイグレーションを当てることを承認します。配った後、`GET /state` の `missingEnv` を確かめます。
4. **Webhook を足す。** 見ているリポジトリに、新しい Worker 宛ての Webhook を足します（[add-repository.md](add-repository.md) のスクリプト。前の Webhook は残す）。影の Worker が出来事を受け、開いている Issue を決め直すのを、[shadow.md](shadow.md) の「配って確かめる」で確かめます。
5. **入れ替える。**
   1. 前の環境の `WORKER_VAR_DIRECTOR_MODE` を `shadow` にして、`only` に前の環境を入れて配ります（新しい回を起動しなくなる）。台帳のリポジトリは行の `mode` で動くので、前の D1 の行も `shadow` にします。
   2. 前の Worker の `GET /state` で、動いている回が無くなるのを待ちます。
   3. Routine の環境の `FACTORY_WORKER_URL`・`FACTORY_SIGNAL_URL`・`OTEL_EXPORTER_OTLP_ENDPOINT` と、ネットワークの許可のホストを、新しい Worker に向けます。手順の 2 で新しく作った鍵があれば、[live.md](live.md) の「値の対応」にある Routine の側の値も替えます。Slack を使っていれば、App の Request URL も替えます（[slack.md](slack.md)）。
      - **人と進めるセッションの環境も替えます。** [setup.md](setup.md) の「人と進めるセッションを、自動の回とそろえる」をしていなければ飛ばせます。クラウドの環境（同じ節の 2）と手元の Claude Code（同じ節の 4）に置いた、Worker の URL の入った値を、新しい Worker に向けます。クラウドの環境では、ネットワークの許可のホスト（まだ `X-Factory-Pull-Key` をネットワークの秘密の値で置いていれば、そのホストも）を替えます。
      - 人と進めるセッションの環境にフックの知らせの値を置いていれば（[setup.md](setup.md) の「フックの知らせを有効にする」。上の節をしていなくても）、その送り先も替えます。
      - 手順の 2 で新しく作った鍵があれば、これらの環境に置いた同じ鍵の値も替えます（置き場所は、上の [setup.md](setup.md) の 2 つの節。`SESSION_PULL_KEY` は [live.md](live.md) の「値の対応」に無い）。
   4. 前の Worker を止めます。前の Worker は、Webhook を外しても、`WORKER_VAR_DIRECTOR_MODE` を `shadow` や `paused` にしても、毎時の Cron の突き合わせを続けます（台帳のリポジトリだけは、行の `mode` を `paused` にすると回らない）。どちらかを選びます。
      - **`paused` にする**: 前の環境の `WORKER_VAR_DIRECTOR_MODE` を `paused` にして配り、台帳の行の `mode` も `paused` にします。前の Worker に向いたままの Routine が残っていても、回を取れません。下の「戻す」を使えます。
      - **消す**: 毎時の Cron も止まります。先に前の環境の名前を `DEPLOY_ENVIRONMENTS` から外します（残すと、次の版の配りで作り直される）。消すと、下の「戻す」は使えません。
   5. 新しい環境の `WORKER_VAR_DIRECTOR_MODE` を `live` にして、`only` に新しい環境を入れて配ります（台帳のリポジトリは、新しい D1 の行の `mode` も `live` にする。[live.md](live.md)）。
6. **片付ける。** 新しい Worker で 1 つの Issue が終わりまで流れるのを確かめてから行います。
   1. 前の D1 を書き出して控えます（`npx wrangler d1 export <名前> --remote --output <ファイル>`。リポジトリの外に置く。`sqlite3` に読み込めば、`queries/` をそのまま流せる）。
   2. 前の環境の名前を `DEPLOY_ENVIRONMENTS` から外し、前の Worker 宛ての Webhook を消します。
   3. 5 の 4 で消していなければ、Cloudflare で前の Worker を消します（並びから外すだけでは残り、毎時の Cron も動き続ける）。続けてキュー・D1・API トークンを消し、GitHub の前の環境も消します。

## 戻す

片付ける前で、前の Worker を消していなければ、新しい環境を `shadow`、前の環境を `live` にして配り直し（台帳のリポジトリは、それぞれの D1 の行の `mode` も同じにする）、5 の 3 の向け先を戻します。新しい Worker が起動した回は、前の Worker は知りません。動いている回が終わってから戻します。
