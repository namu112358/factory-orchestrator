import type { HoldReason, IssueState } from "./types.ts";

/**
 * 人待ちから戻る出来事（Issue #126）。
 * checks-passed: PR の頭の commit で CI と Pullfrog の合否の両方が通った（係が Approve 待ちに戻す）・
 * resume: 人が人の番のラベル（needs:*）を外した・ready: 人が着手の合図（status:ready と implement:auto）をそろえた・
 * refine: 人が refine を付けた・not-passed: CI か Pullfrog の合否が失敗した・変更を求めるレビューが来た（直しへ）・
 * merged: PR がマージされた（終わり）・pr-reopened: 閉じた PR を人が開き直した（外の番へ）
 */
export type HoldExit =
  | "checks-passed"
  | "resume"
  | "ready"
  | "refine"
  | "not-passed"
  | "merged"
  | "pr-reopened";

/**
 * 人待ちの理由ごとの決め（理由ごとの表の 1 行）。
 * by: だれが人待ちにしたか（system: 係が出した・person: 人が決めた）・
 * exits: 戻る出来事（1 つ以上。test/core/hold.test.ts が、理由ごとに出来事を当てて、本当に人待ちを出ることを確かめる）・
 * to: 戻り先（文書と、docs/holds.md の表）
 */
export type HoldRule = {
  by: "system" | "person";
  exits: readonly [HoldExit, ...HoldExit[]];
  to: string;
};

/** 人が needs:* を外したときの戻り先（PR の今の事実で決める。turn.ts の leaveHuman） */
const BY_PR =
  "PR が開いて頭の commit で両方が通っていれば Approve 待ち・通っていなければ直しの待ち・PR が無ければ実装の待ち（整えの途中なら整えの待ち）";

/**
 * 人待ちの理由ごとの表（Issue #126）。理由を足したら、ここに行を足す（足さなければ型で落ちる）。
 * 係が出した人待ち（by: system）は、PR の頭の commit で両方が通ったら、係が Approve 待ちに戻す（checks-passed）。
 * 人が needs:* を付けた・問いで止まった（answer）ものは、係は戻さない（人が needs:* を外すまで待つ）。
 * 係が出した人待ちに、人が needs:* を付けた・implement:auto を外したときは、人の理由（answer・held・signal）に替える。
 */
export const HOLD_RULES: Readonly<Record<HoldReason, HoldRule>> = {
  signal: {
    by: "person",
    exits: ["ready", "refine"],
    to: "着手の合図で実装の待ち（前の仕事が直しなら直しの待ち）・refine で整えの待ち",
  },
  interactive: {
    by: "person",
    exits: ["ready"],
    to: "implement:interactive を implement:auto に替えると、実装の待ち",
  },
  answer: { by: "person", exits: ["resume"], to: BY_PR },
  held: { by: "person", exits: ["resume"], to: BY_PR },
  expired: { by: "system", exits: ["checks-passed", "resume"], to: `Approve 待ち・${BY_PR}` },
  halted: { by: "system", exits: ["checks-passed", "resume"], to: `Approve 待ち・${BY_PR}` },
  "ready-failed": {
    by: "system",
    exits: ["checks-passed", "resume"],
    to: `Approve 待ち・${BY_PR}`,
  },
  "fire-failed": {
    by: "system",
    exits: ["checks-passed", "resume"],
    to: `Approve 待ち・${BY_PR}`,
  },
  "fix-limit": {
    by: "system",
    exits: ["checks-passed", "resume"],
    to: `Approve 待ち・${BY_PR}`,
  },
  failed: { by: "system", exits: ["checks-passed", "resume"], to: `Approve 待ち・${BY_PR}` },
  "pr-closed": {
    by: "system",
    exits: ["pr-reopened", "resume"],
    to: "PR を開き直すと外の番（レビューと CI を待ち直す）・needs:help を外すと実装の待ち（新しい PR を作る）",
  },
  "human-check": {
    by: "system",
    exits: ["merged", "not-passed", "resume"],
    to: `マージで終わり・失敗か変更を求めるレビューで直し（Approve 待ちと同じ）・${BY_PR}`,
  },
  legacy: { by: "person", exits: ["resume", "ready"], to: BY_PR },
};

/** 人待ちの理由の決め */
export const holdRule = (hold: HoldReason): HoldRule => HOLD_RULES[hold];

/**
 * 人待ちの間も、PR のチェックの成功と失敗を覚えるか（Issue #126）。係が戻す人待ち（returnsOnPass）と、今ある PR の直しの途中
 * （前の仕事が fix）の人待ち。人が止めた人待ちでは覚えるだけで、人が needs:* を外したときに Approve 待ちへ戻すのに使う（R3）。
 * 人が確かめる PR（human-check）は、Pullfrog の合否で入ったので覚えない。前の決まりの直し待ち（期限のある人の番）は除く
 */
export function tracksChecks(state: IssueState): boolean {
  if (state.phase !== "human" || state.deadline !== null || state.hold === "human-check") {
    return false;
  }
  return returnsOnPass(state) || state.work === "fix";
}

/**
 * 係が出した人待ちで、頭の commit で両方が通ったら係が Approve 待ちに戻すものか（Issue #126。前は期限切れだけ）。
 * 前の決まりの直し待ち（期限のある人の番）は除く
 */
export function returnsOnPass(state: IssueState): boolean {
  return (
    state.phase === "human" &&
    state.deadline === null &&
    holdRule(state.hold).exits.includes("checks-passed")
  );
}
