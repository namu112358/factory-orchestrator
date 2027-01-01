# Webhook を GitHub App に寄せる

リポジトリごとの Webhook をやめ、GitHub App の Webhook 1 本で受ける手順です（Epic #746 の波 3）。寄せた後は、App をリポジトリに入れると、Worker がそのリポジトリを台帳に足し、流れのラベルを作ります（[repositories.md](../design/repositories.md) の「App のインストールで足す・止める」）。画面の操作と秘密の値を入れるのは人の作業で、エージェントは行いません。

## 先に要るもの

| 要るもの                                                  | 理由                                                                                                                                                     |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| その App のリポジトリを、1 つの Worker が受けている       | App の Webhook の送り先は 1 つだけ。Worker がリポジトリごとに分かれているなら、先に寄せる（[consolidate.md](consolidate.md)）                            |
| Worker が、その App で読み書きしている（`GITHUB_APP_ID`） | Worker は、自分の App のインストールの出来事だけを受ける。個人のトークンで動かしている配りは、インストールの出来事を捨てる（台帳は今までどおり人が書く） |
| マイグレーション `0033_repositories.sql`                  | 台帳の表                                                                                                                                                 |

## 手順

1. **App の Webhook を向ける。** App の設定（Settings → Developer settings → GitHub Apps → その App）の Webhook で、Active を入れ、Webhook URL を `https://<Worker の URL>/github`（`/r/<owner>/<repo>` の頭は付けない）、Secret を Worker の `GITHUB_WEBHOOK_SECRET` と同じ値にします。終わりの `/github` が抜けると、Worker は 404 で断り、App を入れた出来事も届かないので、リポジトリが台帳に入りません。
2. **出来事を選ぶ。** Permissions & events の Subscribe to events で、Issues・Pull request・Pull request review・Issue comment・Check run・Check suite・Sub issues・Issue dependencies・Status を選びます（Status は、Repository permissions の Commit statuses を Read-only にすると選べる）（リポジトリの Webhook と同じ。`src/repository/core/provision.ts` の `WEBHOOK_EVENTS`）。インストールの出来事（`installation`・`installation_repositories`）は、選ばなくても届きます。権限を足したときは、App を入れたアカウントで承認します。前から動いている App には、後から増えた出来事（Sub issues・Issue dependencies など）を持ち主が選びます。足した後の確かめ方は [setup.md](setup.md) の「GitHub の Webhook を置く」にあります。
3. **リポジトリの Webhook を消す。** App を入れてある各リポジトリの Settings → Webhooks から、Worker 宛ての Webhook を消します。1 と 3 の間は、同じ出来事が 2 回届きます（配送の ID が違うので、どちらも受ける）。出来事は見直しの合図にするだけなので番は狂いませんが、D1 の `github_events` に 2 行ずつ残るので、間を空けずに消します。
4. **確かめる。** App の設定の Advanced（Recent Deliveries）で、出来事が 200 で届いているのを見ます。Issue にラベルを付け、D1 の `github_events` に 1 行だけ増えるのを確かめます。404 なら、Webhook URL の誤りです（D1 の `rejected_requests` にも、`port` が `other`・`status` が 404 の行が残る）。直した後、取りこぼしたインストールの出来事を送り直します（下の「寄せた後のリポジトリの足し方」の終わり）。

## 寄せた後のリポジトリの足し方

1. App をリポジトリに入れます（App の Install App → リポジトリを選ぶ）。Worker が、そのリポジトリを `shadow` で台帳に足し、流れのラベルを作ります。`GET /state` の `repositories` に出ます。
2. リポジトリごとの設定（`BASE_BRANCH` など）があれば、行の `settings` に書きます（[add-repository.md](add-repository.md) の「台帳に足す」の 2）。
3. Routine の環境と起動の口を作ります（[add-repository.md](add-repository.md) の「台帳に足す」の 4・[routines.md](../design/routines.md) の「リポジトリごとの口」）。
4. 影の記録を確かめてから、行の `mode` を `live` に書き換えます。

- 一度に 10 を超えるリポジトリに入れると、どれも `paused` で足され、ラベルも作りません。使うリポジトリの `mode` を `shadow` に書き換え、ラベルは [add-repository.md](add-repository.md) のスクリプトで作ります（`--registry --no-webhook`）。
- Worker の `DIRECTOR_MODE` が `paused` の間に入れたリポジトリも、`paused` で足され、ラベルを作りません（戻し方は上と同じ）。
- App を外したリポジトリは、行を残して `paused` になります。入れ直したときは、人が `mode` を戻します。
- 環境変数のリポジトリ（`GITHUB_REPOSITORY`）は、台帳に足されません。今までどおり環境変数で動きます。
- 届かなかったインストールの出来事（URL の誤りの 404・台帳に書けなかった 500・App の持ち主を読めなかった 503）は、GitHub が送り直しません。原因を直した後、App の設定の Advanced → Recent Deliveries で `installation_repositories`（App を初めて入れたときは `installation`）を Redeliver すると、台帳に入ります。一覧に無ければ、人が行を足します（外した出来事なら、人が行を `paused` にします）。

## 寄せると変わること

- [add-repository.md](add-repository.md) のスクリプトは、`--no-webhook` を付けて流します（付けないと、リポジトリの Webhook を作り、同じ出来事が 2 回届く）。
- 書けない状態から戻ったときの「落とした Webhook の配達の数え」（`GET /state` の `catchUp.last`）は、リポジトリの Webhook の配達を読むので、数えられなくなります。開いている Issue の見直し直しは、今までどおり行います（[director.md](../design/director.md)）。
- App を入れただけで台帳に無いリポジトリ（`paused` にもなっていない、行の無いもの）の出来事は、受け取って捨てます。

## 戻す

App の Webhook の Active を外し、各リポジトリに Webhook を作り直します（[add-repository.md](add-repository.md) のスクリプトを、`--no-webhook` を付けずに流す）。台帳の行は残ります。
