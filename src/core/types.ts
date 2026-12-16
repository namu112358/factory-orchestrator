/** Issue の番。ai: Routine が実装する・外: PR のレビューや CI を待つ・人: 人が決める・待ち: 関門の前で空きを待つ・終わり: マージされたか閉じた */
export type Turn = "ai" | "outside" | "human" | "waiting" | "done";

/**
 * AI の番で Routine に頼む仕事（台帳に持つ「次に起動する仕事」）。
 * refine: Issue の本文を着手できる形に整える（ラベル refine で始まる）・implement: 実装する（今までの流れ）・
 * fix: PR の指摘と落ちた検査を直す（外の番で Pullfrog の合否か CI が失敗したとき）。
 * 前からある台帳の行は、implement として読む。
 */
export type Work = "refine" | "implement" | "fix";

/**
 * Routine に頼む仕事。implement: 実装（出し直しも同じ）・refine: Issue を整える（出し直しも同じ）・
 * fix: 指摘と落ちた検査の直し（出し直しも同じ）・rereview: レビューの起こし直し（外の番の期限切れ）。仕事を足すときは、ここと docs/jobs/ に手順のファイルを足す
 */
export type Job = Work | "rereview";

/**
 * 指揮が GitHub に写す・外すラベル（Issue #66 の組。core/labels.ts）。
 * 旧ラベル（refine:auto・status:blocked-question・status:needs-human）は、外すときと、突き合わせで新しいラベルに写すときだけ使う（付けない）
 */
export type StatusLabel =
  | "refine"
  | "status:ready"
  | "status:in-progress"
  | "implement:auto"
  | "implement:interactive"
  | "needs:answer"
  | "needs:help"
  | "refine:auto"
  | "status:blocked-question"
  | "status:needs-human";

/**
 * Issue の名前のある状態（Issue #126）。番と印（回を取ったか・Approve 待ちか・期限切れで出たか）の組をやめ、1 つの名前で持つ。
 * 仕事（work）と合わせて、整えの待ち・整え中・実装の待ち・実装中・直し中などを表す。
 * waiting: 関門の前で空きを待つ（待ちの番）・starting: 関門を通り、Routine が回を取るのを待つ（AI の番）・
 * working: Routine が回を取った（AI の番）・reviewing: PR のレビューと CI を待つ（外の番）・
 * approval: PR の頭の commit で両方が通り、Ready にして人の Approve を待つ（外の番。Issue #122）・
 * human: 人待ち（人の番。理由 hold を 1 つ持つ）・done: マージされたか閉じた（終わりの番）
 */
export type Phase =
  | "waiting"
  | "starting"
  | "working"
  | "reviewing"
  | "approval"
  | "human"
  | "done";

/**
 * 人待ちの理由（人の番に入った出口の名前。Issue #126）。
 * signal: 着手の合図待ち（まだ着手していない・人が合図か refine を外した）・
 * interactive: 整え終え、人と対話するセッションで進めると決めた（implement:interactive）・
 * answer: 問いで止まった（needs:answer）・held: 人が needs:help を付けた・
 * expired: 期限切れ（係が needs:help を写した）・halted: チェックの取り消し・承認待ち・
 * ready-failed: PR を Ready にする書き込みの失敗・fire-failed: Routine の起動の失敗・fix-limit: 直しの上限・
 * failed: Routine の失敗（`/done` の failed）・pr-closed: PR がマージされずに閉じた・
 * human-check: Pullfrog が人の確かめを求めた PR・
 * legacy: 前の形の台帳から読み替えた、理由の分からない人待ち
 */
export type HoldReason =
  | "signal"
  | "interactive"
  | "answer"
  | "held"
  | "expired"
  | "halted"
  | "ready-failed"
  | "fire-failed"
  | "fix-limit"
  | "failed"
  | "pr-closed"
  | "human-check"
  | "legacy";

/**
 * 名前のある状態に依らない値。保存しやすいよう、素の値だけで持つ。時刻は UNIX 時刻のミリ秒。
 * deadline: 期限（無ければ null）。人の番で期限があるのは、前の決まり（#51 より前）で作った直し待ちの行だけ（今の決まりは作らない）。
 * expired: 続いた「着手しない」期限切れの回数（着手までの期限・外の番の期限）。回を取ったとき・出来事で番が移ったときに 0 に戻す。
 * stalled: 続いた「着手した後に黙った」期限切れの回数（AI の番で回を取った後の期限）。回を取っても 0 に戻さず、番が移ったときだけ戻す
 *   （取る → 黙る → 出し直し → 取る → 黙る、の輪を 2 回で止めるため）。
 * run: 回の番号。関門を通るたびと、期限切れで出し直すたびに 1 つ上がる。
 * waitingSince: 待ちの番になった時刻（待ちの番でなければ null）。
 * work: 待ちの番・AI の番で、関門を通ったとき（と期限切れの出し直し）に起動する仕事。着手の合図（status:ready と implement:auto）が
 *   そろうと implement に、refine を付けると refine になる。refine の回が refined で終わると implement に替わる。外の番で指摘か CI の失敗を
 *   受けると fix になる。人の番では「前の仕事」（人が needs:* を外したときに戻す待ち）を表す。外の番から人の番にしたときは fix
 *   （今ある PR の直し）にする。PR が閉じたときだけ implement（新しい PR を作る）。
 * fixes: 今の PR で起動した直し（fix）の回数。関門を通って新しく着手するときに 0 に戻す。上限（rules.ts の MAX_FIXES）を超えたら人の番にする。
 * ciSha・reviewSha: 外の番で、CI のチェック（check）・Pullfrog の合否（pullfrog-approval）が成功した PR の頭の commit（無ければ null）。
 *   両方が同じ commit になったら、PR を Ready にする（draft を外す）。PR ができた・直しを起動した・直し終えたときに null に戻す。
 *   係が出した人待ち（core/hold.ts）でも覚え続け、両方が同じ commit になったら係が Approve 待ちに戻す（Issue #126）。
 * pr: 通った commit（ciSha・reviewSha）の PR の番号（無ければ null）。人が needs:* を外したときに、通った PR を Ready にする。
 * reopenedAt: 閉じた Issue を人が開き直した、いちばん新しい時刻（無ければ null。Issue #126 の R6）。毎時の突き合わせは、
 *   これより後にマージされた PR だけで終わりにする（開き直す前にマージされた PR で、終わりに戻さない）。
 */
export type StateBase = {
  issue: number;
  deadline: number | null;
  expired: number;
  stalled: number;
  run: number;
  waitingSince: number | null;
  work: Work;
  fixes: number;
  ciSha: string | null;
  reviewSha: string | null;
  pr: number | null;
  reopenedAt: number | null;
};

/**
 * Issue ごとの状態（Issue #126）。名前のある状態（phase）ごとに型を分け、ありえない組み合わせ（回を取った待ちの番・
 * Approve 待ちの AI の番・理由の無い人待ちなど）を書けなくする。turn は phase から決まる番（記録・問い合わせに使う）。
 * 人待ち（human）だけが理由（hold）を持つ。
 */
export type IssueState =
  | (StateBase & { turn: "waiting"; phase: "waiting" })
  | (StateBase & { turn: "ai"; phase: "starting" | "working" })
  | (StateBase & { turn: "outside"; phase: "reviewing" | "approval" })
  | (StateBase & { turn: "human"; phase: "human"; hold: HoldReason })
  | (StateBase & { turn: "done"; phase: "done" });

/** チェックが付いた PR と、そのチェックの commit（PR の頭と同じと確かめたもの） */
export type PrHead = { pr: number; sha: string };

/**
 * 指揮が受ける出来事。at は出来事の時刻（UNIX 時刻のミリ秒）。
 * check-halted: CI か Pullfrog の合否のチェックが、取り消し（cancelled）か人の承認待ち（action_required）で終わった。
 * pr-closed: PR がマージされずに閉じた。
 * ready-failed: 指揮が頼んだ「PR を Ready にする」書き込みを、受け手があきらめた（sha は頼んだ PR の頭の commit）。
 * hold: 人が人の番のラベル（needs:help）を付けた。待ちの番・まだ取られていない回を、人の番に戻す（ラベルは写さない）。
 * resume: 人が人の番のラベル（needs:answer・needs:help）を外し、もう残っていない。PR の今の事実で決めた待ちに戻す（Issue #126）。
 *   auto: implement:auto があり implement:interactive が無いか・ready: status:ready があるか（どちらも外した後のラベルで読む）。
 * ready・resume の head: その Issue のいちばん新しい開いた PR の今の頭の commit（指揮が台帳の pulls から足す。分からなければ
 *   null か無し）。人の番を出るときに、覚えた通った commit がこれと同じときだけ Approve 待ちにする（Issue #126）。
 * pr-pushed: PR の頭の commit が head になった（指揮が PR の事実から作る。Issue #126。通った印が古い commit のものなら消す）。
 * pr-reopened: 閉じた PR を人が開き直した（Issue #126）。
 * reopened: 閉じた Issue を人が開き直した（Issue #126）。go: 着手の合図がそろっているか・refine: refine が付いているか
 *   （どちらも人の番のラベルが無いときだけ true）。
 */
export type TurnEvent =
  | { type: "ready"; head?: string | null; at: number }
  | { type: "unready"; at: number }
  | { type: "refine"; at: number }
  | { type: "unrefine"; at: number }
  | { type: "claim"; run: number; at: number }
  | { type: "heartbeat"; run: number; at: number }
  | { type: "pr-opened"; at: number }
  | { type: "pr-ready"; at: number }
  | { type: "ci-failed"; at: number }
  | { type: "ci-passed"; head: PrHead; at: number }
  | { type: "review-changes"; at: number }
  | { type: "review-passed"; humanCheck: boolean; head?: PrHead; at: number }
  | { type: "check-halted"; at: number }
  | { type: "pr-closed"; at: number }
  | { type: "pr-reopened"; at: number }
  | { type: "pr-pushed"; head: PrHead; at: number }
  | { type: "ready-failed"; sha: string; at: number }
  | { type: "blocked"; at: number }
  | { type: "hold"; at: number }
  | { type: "resume"; auto: boolean; ready: boolean; head?: string | null; at: number }
  | { type: "merged"; at: number }
  | { type: "closed"; at: number }
  | { type: "reopened"; go: boolean; refine: boolean; at: number };

/**
 * Issue に書くコメントの種類（Issue #126 の R7。人が needs:* を外しても戻らなかった理由）。
 * no-auto: implement:auto が無い（か implement:interactive がある）・no-signal: まだ着手していない Issue に、着手の合図
 * （status:ready と implement:auto）がそろっていない
 */
export type CommentNote = "no-auto" | "no-signal";

/**
 * すること。fire: Routine の起動を頼む・label: GitHub のラベルを写す（付けるのが先、外すのが後）・
 * ready: draft の PR を Ready for Review にする（PR の頭が sha のときだけ。受け手が確かめる）。
 * comment: Issue にコメントを書く（本文は note から決める。core/comment.ts）。
 * label の seq は、指揮が Issue ごとに付ける写しの番号（判定の関数は付けない）。受け手は、いちばん新しい写しだけを書く。
 */
export type Action =
  | { type: "fire"; issue: number; run: number; job: Job }
  | { type: "label"; issue: number; add: StatusLabel[]; remove: StatusLabel[]; seq?: number }
  | { type: "ready"; issue: number; pr: number; sha: string }
  | { type: "comment"; issue: number; note: CommentNote };

/** 1 回の判定の答え。accepted が false なら状態は変わらず、することも無い（回を取る出来事では「取れない」） */
export type Step = { state: IssueState; actions: Action[]; accepted: boolean };
