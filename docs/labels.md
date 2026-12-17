# ラベルの組（Issue #66）

PoC のラベルを、本番のリポジトリの新しいラベルの組にそろえました。名前は `src/core/labels.ts` にあります。

## ラベル

| ラベル                  | 意味                                                                                                                             | だれが付ける                                                                        | 色       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------- |
| `refine`                | リファインメントの仕事を頼む札                                                                                                   | 人。回を取ったら係が外す（付け直さない）                                            | `c5def5` |
| `status:ready`          | 着手してよい条件を満たした                                                                                                       | 整えの回が終わったら係（Issue #353）。人が付けてもよい                              | `0e8a16` |
| `implement:auto`        | AI に実装させてよい                                                                                                              | 整えの回が `refined` で終えたら係。人が付けてもよい                                 | `5319e7` |
| `implement:interactive` | 人と対話するセッションで進める。係は起動しない                                                                                   | 整えの回が `refined-interactive` で終えたら係（仕組みのファイルに触るときなど）・人 | `d4c5f9` |
| `needs:answer`          | 人が問いに答えるのを待つ                                                                                                         | 係（仕事が `blocked` で終えたとき）・人                                             | `d93f0b` |
| `needs:help`            | 人の助けが要る（出し直しの上限・直しの上限・期限切れ・閉じた PR など。期限切れで係が付けたものは、チェックが両方通れば係が外す） | 係・人                                                                              | `b60205` |
| `status:in-progress`    | AI が回を取って作業中（PoC だけのラベル。本番は隠しコメントで持つ）                                                              | 係                                                                                  | `fbca04` |

## 決まり

- **`status:ready` は Issue の状態（整った・着手してよい条件を満たした）で、だれかの許可の印ではない。** 進め方（`implement:auto`・`implement:interactive`）は、整えの回がリスクと難易度で決める（線の引き方は [jobs/refine.md](jobs/refine.md)）。整えの回が終わったら、係が `status:ready` と進め方を 1 度だけ付ける（`refined` なら `implement:auto`、`refined-interactive` なら `implement:interactive`。Issue #353）。付けた後に人が外しても、係は付け直さない。整えの後に人の門は無い。
- **着手の合図は、`status:ready` と `implement:auto` がそろうこと。** 片方だけでは、実装の待ちに入れない。まだ起動していない待ちの間に片方を外すと、係はその Issue を待ちから外す（係が着手したことのある Issue なら人待ち `missing` にして、足りないラベルを知らせる）。起動した回は止めない（止めるのは `needs:*` か `implement:interactive`）。
- `needs:answer`・`needs:help`・`implement:interactive` がある Issue は、待ちに入れない・起動しない。人が `needs:*` か `implement:interactive` を付けると、動いている回も止める（次の生存の知らせで降ろす）。
- **人の番からの戻し方**: 人が `needs:answer`・`needs:help` を外して人待ちが解けると、係は台帳（前の回の仕事と終わり方）と今の姿で、次を決め直す（決め方の順は [director.md](director.md) の「形」と、`src/core/plan.ts` の先頭の 8 段）。係はラベルを付け直さない（`refine` も `status:ready` も）。
  - 係の PR が開いていれば、PR の事実で決める（落ちていれば直しの待ち、通っていれば Approve 待ち）。新しい PR は作らない。PR がマージされずに閉じていれば、人待ち（`pr-closed`）。
  - `refine` が付いていれば、整えの待ち。
  - 着手の合図（`status:ready` と `implement:auto`）がそろっていれば、整えの途中でも実装の待ち（合図と `needs:*` の外しの、どちらが先でも同じ結果）。
  - 整えの回が整い終えていなければ、整えの待ち（`refine` が無くても、台帳で整えの続きと分かる）。
  - どれでもなく、係が着手したことのある Issue なら、人待ち（`missing`。足りないラベルを知らせる）。
  - 係は、人待ちにするときに `status:ready` を外さない（外すのは、係の PR がマージされて Issue が開いたままのときだけ。Issue #310）。そのため、人待ちが解けた後も、着手の合図をそのまま読める。
- 整える仕事は、終わり方で `refined`（`implement:auto` を勧める）か `refined-interactive`（`implement:interactive` にする）を返す。線の引き方は [jobs/refine.md](jobs/refine.md)。
- 係が番として持つラベルは、`status:in-progress`・`needs:answer`・`needs:help` の 3 つ（`src/core/label-of.ts` の `OWN_LABELS`）。この 3 つは、いつも 1 つだけにする（付ける 1 つのほかを外す）。写すときは、付けるのが先、外すのが後（外した瞬間に人の番のラベルが無くなると、人が外したと読まれるため）。`refine`・`status:ready`・`implement:*` は番のラベルではない（付け外しの場面は上の表と、下の終わった Issue の決まり）。
- **終わった Issue（Issue が閉じた）には、係のラベルと合図を残さない（Issue #97・#155）。** 閉じたのを見た見直しで、係は `refine`・`status:ready`・`status:in-progress`・`needs:answer`・`needs:help`・`implement:auto`・`implement:interactive` のうち、付いているものを外す（`src/core/label-of.ts` の `labelOf` の `done`）。開き直した Issue は、人が合図を付け直すまで起動しない（新しい仕事のまとまり）。係の PR がマージされて Issue が開いたままなら、`status:ready` と `status:in-progress` を外して人待ち（`pr-merged`）にする（Issue #310）。毎時の突き合わせは開いている Issue だけを読むので、閉じた Webhook を落とした Issue のラベルは残りうる。

- 係は、この組の名前をそのまま読む。前の名前のラベルは読み替えず、ほかのラベルと同じに番を動かさない（Issue #192）。

- 係が写したラベルの Webhook も、人の操作の Webhook も、指揮は「この Issue を見直せ」という合図としてだけ受け、見直しが今の姿を読み直す（Issue #70・#154。README の「だれの操作か」）。人と係が同じアカウントでも、人の操作は捨てない。

本番と違えたままにする所:

- 札 `claude:<ログイン名>` は使わない（ここでは係が API で起動する）。
- `status:in-progress` を残す（台帳に入った状態を、GitHub の画面から見えるようにするため。#61）。
- `status:needs-replan`・`rung:`・`risk:`・`type:`・`priority:` は扱わない。

## ラベルを作る

係が Issue にラベルを付けるとき、リポジトリに無ければ GitHub が既定の色で作ってしまいます。係を live にする前に、持ち主が次のコマンドで作ります（`REPO` は対象のリポジトリ。`owner/name` の形）。もうあるラベルは 422 になるので、その行は飛ばして、色と説明を `PATCH` でそろえます。

```bash
REPO="<owner>/<name>"
gh api "repos/$REPO/labels" -f name='refine' -f color='c5def5' -f description='リファインメントの仕事を頼む札（回を取ったら係が外す）'
gh api "repos/$REPO/labels" -f name='status:ready' -f color='0e8a16' -f description='整った（着手してよい条件を満たした）'
gh api "repos/$REPO/labels" -f name='implement:auto' -f color='5319e7' -f description='AI に実装させてよい'
gh api "repos/$REPO/labels" -f name='implement:interactive' -f color='d4c5f9' -f description='人と対話するセッションで進める（係は起動しない）'
gh api "repos/$REPO/labels" -f name='needs:answer' -f color='d93f0b' -f description='人が問いに答えるのを待つ'
gh api "repos/$REPO/labels" -f name='needs:help' -f color='b60205' -f description='人の助けが要る'
gh api "repos/$REPO/labels" -f name='status:in-progress' -f color='fbca04' -f description='AI が回を取って作業中（PoC だけ）'
```

もうあるラベルの色と説明をそろえるとき（`:` を含む名前は、パスで `%3A` にする）:

```bash
gh api -X PATCH "repos/$REPO/labels/status%3Aready" -f color='0e8a16' -f description='整った（着手してよい条件を満たした）'
```

デプロイの前に、`status:ready` だけで待っている Issue に `implement:auto` を付けておきます（付けないと、デプロイ後の毎時の突き合わせが人の番に戻す。`docs/runbook-live.md`）。AI の番・外の番にいる Issue も、後で人の番になってから `needs:*` を外して戻すには `implement:auto` が要るので、AI に続けさせたい Issue には付けておきます。

前の名前のラベル（Issue #66 より前の組）は、係はもう読みません・写しません（Issue #192）。リポジトリにラベルそのものが残っていれば、人が消します（名前は Issue #192 にある）。
