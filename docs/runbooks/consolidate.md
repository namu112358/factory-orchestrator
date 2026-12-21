# 同じアカウントの Worker を 1 つに寄せる（Issue #804）

リポジトリごとに配っている Worker を、アカウントごとに 1 つに寄せる手順です。寄せる先の Worker の台帳（D1 の `repositories`）に、寄せられる側のリポジトリを影で足し、確かめてから書き込みを入れ替えます。配り・画面の操作・D1 に行を足すのは人の作業で、エージェントは行いません。この文書の名前は作り物です。

- **寄せる先**: 残す Worker（`factory-example-app`。`GITHUB_REPOSITORY` は `example-owner/example-app`）。
- **寄せられる側**: 止める Worker（`factory-example-lib`）と、そのリポジトリ（`example-owner/example-lib`）。

なぜアカウントごとに 1 つにするかは [repositories.md](../design/repositories.md) の「決めたこと」にあります。

## 先に要るもの

| 要るもの                                         | 理由                                                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| 2 つの Worker が同じ Cloudflare アカウントにある | D1 を共有していること。別のアカウントの Worker は寄せられない（[move-account.md](move-account.md)）                                   |
| 2 つのリポジトリが同じ GitHub App を使っている   | 寄せる先の Worker の App（`GITHUB_APP_ID`）が、寄せられる側のリポジトリにも入っていること                                             |
| Issue #818（回の番号の引き継ぎ）                 | 無いと、寄せられる側の開いている Issue の新しい回が、前の Worker の記録と `(repository, issue, run)` で重なる（下の「移らないもの」） |
| Issue #817（リポジトリごとの起動の口）           | 無いと、寄せられる側の Issue でも寄せる先の Routine が起動し、何もせずに終わる。影で確かめる所（手順の 4）までは、無くても進められる  |
| マイグレーション `0033_repositories.sql`         | 台帳の表                                                                                                                              |

## 移らないもの

| もの                         | 寄せた後は                                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 指揮（Durable Object）の台帳 | 寄せる先の Worker に、リポジトリの名前の指揮が空から始まる。Worker の間で移す手段が無い。開いている Issue の番は、次の出来事か毎時の突き合わせで、GitHub の今の姿から決め直す          |
| 回の番号                     | Issue #818 が入るまでは、Issue ごとに 1 から数え直す。D1 は同じなので、前の Worker の回と重なる。**Issue #818 が入るまで、記録のあるリポジトリを書き込みありで寄せない**               |
| 動いている回                 | 引き継げない。Routine は、起動のときに受けた前の Worker の URL へ `/claim`・`/done` を送る。動いている回が終わってから入れ替える                                                       |
| 人待ち・控えていた出来事     | 人待ちは、GitHub のラベル（`state:needs-*`）から決め直す。Slack の再通知の数え・起動の回数の数え・429 の覚えは、空から始まる。前の Worker の受け箱に残った出来事は、前の Worker が渡す |
| キューに残った依頼           | 前の Worker のキューに残る。入れ替えの前に、前の Worker を影にして流し切る                                                                                                             |
| D1 の記録                    | そのまま続く（`repository` の列が同じ）                                                                                                                                                |

## 手順

1. **台帳に影で足す。** 寄せる先の D1 に、寄せられる側のリポジトリを `shadow` で足します（[add-repository.md](add-repository.md) の「台帳に足す」）。前の Worker の環境にリポジトリごとの設定（`WORKER_VAR_BASE_BRANCH` など。[repositories.md](../design/repositories.md) の「リポジトリの台帳」の表にある名前）を置いていれば、同じ値を行の `settings` に書きます。`GET /state` の `repositories` で、読まれた設定・読まれなかった名前を確かめます。
2. **Webhook を足す。** 寄せられる側のリポジトリに、寄せる先の Worker 宛ての Webhook を足します（[add-repository.md](add-repository.md) のスクリプトに `--registry` を付ける。前の Webhook は残す）。秘密の値は、寄せる先の Worker の `GITHUB_WEBHOOK_SECRET` です。
3. **影で確かめる。** 寄せる先の Worker が出来事を受け、開いている Issue を決め直すのを見ます。頭を付けた `GET /r/example-owner/example-lib/state` が、寄せられる側の指揮の台帳を返します。前の Worker（書き込みあり）の記録と、決めたこと（起動・ラベル）が合うかは、[shadow.md](shadow.md) の「突き合わせ方」で比べます。
4. **Routine の環境を作る。** 寄せられる側のリポジトリの Routine の環境の写しを作り、`FACTORY_WORKER_URL`・`FACTORY_SIGNAL_URL`・`OTEL_EXPORTER_OTLP_ENDPOINT` とネットワークの許可を、寄せる先の Worker の頭の付いた URL に向けます（[add-repository.md](add-repository.md) の「台帳に足す」の表）。鍵は、寄せる先の Worker のものに替えます。起動の口の置き方は Issue #817 で決めます。
5. **入れ替える。**
   1. 前の環境の `WORKER_VAR_DIRECTOR_MODE` を `shadow` にして、`only` に前の環境を入れて配ります（新しい回を起動しなくなる）。
   2. 前の Worker の `GET /state` で、動いている回が無くなり、キューが流れ切るのを待ちます。
   3. Slack を使っていて、前の Worker が別の Slack App を使っていれば、寄せる先の App に寄せます（[slack.md](slack.md)）。
   4. 台帳の行の `mode` を `live` に書き換えます（手順 1 の `INSERT ... ON CONFLICT DO UPDATE`）。配り直しは要りません。キューの受け手と受け口には次の依頼・呼び出しから、指揮には次の出来事かアラームで効きます（指揮は、前に読んでから 30 秒より近ければ読み直さない）。
6. **片付ける。** 寄せる先の Worker で、寄せられる側の Issue が 1 つ終わりまで流れるのを確かめてから行います。
   1. 前の環境の名前を `DEPLOY_ENVIRONMENTS` から外し、前の Worker 宛ての Webhook を消します。
   2. Cloudflare で前の Worker を消します（並びから外すだけでは残り、毎時の Cron も動き続ける）。続けて前の Worker のキュー 3 つを消し、GitHub の前の環境も消します。D1 は共有なので消しません。

## 戻す

片付ける前なら、台帳の行の `mode` を `shadow`（出来事も受けたくなければ `paused`）に書き換え、前の環境を `live` にして配り直し、Routine の環境を前のものに戻します。寄せる先の Worker が起動した回は、前の Worker は知りません。動いている回が終わってから戻します。

急いで止めるだけなら、行の `mode` を `paused` にします（そのリポジトリだけが止まり、ほかのリポジトリは動き続ける）。
