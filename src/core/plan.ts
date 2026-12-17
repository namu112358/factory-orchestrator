/**
 * 「GitHub の今の姿を読んで、次にすることを決める」形の試作（Issue #133）。今の決まり（turn.ts・deadline.ts・run.ts）の隣に置き、
 * 置き換えない。plan は純関数で、台帳（GitHub が知らないことだけ）と今の姿（observe.ts）と今の時刻から、状態の名前・すること・
 * 次に見直す時刻を返す。環境変数も時計も読まない。
 *
 * 決め方（上から順に、最初に当たったもの。場面ごとの枝は持たない）:
 * 1. Issue が閉じている → 終わり（仕事のまとまりを閉じ、着手の合図を外す）。台帳は、最後に閉じた後のものだけを読む。
 * 2. 進行中の回の期限（起動を待つ上限・取るまで・生存）が切れていれば、その回を「期限切れ」「起動の失敗」で終える。
 * 3. implement:interactive がある → 人が進めている（動いている回は、次の生存の知らせで降ろす）。
 * 4. 人待ち: 台帳の人待ちが、理由ごとの述語（UNLOCKS。今の姿で原因が消えたか。時刻は使わない）か、人がラベルを外した
 *    （係が書き終えた後）なら解く。解けなければ人待ち。台帳が人待ちでないのに needs:* があれば、人が止めたとして人待ちにする。
 *    ただし、そのラベルが、最後に終わった回の終わり方が求める人待ちのもの（Routine が自分で付けて止まった）なら、その理由の
 *    人待ちにする（Issue #136）。解いた人待ちの理由のラベルが今の姿に無ければ、外し終えたとして記録する。
 * 5. 進行中の回があれば、その仕事の「中」（実装の回は、PR が開いていれば PR の事実に任せる）。
 * 6. 最後に終わった回の終わり方から、係が出す人待ち（問いで止まった・失敗・期限切れが続いた・起動の失敗）。期限切れが 1 回目なら出し直す。
 * 7. PR の事実（PR を開いた実装の回が、まだ終わりを知らせず生きている間は、その回に任せてレビュー待ち。Issue #136）: 今の PR（このまとまりで最後に PR を作った実装の回に結んだ番号の PR）→ チェックの取り消し・落ちた
 *    か土台と衝突したかマージの列のテストで落ちて外れた（直しの上限。衝突は Issue #237・列は Issue #270）・通った（開き直した後に頭の commit が替わっていなければ人待ち。Issue #225）・まだ。マージされずに閉じた → 人待ち。マージされて Issue が開いたまま → 仕事のまとまりを終える
 *    （人が進めている。status:ready を外し、外れたのを見てから台帳のまとまりを閉じる。Issue は閉じない。Issue #147）。
 *    作ったと終えた PR がまだ見えない → 外の番の期限まで待ち、過ぎたら人待ち。係の回が無いのに開いた PR → 人が進めている。
 * 8. 次の仕事: 合図（今の姿のラベルだけ。refine → リファインメントの待ち、status:ready と implement:auto → 実装の待ち）と、
 *    最後に終わった回の仕事と終わり方（リファインメントが終わっていなければ、リファインメントの待ち）。係が着手した後で合図が
 *    足りなければ人待ち（足りないものを 1 回だけ知らせる）。どれも無ければ人が進めている。
 *
 * 整えの回が終わった直後は、係が 1 度だけ書くラベル（status:ready と進め方。options.adding）を、今の姿に付いたものとして決める
 * （書き終える前の見直しでも、整えの後の待ちに進む。書くことの差分は、本当の今の姿と比べる。Issue #353）。
 *
 * 理由のラベルを書かない人待ちと人が進めているは、このまとまりに係の回があれば、係が書いた status:in-progress を外す（Issue #147）。
 * 係が出す人待ちは、同じ理由・回・頭の commit で人が解いたものを、出し直さない。原因がもう今の姿に無ければ出さない。
 * 同じ頭の commit に、直しを 2 度頼まない（回の行の頭の commit で見分ける）。GitHub の時刻と係の時計は比べない
 * （例外は、開き直した PR の見分け。pullPhase。Issue #225）。
 */
import { initialState, selectToStart, type Owners } from "./gate.ts";
import { type LabelFlags, labelFlags } from "./labels.ts";
import {
  DEFAULT_STATUS_NAMES,
  LABEL_SINK,
  type Phase,
  type Sink,
  type Stake,
  type StatusNames,
  type WaitKind,
  type Write,
  writesOf,
} from "./label-of.ts";
import type { Check, Observed, ObservedPull } from "./observe.ts";
import type { Limits } from "./ports.ts";
import type { DoneOutcome } from "./run.ts";
import {
  AI_DEADLINE_MS,
  MAX_EXPIRED,
  MAX_FIRE_WAIT_MS,
  MAX_FIXES,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
} from "./rules.ts";
import type { IssueState, Job, Turn, Work } from "./types.ts";

/**
 * 回の終わり方（Routine の終わり方と、係が決める期限切れ・起動の失敗・止めた）。stopped: 人が止めた（needs:* を付けた・引き取った・
 * Issue を閉じた）ので、係が降ろした。期限切れに数えず、出し直さない
 */
export type RunEnd = DoneOutcome | "expired" | "fire-failed" | "stopped";

/**
 * 台帳の回の行（時刻はどれも係の時計）。requestedAt: 頼んだ・firedAt: 起動した（`/fire` が受けた）・claimedAt: 取った・
 * aliveAt: 最後の生存・end・endedAt: 終わり方と時刻（まだなら null）。pr・sha: 頼んだときの PR と頭の commit（無ければ null。
 * 直しの回数を今の PR について数え、同じ頭に直しを 2 度頼まない）。madePr: PR を作って終えた実装の回が作った PR の番号
 * （/done が渡す。渡されなければ、係がその後に最初に見た開いた PR を結ぶ。まだなら null）。「今の PR」は、これで決める
 */
export type RunRow = {
  run: number;
  job: Job;
  owner: string | null;
  pr: number | null;
  sha: string | null;
  requestedAt: number;
  firedAt: number | null;
  claimedAt: number | null;
  aliveAt: number | null;
  end: RunEnd | null;
  endedAt: number | null;
  madePr: number | null;
};

/**
 * 人待ちの理由（台帳に持つ）。answer: Routine が問いで止まった・routine-failed: Routine の失敗・expired: 期限切れが続いた・
 * fire-failed: 起動の失敗・check-halted: チェックの取り消し・承認待ち・fix-limit: 直しの上限・ready-failed: Ready の失敗・
 * pr-closed: 係の PR がマージされずに閉じた・human: 人が止めた（人が needs:* を付けた）・
 * missing: 係が着手した後で、続けるのに要る合図が足りない・pr-missing: 実装の回が PR を作ったと終えたのに、外の番の期限
 * （OUTSIDE_DEADLINE_MS）を過ぎても、その PR が見えない・reopened: 人が閉じて開き直した係の PR が、チェックが通っているのに、
 * 開き直した後に頭の commit が替わっていない（Mergify は新しい commit が積まれるまでマージの列に入れ直さない。Issue #225）・
 * pr-merged: 係の回が作った PR がマージされたが、Issue が開いたまま（PR の本文が Refs など。係は Issue を閉じず、知らせるだけ。
 * Issue #310）
 */
export const WAIT_REASONS = [
  "answer",
  "routine-failed",
  "expired",
  "fire-failed",
  "check-halted",
  "fix-limit",
  "ready-failed",
  "pr-closed",
  "human",
  "missing",
  "pr-missing",
  "reopened",
  "pr-merged",
] as const;

/** 人待ちの理由の型（WAIT_REASONS から導く。人が何をするかの手引きは docs/human-wait.md） */
export type WaitReason = (typeof WAIT_REASONS)[number];

/**
 * 台帳の人待ちの行（時刻はどれも係の時計）。since: 入った時刻・labelWrittenAt: 係がラベルを書き終えた時刻（人が止めた・
 * 足りないもののときは入った時刻）・releasedAt: 解いた時刻（まだなら null。解いた行も残す）・labelClearedAt: 解いた後に、
 * 係が理由のラベルを外し終えた時刻（まだなら null。外し終えるまでは、残ったラベルを係のものとして読む）・run・sha: 入ったときの回と
 * PR の頭の commit（無ければ null。同じ原因で出し直さない・頭が替わったら解く）・toldAt: 足りないものを知らせた時刻
 */
export type WaitRow = {
  reason: WaitReason;
  since: number;
  labelWrittenAt: number | null;
  releasedAt: number | null;
  labelClearedAt: number | null;
  run: number | null;
  sha: string | null;
  toldAt: number | null;
};

/** 台帳の頭の commit の行: 係がその PR の頭の commit を最初に見た時刻（係の時計） */
export type HeadRow = { pr: number; sha: string; firstSeenAt: number };

/**
 * 台帳（GitHub が知らないことだけ）。closedAt: 係が Issue が閉じたのを見た最後の時刻（仕事のまとまりの終わり。無ければ null）。
 * 通った commit・Approve 待ちの印・前の仕事・期限・PR とラベルの写しは持たない
 */
export type Ledger = {
  issue: number;
  runs: readonly RunRow[];
  waits: readonly WaitRow[];
  heads: readonly HeadRow[];
  closedAt: number | null;
};

/** 人待ちの、書き先に出す理由（人が止めた・足りないものは、人が付けたものに触らない） */
const WAIT_KIND: Readonly<Record<WaitReason, WaitKind | null>> = {
  answer: "answer",
  "routine-failed": "help",
  expired: "help",
  "fire-failed": "help",
  "check-halted": "help",
  "fix-limit": "help",
  "ready-failed": "help",
  "pr-closed": "help",
  human: null,
  missing: null,
  "pr-missing": "help",
  reopened: "help",
  "pr-merged": "help",
};

/** 人待ちの原因を見る今の姿 */
type Now = { pull: ObservedPull | null; flags: LabelFlags };

/**
 * 通った: 頭の commit で CI と Pullfrog の合否が通り、変更を求めるレビューが無く、土台と衝突していない（Issue #237）。
 * マージの列のテストで落ちて外れた頭は、通ったと読まない（Issue #270）
 */
const passed = (pull: ObservedPull | null): boolean =>
  pull !== null &&
  pull.ci.state === "success" &&
  pull.review.state === "success" &&
  pull.changesRequestedAt === null &&
  !pull.conflict &&
  !pull.queueFailed;
const headChanged = (row: { sha: string | null }, pull: ObservedPull | null): boolean =>
  row.sha !== null && pull !== null && pull.headSha !== row.sha;
const signalled = (f: LabelFlags): boolean => f.refine || (f.ready && f.auto);
const halted = (c: Check): boolean => c.state === "cancelled" || c.state === "action_required";
/**
 * 直しが要る: チェックが落ちた・変更を求めるレビューがある・土台と衝突した（衝突は、チェックが通ったか CI のチェックが無いときだけ
 * 読む。Issue #237）・マージの列のテストで落ちて外れた（列のチェックの題。Issue #270）
 */
const failed = (pull: ObservedPull): boolean =>
  pull.ci.state === "failure" ||
  pull.review.state === "failure" ||
  pull.changesRequestedAt !== null ||
  pull.conflict ||
  pull.queueFailed;

/**
 * 理由ごとの「原因が今の姿から消えたか」（係が人がラベルを外さなくても解く条件）。時刻は使わない。null は係が解かない
 * （人がラベルを外すまで待つ）
 */
const UNLOCKS: Readonly<Record<WaitReason, ((row: WaitRow, now: Now) => boolean) | null>> = {
  expired: (_, n) => passed(n.pull),
  "fire-failed": (_, n) => passed(n.pull),
  "routine-failed": (_, n) => passed(n.pull),
  "check-halted": (_, n) => passed(n.pull),
  "fix-limit": (row, n) => passed(n.pull) || headChanged(row, n.pull),
  "ready-failed": (row, n) => n.pull === null || !n.pull.draft || headChanged(row, n.pull),
  "pr-closed": (_, n) => n.pull !== null,
  missing: (_, n) => signalled(n.flags),
  "pr-missing": (_, n) => n.pull !== null,
  // 頭の commit が替わった（Mergify が列に入れ直す）・PR が開いていない・直しが要る（failed）・チェックが止まった（halted）。
  // pending では解かない: 開き直すと CI が同じ頭で走り直すので、pending で解くと、通った後に同じ頭では出し直されず、
  // 黙って Approve 待ちで止まる
  reopened: (row, n) =>
    n.pull === null ||
    headChanged(row, n.pull) ||
    failed(n.pull) ||
    halted(n.pull.ci) ||
    halted(n.pull.review),
  // 受入条件を満たしたかは係には分からないので、係は解かない（人が Issue を閉じるか、needs:help を外すまで待つ。Issue #310）
  "pr-merged": null,
  answer: null,
  human: null,
};

/** 係が自分で解く理由か（原因が今の姿から消えたら解く）。偽なら、人がラベルを外すまで待つ */
export const selfUnlocks = (reason: WaitReason): boolean => UNLOCKS[reason] !== null;

/** 人待ちの理由の書き先のラベルの種類（answer → needs:answer・help → needs:help・null → 係はラベルを書かない） */
export const waitKindOf = (reason: WaitReason): WaitKind | null => WAIT_KIND[reason];

/** 人がラベルを外して解ける理由（足りないものは、合図がそろうまで解かない） */
const humanReleasable = (reason: WaitReason): boolean => reason !== "missing";

/**
 * 係がすること（台帳に書くものと、GitHub に書くもの）。
 * fire: Routine の起動を頼む（台帳に回の行を作る）・end-run: 回を期限切れ・起動の失敗で終える（台帳）・
 * stop-run: 動いている回を、次の生存の知らせで降ろす（台帳の回を「止めた」で終え、生存の返事で伝える）・
 * bind-pr: PR を作って終えた回に、作った PR の番号を結ぶ（/done が渡さなかったとき。台帳）・
 * wait: 人待ちに入る（台帳）・unwait: 人待ちを解く（台帳。labelCleared: 理由のラベルがもう無い）・
 * label-cleared: 解いた人待ち（入った時刻 since）の理由のラベルが、今の姿にもう無い（外し終えた。台帳）・see-head: PR の頭の commit を初めて見た（台帳）・
 * close: 仕事のまとまりを閉じる（台帳）・ready: PR を Ready にする・tell: 足りないものを知らせる（1 回だけ）・
 * labels・status・field: GitHub に書く差分（label-of.ts）
 */
export type PlanAction =
  | { type: "fire"; issue: number; run: number; job: Job; pr: number | null; sha: string | null }
  | {
      type: "end-run";
      issue: number;
      run: number;
      end: "expired" | "fire-failed" | "stopped";
      at: number;
    }
  | { type: "bind-pr"; issue: number; run: number; pr: number }
  | { type: "stop-run"; issue: number; run: number }
  | {
      type: "wait";
      issue: number;
      reason: WaitReason;
      labelWritten: boolean;
      run: number | null;
      sha: string | null;
    }
  | { type: "unwait"; issue: number; labelCleared: boolean }
  | { type: "label-cleared"; issue: number; since: number }
  | { type: "see-head"; issue: number; pr: number; sha: string }
  | { type: "close"; issue: number }
  | { type: "ready"; issue: number; pr: number; sha: string }
  | { type: "tell"; issue: number; missing: string[] }
  | Write;

/**
 * plan の答え。phase: 状態の名前・wait: 人待ちの理由（人待ちでなければ null）・
 * job: 待ち（関門の前）で、通ったら起動する仕事（待ちでなければ null）・nextAt: 次に見直す時刻（期限が無ければ null）
 */
export type Plan = {
  issue: number;
  phase: Phase;
  wait: WaitReason | null;
  job: Job | null;
  actions: PlanAction[];
  nextAt: number | null;
};

/**
 * plan の設定。room: 関門に空きがあるか（待ちなら起動する）・sink: 人待ちの理由と進め方の書き先・statusNames: ステータスの名前・
 * adding: 係がこの見直しで書き足すラベル（整えの回の終わりの status:ready と進め方。付いたものとして決める。Issue #147・#353）
 */
export type PlanOptions = {
  room?: boolean;
  sink?: Sink;
  statusNames?: StatusNames;
  adding?: readonly string[];
};

/** 導いた状態（書くことを決める前） */
type Derived = {
  phase: Phase;
  wait: WaitReason | null;
  job: Job | null;
  /** 関門を通さずに起動する仕事（出し直し・起こし直し。枠はもう使っている） */
  reissue: Job | null;
  ledger: PlanAction[];
  nextAt: number | null;
  /** この仕事のまとまりと係の回のかかわり（labelOf。係の回が作業中に書いた status:in-progress を外すか） */
  stake: Stake;
};
type Partial_ = Partial<Derived> & { phase: Phase };

const max = (...xs: (number | null | undefined)[]): number | null => {
  const ns = xs.filter((x): x is number => typeof x === "number");
  return ns.length === 0 ? null : Math.max(...ns);
};

/** 回の期限（起動を待つ上限・取るまで・生存）と、過ぎたときの終わり方 */
function runDeadline(run: RunRow): { at: number; end: "expired" | "fire-failed" } {
  if (run.firedAt === null) return { at: run.requestedAt + MAX_FIRE_WAIT_MS, end: "fire-failed" };
  if (run.claimedAt === null) return { at: run.firedAt + START_DEADLINE_MS, end: "expired" };
  return {
    at: (max(run.claimedAt, run.aliveAt) ?? run.claimedAt) + AI_DEADLINE_MS,
    end: "expired",
  };
}

/** 終わりに続いた期限切れの回の数（後ろから数える。起こし直しは数えない） */
function expiredTail(runs: readonly RunRow[]): number {
  let n = 0;
  for (const run of runs.toReversed()) {
    if (run.job === "rereview") continue;
    if (run.end !== "expired") break;
    n++;
  }
  return n;
}

/** 回の終わり方から、係が出す人待ちの理由 */
const WAIT_OF_END: Partial<Record<RunEnd, WaitReason>> = {
  blocked: "answer",
  failed: "routine-failed",
  "fire-failed": "fire-failed",
};

const phaseOfJob: Readonly<Record<Job, Phase>> = {
  refine: "refining",
  implement: "implementing",
  fix: "fixing",
  rereview: "review-wait",
};

/** 状態を導く（書くことは決めない） */
function derive(ledger: Ledger, obs: Observed, now: number): Derived {
  const issue = obs.issue;
  const acts: PlanAction[] = [];
  const result = (d: Partial_): Derived => ({
    wait: null,
    job: null,
    reissue: null,
    nextAt: null,
    stake: runs.length > 0 ? "ran" : "none",
    ...d,
    ledger: [...acts, ...(d.ledger ?? [])],
  });
  // 最後に閉じた後のものだけ（開き直しは、新しい仕事のまとまり）
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  const runs = ledger.runs
    .filter((r) => r.requestedAt > opened)
    .toSorted((a, b) => a.run - b.run)
    .map((r) => ({ ...r }));
  const waits = ledger.waits.filter((w) => w.since > opened).toSorted((a, b) => a.since - b.since);
  const heads = ledger.heads.filter((h) => h.firstSeenAt > opened);
  const current = waits.findLast((w) => w.releasedAt === null) ?? null;
  const f = labelFlags(obs.labels);
  const mine = runs.some((r) => r.job === "implement");

  // 今の PR: このまとまりで最後に PR を作った実装の回の PR（回に結んだ番号で決める）。まだ結んでいなければ、開いた PR を結ぶ。
  // PR を作った回が無ければ、係の実装の回があるときの開いた PR（回が PR を作って、まだ終わりを知らせていない）
  const made = runs.filter((r) => r.job === "implement" && r.end === "pr-created");
  const lastMade = made.at(-1) ?? null;
  let pull: ObservedPull | null = null;
  if (obs.pull !== null) {
    const p = obs.pull;
    if (lastMade !== null) {
      const boundElsewhere = made.some((r) => r !== lastMade && r.madePr === p.number);
      if (lastMade.madePr === p.number) pull = p;
      else if (lastMade.madePr === null && p.state === "open" && !boundElsewhere) {
        pull = p;
        acts.push({ type: "bind-pr", issue, run: lastMade.run, pr: p.number });
      }
    } else if (p.state === "open" && mine) {
      pull = p;
    }
  }
  const openPull = pull?.state === "open" ? pull : null;

  // 2. 進行中の回の期限
  const handedOver = (r: RunRow) => r.job === "implement" && openPull !== null;
  // PR を開いた実装の回が、まだ終わりを知らせず生きている間（取った・最後の生存から AI_DEADLINE_MS）は、PR をその回に任せる
  // （直しも Ready もしない。黙ったら PR の事実で決める）
  const lastRow = runs.at(-1) ?? null;
  const holdingDue =
    lastRow !== null && lastRow.end === null && handedOver(lastRow)
      ? (max(lastRow.claimedAt, lastRow.aliveAt) ?? lastRow.requestedAt) + AI_DEADLINE_MS
      : null;
  const holding = holdingDue !== null && now < holdingDue;
  let active = runs.at(-1) ?? null;
  if (active !== null && (active.end !== null || active.job === "rereview" || handedOver(active))) {
    active = null;
  }
  let runNextAt: number | null = null;
  if (active !== null) {
    const due = runDeadline(active);
    if (now >= due.at) {
      active.end = due.end;
      active.endedAt = due.at;
      acts.push({ type: "end-run", issue, run: active.run, end: due.end, at: due.at });
      active = null;
    } else {
      runNextAt = due.at;
    }
  }
  /**
   * 人が止めたときに、動いている回を「止めた」で終え、次の生存の知らせで降ろす（終えたので 1 度だけ）。PR を開いて /done の前の
   * 実装の回（PR をその回に任せている）も降ろす
   */
  const stop = (): PlanAction[] => {
    const target =
      active ?? (lastRow !== null && lastRow.end === null && handedOver(lastRow) ? lastRow : null);
    if (target === null) return [];
    const run = target.run;
    target.end = "stopped";
    active = null;
    runNextAt = null;
    return [
      { type: "end-run", issue, run, end: "stopped", at: now },
      { type: "stop-run", issue, run },
    ];
  };

  // 1. 終わり
  if (!obs.open) {
    acts.push(...stop());
    if (current !== null) acts.push({ type: "unwait", issue, labelCleared: false });
    if (runs.length > 0 || waits.length > 0) acts.push({ type: "close", issue });
    return result({ phase: "done" });
  }
  const view: Now = { pull: openPull, flags: f };
  const head = openPull?.headSha ?? null;
  const seen =
    openPull === null
      ? null
      : (heads.find((h) => h.pr === openPull.number && h.sha === openPull.headSha) ?? null);
  if (openPull !== null && seen === null) {
    acts.push({ type: "see-head", issue, pr: openPull.number, sha: openPull.headSha });
  }
  const headSeenAt = seen?.firstSeenAt ?? now;

  // 3. 人が引き取った
  if (f.interactive) return result({ phase: "human-driven", ledger: stop() });

  // 4. 人待ち。解いた後に係がまだ外し終えていない理由のラベルは、係のものとして読む（人が止めたと読まない）。
  // 今の姿にもう無ければ、外し終えたとして記録する（係の写しが捨てられても、後で人が付けたラベルを係のものと読まない）
  const present = (kind: WaitKind | null) =>
    kind !== null && (kind === "answer" ? f.answer : f.help);
  const clearing = new Set<WaitKind | null>();
  for (const w of waits) {
    if (w.releasedAt === null || w.labelClearedAt !== null) continue;
    if (present(WAIT_KIND[w.reason])) clearing.add(WAIT_KIND[w.reason]);
    else acts.push({ type: "label-cleared", issue, since: w.since });
  }
  const held = (f.answer && !clearing.has("answer")) || (f.help && !clearing.has("help"));
  let releasedNow = false;
  if (current !== null) {
    const unlock = UNLOCKS[current.reason];
    const causeGone = unlock !== null && unlock(current, view);
    const humanReleased =
      humanReleasable(current.reason) && !f.answer && !f.help && current.labelWrittenAt !== null;
    if (!causeGone && !humanReleased) {
      const stopped = stop();
      return result({
        phase: "human-wait",
        wait: current.reason,
        nextAt: runNextAt,
        ledger: stopped,
        // マージ済みの人待ちの間も、status:ready・status:in-progress を外したままにする（Issue #310）
        ...(current.reason === "pr-merged" ? { stake: "merged" as const } : {}),
      });
    }
    // 理由のラベルがもう無ければ、外し終えたとして記録する（あれば、係が外し終えた時刻を後で書く）
    const kind = WAIT_KIND[current.reason];
    const labelCleared = kind === null || !(kind === "answer" ? f.answer : f.help);
    acts.push({ type: "unwait", issue, labelCleared });
    releasedNow = true;
  } else if (held) {
    // 理由のラベルが、最後に終わった回の終わり方が求める人待ちのもの（Routine が自分で付けて止まった）なら、その理由の人待ち
    // として記録する（ラベルは書き終えたもの。人が外したら答えたと読んで解く）。同じ理由・回・頭で解いたものは、人が止めたと読む
    const ended = runs.at(-1) ?? null;
    const endReason = ended?.end ? WAIT_OF_END[ended.end] : undefined;
    if (
      ended !== null &&
      endReason !== undefined &&
      present(WAIT_KIND[endReason]) &&
      !waits.some(
        (w) =>
          w.reason === endReason &&
          w.run === ended.run &&
          w.sha === ended.sha &&
          w.releasedAt !== null,
      )
    ) {
      return result({
        phase: "human-wait",
        wait: endReason,
        ledger: [
          {
            type: "wait",
            issue,
            reason: endReason,
            labelWritten: true,
            run: ended.run,
            sha: ended.sha,
          },
        ],
      });
    }
    return result({
      phase: "human-wait",
      wait: "human",
      ledger: [
        { type: "wait", issue, reason: "human", labelWritten: true, run: null, sha: head },
        ...stop(),
      ],
    });
  }
  /**
   * 係が出す人待ち。原因が今の姿にもう無い・同じ理由と回と頭の commit で人が解いた（今解いたものを含む）なら出さない
   */
  const raise = (reason: WaitReason, run: number | null, sha: string | null): Partial_ | null => {
    const row: WaitRow = {
      reason,
      since: now,
      labelWrittenAt: null,
      releasedAt: null,
      labelClearedAt: null,
      run,
      sha,
      toldAt: null,
    };
    if (UNLOCKS[reason]?.(row, view)) return null;
    const same = (w: WaitRow) => w.reason === reason && w.run === run && w.sha === sha;
    if (waits.some((w) => same(w) && (w.releasedAt !== null || (releasedNow && w === current)))) {
      return null;
    }
    return {
      phase: "human-wait",
      wait: reason,
      nextAt: runNextAt,
      // 理由のラベルがもう付いていれば（Routine が先に付けた）、書き終えたものとする（係は書かないので、書き終えた時刻が来ない）
      ledger: [
        {
          type: "wait",
          issue,
          reason,
          // 外す途中（前の人待ちの消し残し）のラベルは、新しい人待ちの書き終えに数えない
          labelWritten:
            reason === "missing" ||
            (present(WAIT_KIND[reason]) && !clearing.has(WAIT_KIND[reason])),
          run,
          sha,
        },
      ],
    };
  };

  /**
   * 係の PR がマージされずに閉じた人待ち（「6.」の期限切れの出し直しと「7. PR の事実」から呼ぶ。Issue #215）。
   * 閉じていない・人がもう解いた同じ人待ちなら null
   */
  const closedPullWait = (): Partial_ | null =>
    pull?.state === "closed" ? raise("pr-closed", null, pull.headSha) : null;

  // 5. 進行中の回
  if (active !== null) return result({ phase: phaseOfJob[active.job], nextAt: runNextAt });

  // 6. 最後に終わった回の終わり方（止めた回は、期限切れに数えず、出し直さない。人が解いたら、合図と関門で決める）
  const work = runs.filter((r) => r.job !== "rereview");
  const last = work.at(-1) ?? null;
  const lastAny = runs.at(-1) ?? null;
  // 起こし直しの回が問いで止まった・失敗したときも、ほかの仕事と同じに人待ちにする
  if (lastAny !== null && lastAny.job === "rereview" && lastAny.end !== null) {
    const reason = WAIT_OF_END[lastAny.end];
    const waited = reason === undefined ? null : raise(reason, lastAny.run, lastAny.sha);
    if (waited) return result(waited);
  }
  if (last !== null && last.end !== null) {
    if (last.end === "expired") {
      if (expiredTail(runs) < MAX_EXPIRED) {
        // 係の PR がもう閉じていれば、閉じた PR に向けて出し直さない（Issue #215）。人が解いた後は「7.」へ進む
        if (pull?.state === "closed") {
          const closed = closedPullWait();
          if (closed) return result(closed);
        } else {
          return result({
            phase: phaseOfJob[last.job],
            reissue: last.job,
            nextAt: now + START_DEADLINE_MS,
          });
        }
      } else {
        const waited = raise("expired", last.run, last.sha);
        if (waited) return result(waited);
      }
    }
    const reason = WAIT_OF_END[last.end];
    if (reason !== undefined) {
      const waited = raise(reason, last.run, last.sha);
      if (waited) return result(waited);
    }
  }

  // 7. PR の事実
  if (obs.pull?.state === "open" && !mine) return result({ phase: "human-driven" });
  if (openPull !== null && holding) return result({ phase: "review-wait", nextAt: holdingDue });
  if (openPull !== null) return result(pullPhase(runs, waits, openPull, headSeenAt, now, raise));
  if (pull !== null) {
    // 係の回が作った PR がマージされ、Issue が開いたまま（PR の本文が Refs など）: 仕事のまとまりを終える（Issue #147）。
    // 起動はしない。status:ready と status:in-progress を外し、status:ready が今の姿から外れたのを見てから、台帳のまとまりを
    // 閉じる（外れる前に閉じると、残った合図を新しいまとまりの着手の合図と読んでしまう）。係が外し終えたときは、写しを書き終えた
    // ところで閉じる（plan-ledger.ts の readyCleared。外し終えた後に人が付け直した合図は、新しいまとまりとして始める。Issue #155）
    // 先に人待ち pr-merged に入れて人に知らせる（台帳のまとまりは閉じない。stake merged で status:ready・status:in-progress を
    // 外す）。人が needs:help を外して解いた後は、同じ回・頭では出し直さず、下の終わり方へ進む（Issue #310）
    if (pull.state === "merged") {
      const waited = raise("pr-merged", lastMade?.run ?? null, pull.headSha);
      if (waited) return result({ ...waited, stake: "merged" });
      return result({
        phase: "human-driven",
        stake: "merged",
        ledger: f.ready ? [] : [{ type: "close", issue }],
      });
    }
    const waited = closedPullWait();
    if (waited) return result(waited);
  }
  // 最後に PR を作った回の PR が、まだ見えない（結んだ番号の PR が無い・まだ結べる開いた PR が無い）: 外の番の期限まで待ち、
  // 過ぎたら人待ち
  if (lastMade !== null && pull === null && lastMade.endedAt !== null) {
    const due = lastMade.endedAt + OUTSIDE_DEADLINE_MS;
    if (now < due) return result({ phase: "review-wait", nextAt: due });
    const waited = raise("pr-missing", lastMade.run, null);
    if (waited) return result(waited);
  }

  // 8. 次の仕事
  if (f.refine) return result({ phase: "refine-wait", job: "refine" });
  if (f.ready && f.auto) return result({ phase: "implement-wait", job: "implement" });
  const refining = last?.job === "refine" && last.end !== "refined";
  if (refining && last.end !== "refined-interactive") {
    return result({ phase: "refine-wait", job: "refine" });
  }
  if (last?.end === "refined-interactive") return result({ phase: "human-driven" });
  if (work.length > 0) {
    const waited = raise("missing", last?.run ?? null, null);
    if (waited) return result(waited);
  }
  return result({ phase: "human-driven" });
}

/** 開いた係の PR の事実から、状態を導く */
function pullPhase(
  runs: readonly RunRow[],
  waits: readonly WaitRow[],
  pull: ObservedPull,
  headSeenAt: number,
  now: number,
  raise: (reason: WaitReason, run: number | null, sha: string | null) => Partial_ | null,
): Partial_ {
  const head = pull.headSha;
  if (halted(pull.ci) || halted(pull.review)) {
    const waited = raise("check-halted", null, head);
    if (waited) return waited;
  }
  // 人が止めた直しは、頼んだことにも直しの回数にも数えない（人が解いたら、同じ頭でも直しを頼み直す）
  const fixes = runs.filter((r) => r.job === "fix" && r.pr === pull.number && r.end !== "stopped");
  if (failed(pull) && !fixes.some((r) => r.sha === head)) {
    // 期限切れ・起動の失敗で出し直した直しは数えない（直しを終えた回だけを数える）
    const counted = fixes.filter((r) => r.end !== "expired" && r.end !== "fire-failed").length;
    if (counted >= MAX_FIXES) {
      const waited = raise("fix-limit", null, head);
      if (waited) return waited;
    }
    return { phase: "fix-wait", job: "fix" };
  }
  if (passed(pull)) {
    // 人が閉じて開き直した PR は、新しい commit が積まれるまで Mergify の列に戻らない。開き直した後に頭の commit が替わって
    // いなければ、Approve 待ちにせず人待ちにする（Issue #225）。headSeenAt は係の時計、reopenedAt は GitHub の時刻なので、
    // ここだけは 2 つの時計を比べる（ずれは秒の単位。開き直しの前後に頭を替えた直後だけ、見分けを誤りうる）
    if (pull.reopenedAt !== null && headSeenAt <= pull.reopenedAt) {
      const waited = raise("reopened", null, head);
      if (waited) return waited;
    }
    return { phase: "approve-wait" };
  }
  // レビュー待ち: 今の頭の commit で、動かないまま OUTSIDE_DEADLINE_MS が過ぎたら、レビューを起こし直す（2 回めは人待ち）
  const onHead = runs.filter((r) => r.sha === head);
  const lastMove =
    max(
      headSeenAt,
      ...onHead.flatMap((r) => [r.requestedAt, r.claimedAt, r.endedAt]),
      ...waits.map((w) => w.releasedAt),
    ) ?? now;
  const due = lastMove + OUTSIDE_DEADLINE_MS;
  if (now < due) return { phase: "review-wait", nextAt: due };
  const rereviews = onHead.filter((r) => r.job === "rereview").length;
  if (rereviews + 1 >= MAX_EXPIRED || pull.review.state === "success") {
    return raise("expired", null, head) ?? { phase: "review-wait" };
  }
  return { phase: "review-wait", reissue: "rereview", nextAt: now + OUTSIDE_DEADLINE_MS };
}

/** 次の回の番号 */
const nextRun = (ledger: Ledger): number => (max(...ledger.runs.map((r) => r.run)) ?? 0) + 1;

/** 係が続けるのに足りない、人が付けるラベル */
function missingOf(f: LabelFlags): string[] {
  return [...(f.ready ? [] : ["status:ready"]), ...(f.auto ? [] : ["implement:auto"])];
}

/**
 * 1 つの Issue を決める（plan）。台帳・今の姿・今の時刻から、状態の名前・すること・次に見直す時刻を返す。
 * 待ち（関門の前）は、room が true なら起動する（関門をまたいで数えるのは planAll）。
 * 書くことは、今の姿との差分だけ（label-of.ts）
 */
export function plan(ledger: Ledger, obs: Observed, now: number, options: PlanOptions = {}): Plan {
  const sink = options.sink ?? LABEL_SINK;
  // 係がこの見直しで書き足すラベルは、付いたものとして決める（書くことの差分は、本当の今の姿 obs と比べる。Issue #353）
  const adding = (options.adding ?? []).filter((l) => !obs.labels.includes(l));
  const seen: Observed = adding.length === 0 ? obs : { ...obs, labels: [...obs.labels, ...adding] };
  const d = derive(ledger, seen, now);
  const actions: PlanAction[] = [...d.ledger];
  const fire = d.reissue ?? (options.room !== false ? d.job : null);
  if (fire !== null) {
    const pull = obs.pull?.state === "open" ? obs.pull : null;
    const onPull = fire === "fix" || fire === "rereview";
    actions.push({
      type: "fire",
      issue: obs.issue,
      run: nextRun(ledger),
      job: fire,
      pr: onPull ? (pull?.number ?? null) : null,
      sha: pull?.headSha ?? null,
    });
  }
  if (d.phase === "approve-wait" && obs.pull?.draft) {
    actions.push({ type: "ready", issue: obs.issue, pr: obs.pull.number, sha: obs.pull.headSha });
  }
  // 足りないものは、人待ちに入るときに 1 回だけ知らせる
  if (actions.some((a) => a.type === "wait" && a.reason === "missing")) {
    // 係がこの見直しで書き足すラベルは、足りないものに数えない
    actions.push({ type: "tell", issue: obs.issue, missing: missingOf(labelFlags(seen.labels)) });
  }
  const wait = d.wait === null ? null : WAIT_KIND[d.wait];
  actions.push(
    ...writesOf(
      { phase: d.phase, wait, mode: null, stake: d.stake },
      obs,
      sink,
      options.statusNames ?? DEFAULT_STATUS_NAMES,
    ),
  );
  return { issue: obs.issue, phase: d.phase, wait: d.wait, job: d.job, actions, nextAt: d.nextAt };
}

/**
 * 関門の枠の種類を決める仕事（Issue #204）。待ちの仕事か動いている仕事が refine ならリファインメント、ほかは実装
 * （直し・見直し・レビュー待ちは実装の枠）
 */
export function gateWork(p: { phase: string | null; job: Job | null }): Work {
  if (p.job === "refine" || p.phase === "refining") return "refine";
  return p.job === "fix" || p.job === "rereview" || p.phase === "fixing" ? "fix" : "implement";
}

/** 関門に渡す、導いた状態の形（gate.ts は今の決まりの IssueState で数える） */
export function gateState(p: Plan, ledger: Ledger): IssueState {
  const turn: Turn =
    p.phase === "done"
      ? "done"
      : p.job !== null
        ? "waiting"
        : p.phase === "refining" || p.phase === "implementing" || p.phase === "fixing"
          ? "ai"
          : p.phase === "review-wait" || p.phase === "approve-wait"
            ? "outside"
            : "human";
  // 待ちの順は、台帳のいちばん新しい時刻（回が終わった・人待ちを解いた）。無ければ 0（番号の小さい順）
  const since =
    max(...ledger.runs.map((r) => r.endedAt), ...ledger.waits.map((w) => w.releasedAt)) ?? 0;
  return {
    ...initialState(p.issue),
    turn,
    waitingSince: turn === "waiting" ? since : null,
    work: gateWork(p),
    passed: p.phase === "approve-wait",
  };
}

/**
 * 開いている Issue をまとめて決める。関門（gate.ts の selectToStart。人ごとの上限と全体の上限）を、導いた状態から回す。
 * 作業中に数えるのは、リファインメント中・実装中・直し中と、Approve 待ちでない PR（レビュー待ち）。
 * 直しの待ちは、関門の候補にはするが、作業中には数えない（数えると、自分の枠で自分が止まる）
 */
export function planAll(
  items: readonly { ledger: Ledger; observed: Observed }[],
  now: number,
  owners?: Owners,
  limits?: Limits,
  options: Omit<PlanOptions, "room"> = {},
): Plan[] {
  const first = items.map((i) => plan(i.ledger, i.observed, now, { ...options, room: false }));
  const states = first.map((p, k) => gateState(p, items[k].ledger));
  const chosen = new Set(selectToStart(states, owners, limits));
  return items.map((i, k) =>
    chosen.has(i.observed.issue)
      ? plan(i.ledger, i.observed, now, { ...options, room: true })
      : first[k],
  );
}
