/** Issue の番。ai: Routine が実装する・外: PR のレビューや CI を待つ・人: 人が決める・待ち: 関門の前で空きを待つ・終わり: マージされたか閉じた */
export type Turn = "ai" | "outside" | "human" | "waiting" | "done";

/**
 * AI の番で Routine に頼む仕事（台帳に持つ「次に起動する仕事」）。
 * refine: Issue の本文を着手できる形にする（リファインメント）（ラベル refine で始まる）・implement: 実装する（今までの流れ）・
 * fix: PR の指摘と落ちた検査を直す（外の番で Pullfrog の合否か CI が失敗したとき）。
 * 前からある台帳の行は、implement として読む。
 */
export type Work = "refine" | "implement" | "fix";

/**
 * Routine に頼む仕事。implement: 実装（出し直しも同じ）・refine: Issue のリファインメント（出し直しも同じ）・
 * fix: 指摘と落ちた検査の直し（出し直しも同じ）・rereview: レビューの起こし直し（外の番の期限切れ）。仕事を足すときは、ここと docs/jobs/ に手順のファイルを足す
 */
export type Job = Work | "rereview";

/**
 * 指揮が GitHub に写す・外すラベル（Issue #66 の組。core/labels.ts）。
 * 旧ラベル（refine:auto・status:blocked-question・status:needs-human）は、受け口が新しいラベルとして読む（core/labels.ts の normalizeLabel。付けない）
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
 * 関門で数える Issue の番（core/gate.ts の selectToStart。plan の見直しの答えから作る。core/plan.ts の gateState）。
 * 関門が読むのは issue・turn・waitingSince・passed と work（枠の種類。Issue #204）だけ。ほかの欄は、前の決まり（Issue #154 で
 * 消した）の台帳の形のまま残した埋め草（core/gate.ts の initialState の値）。時刻は UNIX 時刻のミリ秒。
 * waitingSince: 待ちの番になった時刻（待ちの番でなければ null）。待ちの順は、この時刻の古い順（同じなら番号の小さい順）。
 * passed: Approve 待ち（外の番で、PR の頭の commit で両方が通り、Ready にした後。Issue #122）か。Approve 待ちは枠を使わない。
 */
export type IssueState = {
  issue: number;
  turn: Turn;
  deadline: number | null;
  expired: number;
  stalled: number;
  run: number;
  claimed: boolean;
  waitingSince: number | null;
  work: Work;
  fixes: number;
  ciSha: string | null;
  reviewSha: string | null;
  passed: boolean;
  expiredHuman: boolean;
};

/** チェックが付いた PR と、そのチェックの commit（PR の頭と同じと確かめたもの） */
export type PrHead = { pr: number; sha: string };

/**
 * 指揮が受ける出来事（受け口が GitHub の出来事・知らせから作る。core/github.ts の toTurnEvent）。指揮は、出来事を「この Issue を
 * 見直せ」という合図としてだけ使い（type は見直しの記録の cause に残る）、中身で番を変えない。生存の知らせ（heartbeat）の run だけは
 * 回の行に書く。at は出来事の時刻（UNIX 時刻のミリ秒）。
 * check-halted: CI か Pullfrog の合否のチェックが、取り消し（cancelled）か人の承認待ち（action_required）で終わった。
 * pr-closed: PR がマージされずに閉じた。
 * ready-failed: 指揮が頼んだ「PR を Ready にする」書き込みを、受け手があきらめた（sha は頼んだ PR の頭の commit）。
 * hold: 人が人の番のラベル（needs:help）を付けた。待ちの番・まだ取られていない回を、人の番に戻す（ラベルは写さない）。
 * resume: 人が人の番のラベル（needs:answer・needs:help）を外し、もう残っていない。前の仕事の待ちに戻す。
 *   auto: implement:auto があり implement:interactive が無いか・ready: status:ready があるか（どちらも外した後のラベルで読む）。
 * touch: 番に関係のないラベルが付いた・外れた。番の状態は動かさず、見直しの合図にだけ使う（plan の指揮。Issue #188）。
 */
export type TurnEvent =
  | { type: "ready"; at: number }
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
  | { type: "ready-failed"; sha: string; at: number }
  | { type: "blocked"; at: number }
  | { type: "hold"; at: number }
  | { type: "resume"; auto: boolean; ready: boolean; at: number }
  | { type: "merged"; at: number }
  | { type: "closed"; at: number }
  | { type: "touch"; at: number };

/**
 * すること。fire: Routine の起動を頼む・label: GitHub のラベルを写す（付けるのが先、外すのが後）・
 * ready: draft の PR を Ready for Review にする（PR の頭が sha のときだけ。受け手が確かめる）。
 * label の seq は、指揮が Issue ごとに付ける写しの番号（判定の関数は付けない）。受け手は、いちばん新しい写しだけを書く。
 */
export type Action =
  | { type: "fire"; issue: number; run: number; job: Job }
  | { type: "label"; issue: number; add: StatusLabel[]; remove: StatusLabel[]; seq?: number }
  | { type: "ready"; issue: number; pr: number; sha: string }
  /** Issue のステータスを name にする（PLAN_WRITE_STATUS が "1" のときだけ。Issue #136） */
  | { type: "status"; issue: number; name: string };
