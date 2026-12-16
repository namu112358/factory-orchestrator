# ラベルの組（Issue #66）

PoC のラベルを、本番のリポジトリの新しいラベルの組にそろえました。名前は `src/core/labels.ts` にあります。

## ラベル

| ラベル                  | 意味                                                                                                                             | だれが付ける                                                                         | 色       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------- |
| `refine`                | リファインメントの仕事を頼む札                                                                                                   | 人。回を取ったら係が外す（人の番からリファインメントの待ちに戻すときは係が付け直す） | `c5def5` |
| `status:ready`          | 着手してよい条件を満たした                                                                                                       | リファインメントの後に係・人の番から待ちに戻すときに係。人が付けてもよい             | `0e8a16` |
| `implement:auto`        | AI に実装させてよい                                                                                                              | リファインメントの仕事が勧めたら係。人が付けてもよい                                 | `5319e7` |
| `implement:interactive` | 人と対話するセッションで進める。係は起動しない                                                                                   | リファインメントの仕事（仕組みのファイルに触るとき）・人                             | `d4c5f9` |
| `needs:answer`          | 人が問いに答えるのを待つ                                                                                                         | 係（仕事が `blocked` で終えたとき）・人                                              | `d93f0b` |
| `needs:help`            | 人の助けが要る（出し直しの上限・直しの上限・期限切れ・閉じた PR など。期限切れで係が付けたものは、チェックが両方通れば係が外す） | 係・人                                                                               | `b60205` |
| `status:in-progress`    | AI が回を取って作業中（PoC だけのラベル。本番は隠しコメントで持つ）                                                              | 係                                                                                   | `fbca04` |

## 決まり

- **着手の合図は、`status:ready` と `implement:auto` がそろうこと。** 片方だけでは、待ちに入れない。そろった後に片方を外すと、待ち（まだ取られていない回も）から人の番へ戻す。
- `needs:answer`・`needs:help`・`implement:interactive` がある Issue は、待ちに入れない・起動しない。待ちの間に人が `needs:help` を付けると、人の番に戻す（`needs:answer` は、取った後の回も止める）。
- **人の番からの戻し方**: 人が `needs:answer`・`needs:help` を外して、どちらも残っていなければ、係は前の仕事の待ちに戻す。
  - 整えの途中なら、整えの待ち（係が `refine` を付け直す）。
  - 実装・直しの途中なら、その続きの待ち（係が `status:ready` を付ける）。`implement:auto` が無い・`implement:interactive` があるときは戻さない。直しの途中（外の番から人の番になったとき）は、新しい PR を作らず、今ある PR の直し（`fix`）として起動する。PR が閉じて人の番になったときだけ、実装からやり直す。
  - 外すときに `refine` が付いていれば、整えからやり直す。
  - 外すときに着手の合図（`status:ready` と `implement:auto`）がそろっていれば、整えの途中でも実装の待ちにする（合図と `needs:*` の外しの、どちらが先でも同じ結果）。
  - 着手したことのある Issue では、外すときに `status:ready` の有無は見ない（係が人の番にするときに `status:ready` を外しているため）。AI に任せるかは `implement:auto` の有無で決める。人が `status:ready` を外して止めた Issue でも、後で `needs:*` を付けて外せば、それを「続けてよい」の合図として係が戻す。
  - 直しの待ち・人の番（前の仕事が `fix`）の間に PR が閉じたら、仕事を `implement` に替える（閉じた PR に直しを起動しない）。閉じた Webhook を落としても、毎時の突き合わせが直す（開いた PR が無く、マージされずに閉じた PR があるとき）。
  - 直しの途中で人の番になった Issue に、人が着手の合図をそろえ直したとき（`needs:*` を外した Webhook を落とした後など）も、実装ではなく直しの待ちにする（2 つめの PR を作らない）。
- 整える仕事は、終わり方で `refined`（`implement:auto` を勧める）か `refined-interactive`（`implement:interactive` にする）を返す。線の引き方は [jobs/refine.md](jobs/refine.md)。
- 係が写す「番のラベル」（`refine`・`status:ready`・`status:in-progress`・`needs:answer`・`needs:help`）は、いつも 1 つだけにする（付ける 1 つのほかを外す）。写すときは、付けるのが先、外すのが後（外した瞬間に人の番のラベルが無くなると、人が外したと読まれるため）。外すのは、付けた後の答えでまだ付いているものだけ（外す一覧は旧ラベルを含めて 7 つまであり、1 つずつ呼ぶと書く手の印の期限を超えうるため）。`implement:*` は、係は付けるだけで外さない。
- **終わった Issue（番が `done`）には、番のラベルを残さない（Issue #97）。** PR のマージ・Issue を閉じたときに、係は `refine`・`status:ready`・`status:in-progress`・`needs:answer`・`needs:help` と旧ラベルのうち、付いているものを外す。`implement:auto`・`implement:interactive` は、どう作ったか（AI に任せたか・人と対話したか）の記録として残す。`refine` は、整えの頼みが終わった後に残すと「整えを待っている」と読まれるので外す。毎時の突き合わせも、閉じた Issue に残った番のラベルを外す（終わったときの写しを落とした Issue と、この決まりより前に終わった Issue の残りも片付く）。終わった Issue に人が後からラベルを付けても、係は起動しない（閉じたままなら、次の突き合わせで外す）。
- 旧ラベル（`refine:auto`・`status:blocked-question`・`status:needs-human`）は、読むときだけ新しいラベルと同じに扱い、係は新しいラベルだけを書く。開いている Issue に残った旧ラベルは、毎時の突き合わせが新しいラベルに写す（番に合わない旧ラベルは外すだけ）。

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

旧ラベルは、開いている Issue から無くなった（毎時の突き合わせが写し終えた）後に、人が消します。

```bash
gh api -X DELETE "repos/$REPO/labels/refine%3Aauto"
gh api -X DELETE "repos/$REPO/labels/status%3Ablocked-question"
gh api -X DELETE "repos/$REPO/labels/status%3Aneeds-human"
```
