# 人の番を出る理由と、戻る条件（Issue #126）

人の番に出た Issue が、自動の流れに戻れないままにならないように、人の番に入った理由（出口の名前）ごとに、戻る条件を 1 つずつ決めています。決めはコードの中の 1 つの表（`src/core/hold.ts` の `HOLD_RULES`）にあり、この文書はその写しです。

## 名前のある状態

指揮の台帳は、Issue ごとに「名前のある状態」を 1 つ持ちます（`src/core/types.ts` の `Phase`）。前の形の「番と印（回を取ったか・Approve 待ちか・期限切れで出たか）」の組をやめ、ありえない組み合わせ（回を取った待ちの番・Approve 待ちの AI の番・理由の無い人の番など）を型の上で書けなくしました。番（`turn`）は名前から決まり、記録（`turn_transitions` の `from_turn`・`to_turn`）と問い合わせは今までどおり番で読めます。

| 名前（`phase`） | 番（`turn`） | 中身                                                                                       |
| --------------- | ------------ | ------------------------------------------------------------------------------------------ |
| `waiting`       | `waiting`    | 関門の前で空きを待つ（仕事 `work` と合わせて、整えの待ち・実装の待ち・直しの待ち）         |
| `starting`      | `ai`         | 関門を通り、Routine が回を取るのを待つ                                                     |
| `working`       | `ai`         | Routine が回を取った（整え中・実装中・直し中）                                             |
| `reviewing`     | `outside`    | PR のレビューと CI を待つ（レビュー待ち）                                                  |
| `approval`      | `outside`    | PR の頭の commit で両方が通り、Ready にして人の Approve を待つ（Approve 待ち。Issue #122） |
| `human`         | `human`      | 人待ち。理由（`hold`）を 1 つ持つ                                                          |
| `done`          | `done`       | マージされたか閉じた（終わり）                                                             |

## 人待ちの理由と、戻る条件

「だれ」は、だれが人の番にしたか（係: 指揮が出した・人: 人が決めた）です。係が出した人待ちのうち「チェックが通る」を持つものは、PR の頭の commit で CI（`check`）と Pullfrog の合否（`pullfrog-approval`）が両方通ったら、人がラベルを外さなくても、係が `needs:help` を外して Approve 待ちに戻します（前は期限切れだけ）。

| 理由（`hold`） | 入る場面                                                                    | だれ | 戻る出来事                                                      | 戻り先                                                                        |
| -------------- | --------------------------------------------------------------------------- | ---- | --------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `signal`       | まだ着手していない・人が着手の合図か `refine` を外した・R7 のコメントの後   | 人   | 着手の合図・`refine`                                            | 実装の待ち（前の仕事が直しなら下の「PR の今の事実」）・整えの待ち             |
| `interactive`  | 整え終え、人と対話するセッションで進めると決めた（`implement:interactive`） | 人   | 着手の合図（`implement:auto` に替える）                         | 実装の待ち                                                                    |
| `answer`       | 問いで止まった（`/done` の `blocked`・人が `needs:answer` を付けた）        | 人   | `needs:*` を外す                                                | PR の今の事実                                                                 |
| `held`         | 人が `needs:help` を付けた                                                  | 人   | `needs:*` を外す                                                | PR の今の事実                                                                 |
| `expired`      | 期限切れ                                                                    | 係   | チェックが通る・`needs:*` を外す                                | Approve 待ち・PR の今の事実                                                   |
| `halted`       | チェックの取り消し（`cancelled`）・人の承認待ち（`action_required`）        | 係   | チェックが通る・`needs:*` を外す                                | Approve 待ち・PR の今の事実                                                   |
| `ready-failed` | PR を Ready にする書き込みを、受け手があきらめた                            | 係   | チェックが通る・`needs:*` を外す                                | Approve 待ち・PR の今の事実                                                   |
| `fire-failed`  | Routine の起動の失敗                                                        | 係   | チェックが通る・`needs:*` を外す                                | Approve 待ち・PR の今の事実                                                   |
| `fix-limit`    | 直しの上限                                                                  | 係   | チェックが通る・`needs:*` を外す                                | Approve 待ち・PR の今の事実                                                   |
| `failed`       | Routine の失敗（`/done` の `failed`）                                       | 係   | チェックが通る・`needs:*` を外す                                | Approve 待ち・PR の今の事実                                                   |
| `pr-closed`    | PR がマージされずに閉じた                                                   | 係   | PR を開き直す・`needs:*` を外す                                 | 外の番（レビューと CI を待ち直す）・実装の待ち（新しい PR を作る）            |
| `human-check`  | Pullfrog が人の確かめを求めた PR                                            | 係   | マージ・CI か合否の失敗・変更を求めるレビュー・`needs:*` を外す | 終わり・直し（Approve 待ちと同じ。直しの上限なら `fix-limit`）・PR の今の事実 |
| `legacy`       | 前の形の台帳から読み替えた、理由の分からない人の番                          | 人   | `needs:*` を外す・着手の合図                                    | PR の今の事実                                                                 |

- **PR の今の事実**: 人が `needs:*` を外したときの行き先は、前の仕事ではなく PR の今の事実で決めます。PR が開いていて頭の commit で両方が通っていれば Approve 待ち（直すものの無い直しの回を起動しない）、通っていなければ直しの待ち、PR が無ければ実装の待ち（整えの途中なら整えの待ち）です。人待ちの間も、今ある PR の直しの途中なら、通った commit を覚えます（人が止めている間は戻さず、外したときに使う）。Ready の書き込みの失敗（`ready-failed`）は、PR が通ったまま入るので、通った commit と PR を覚えたままにします（外したら直しを起動せずに Ready を頼み直す）。Approve 待ちにするのは、覚えた通った commit が PR の今の頭（指揮の台帳の `pulls`）と同じときだけです。違えば（人が後から push した）レビュー待ちにして、新しい頭のチェックを待ちます。
- 係が出した人待ちに、人が `needs:answer`・`needs:help` を付けた・`implement:auto` を外したときは、人の理由（`answer`・`held`・`signal`）に替えます。人が付けた `needs:*` は、チェックが通っても係は外しません。
- 人が `needs:*` を外しても戻らないとき（`implement:auto` が無い・まだ着手していない Issue に着手の合図がそろっていない）は、戻らない理由を Issue にコメントで 1 回書き、理由を `signal` にします（合図をそろえれば戻る）。本文は `src/core/dispatch.ts` の `commentBody` にあり、記録（`director_actions`・`github_writes`）には種類（`no-auto`・`no-signal`）だけを残します。
- 理由を足すときは、`src/core/types.ts` の `HoldReason`・`src/core/phase.ts` の `HOLD_REASONS`・`src/core/hold.ts` の表に行を足します。表に行が無ければ型で落ち、一覧と表が食い違う・戻る出来事が無い・書いた出来事で本当に人の番を出ないときは `test/core/hold.test.ts` で落ちます。

## 閉じた PR・Issue を開き直した

- 閉じた PR を開き直した（`pull_request` の `reopened`）: 理由 `pr-closed` の人待ちは、外の番に戻し、レビューと CI を待ち直します。ほかの人待ち・待ちの番で、PR が閉じたので仕事を `implement` に替えていたものは、`fix` に戻します（2 つめの PR を作らない）。
- 閉じた Issue を開き直した（`issues` の `reopened`）: 終わりの番を出ます。着手の合図がそろっていれば実装の待ち、`refine` があれば整えの待ち、どちらも無ければ人待ち（`signal`）です。開き直した Webhook を落としたときは、毎時の突き合わせが `reopened` で直します。突き合わせは、一覧で開いている終わった Issue を 1 件ずつ読み直し、開いていると確かめたものだけを直します（一覧を読んだ後に閉じた Issue を終わりから出さない。確かめていなければ記録 `reopened-unverified` だけ）。

## PR に新しい commit が積まれた

指揮は、PR の事実（`pull_request` の出来事）で頭の commit が替わったら、覚えている通った commit のうち今の頭でないものを消します（core の `pr-pushed`）。Approve 待ちなら、通った印を消してレビュー待ちに戻り、新しい頭で両方が通るのを待ちます。人待ちの間なら、古い commit で Approve 待ちに戻しません。

## Issue #126 の表（R1〜R8）との対応

| 記号 | 場面                                                                          | 今の動き                                                                  | テスト                            |
| ---- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------- |
| R1   | チェックの取り消し・承認待ちで出た後、人が流し直して両方が通った              | 係が Approve 待ちに戻す（片方だけ通った commit を覚えたまま人待ちにする） | `test/core/hold.test.ts` の R1    |
| R2   | 直しの上限・起動の失敗・Routine の失敗で出た後、人が手で直して両方が通った    | 係が Approve 待ちに戻す                                                   | R2                                |
| R3   | PR が通っているのに、人が `needs:help` を外した                               | Approve 待ちに戻す（直しの回を起動しない）                                | R3                                |
| R4   | 人が確かめる PR                                                               | Approve 待ちと同じ（失敗・差し戻しで直し、マージで終わり）                | R4                                |
| R5   | 閉じた PR を人が開き直した                                                    | 外の番に戻す                                                              | R5・`test/core/github.test.ts`    |
| R6   | 閉じた Issue を人が開き直した                                                 | 終わりの番を出る                                                          | R6・`test/core/reconcile.test.ts` |
| R7   | 人が `needs:*` を外したが、`implement:auto`・`status:ready` が無い            | 理由をコメントで 1 回書く                                                 | R7・`test/worker/holds.test.ts`   |
| R8   | 回を取った後・外の番で、人が `needs:help` を付けた・`implement:auto` を外した | この Issue では直さない（人の引き取り #120 の B4 と合わせて決める）       | —                                 |

## 残る課題

- マージされた PR がある Issue を開き直したとき、Webhook では人待ち（か待ち）に戻りますが、毎時の突き合わせはマージされた PR を見て終わりの番に戻します（開き直しとマージを見分ける材料が、突き合わせの読む PR の姿に無い）。突き合わせの側では、マージされた PR のある終わった Issue が開いていても、記録 `reopened` だけにしています。
- 閉じた PR を開き直して外の番に戻すときは、関門を通りません（閉じる前に使っていた枠に戻る形）。

## 前からある台帳の行の読み替え

指揮の台帳（Durable Object の `issues`）に `phase`・`hold`・`pr` の列を足しました。起動のとき、`phase` の無い行を前の形の印から読み替えて書き直します（`src/core/phase.ts` の `readState`）。

| 前の形の行                                 | 読み替え                 |
| ------------------------------------------ | ------------------------ |
| AI の番・`claimed` = 1 / 0                 | `working` / `starting`   |
| 外の番・`passed` = 1 / 0                   | `approval` / `reviewing` |
| 人の番・`expired_human` = 1                | `human`（`expired`）     |
| 人の番・回が 0 で期限が無い                | `human`（`signal`）      |
| ほかの人の番（前の決まりの直し待ちを含む） | `human`（`legacy`）      |
| 待ちの番・終わりの番                       | `waiting`・`done`        |

前の形の印（`claimed`・`passed`・`expired_human`）も、名前から決めて書き続けます（印を読む問い合わせと、前の版の Worker に戻したときのため）。

## D1 の記録（`migrations/0023_holds.sql`）

- `turn_transitions.hold`: 人の番に入った移りの理由（人の番でない移り・前からある行は NULL）。`queries/human-holds.sql` で、理由ごとの入った回数・戻った回数・戻るまでの平均の分を出せます。
- `director_actions`: `type` に `comment`（Issue にコメントを書く）を足し、種類を `note` に残します。
- `github_writes`: `kind` に `comment` を足します。
- 配る順: **このマイグレーションを先に当て、その後で Worker を配ります**。逆にすると、新しい Worker が書く `comment` と `hold` が CHECK・列の欠けで D1 に書けず、指揮の送り待ちの記録が残り続けます。
