/**
 * 出来事を順に当てて plan を呼び、「黙って止まらない」ための約束を 1 歩ごとに確かめる部品。
 * 台帳は本物の applyPlan と、回・ラベルの出来事の関数で書き換える（書き写しだと、本物とのずれの分だけ見逃す）。
 * 出来事は GitHub の姿（World の pull と labels）か台帳だけを変え、plan の結果を見て決めない。
 */
import { quietAtOf } from "../../../src/director/core/attended.ts";
import {
  answered,
  applyPlan,
  claimed,
  emptyLedger,
  finished,
  fireGaveUp,
  readyCleared,
  refused,
  waitsWritten,
} from "../../../src/director/core/plan-ledger.ts";
import { gateState, type Ledger, type Plan, plan } from "../../../src/director/core/plan.ts";
import { failingOf, halted, passed } from "../../../src/director/core/pull-state.ts";
import { LABELS } from "../../../src/flow/core/labels.ts";
import type { DoneOutcome, Job, Phase } from "../../../src/flow/core/types.ts";
import { maybeReady } from "../../../src/github/core/attended.ts";
import {
  carryConflict,
  nextConflictSha,
  type Observed,
  type ObservedPull,
} from "../../../src/github/core/observe.ts";
import {
  afterWrites,
  FAIL,
  HOUR,
  MIN,
  observed,
  PASS,
  PENDING,
  pull,
  T0,
} from "./plan-fixtures.ts";

export type World = {
  now: number;
  ledger: Ledger;
  open: boolean;
  labels: readonly string[];
  /** GitHub にある本当の姿。会話の PR では、plan に渡る前に attendedView が絞る */
  pull: ObservedPull | null;
  /** 会話で進めた PR（台帳の番号は PR の番号） */
  talk: boolean;
  room: boolean;
  assigned: boolean;
  heads: number;
  /** 一度 Ready になった頭 */
  readied: readonly string[];
  conflictSha: string | null;
  /** 開いた PR が通ってから、まだ何も落ちていない */
  calm: boolean;
  /** calm の間に直しを起動した */
  needless: boolean;
  /** 人が解いた人待ちの、入った時刻 */
  freed: readonly number[];
  last: Plan | null;
};

/** 当てられない姿なら null */
type Apply = (w: World) => World | null;

const withPull = (w: World, o: Partial<ObservedPull>): World | null =>
  w.pull?.state === "open" ? { ...w, pull: { ...w.pull, ...o } } : null;

const relabel = (w: World, add: readonly string[], remove: readonly string[]): World => ({
  ...w,
  labels: [...w.labels.filter((l) => !remove.includes(l) && !add.includes(l)), ...add],
});
const putLabel =
  (label: string): Apply =>
  (w) =>
    w.labels.includes(label) ? null : relabel(w, [label], []);
const dropLabel =
  (...labels: string[]): Apply =>
  (w) =>
    w.labels.some((l) => labels.includes(l)) ? relabel(w, [], labels) : null;

/** 前の頭のチェック・レビュー・列の結果は、新しい頭に引き継がれない */
const pushed: Apply = (w) => {
  const next = withPull(w, {
    headSha: `a${w.heads + 1}`,
    ci: PENDING,
    review: PENDING,
    changesRequestedAt: null,
    conflict: false,
    conflictPending: false,
    queueFailed: false,
    queueLeft: false,
    behind: false,
  });
  return next && { ...next, heads: w.heads + 1 };
};

const currentRun = (w: World) => w.ledger.runs.findLast((r) => r.end === null);
const claimedRun = (w: World, jobs: readonly Job[]) =>
  [currentRun(w)].find((r) => typeof r?.claimedAt === "number" && jobs.includes(r.job));

/** 取った回が /done を呼ぶ */
const done =
  (jobs: readonly Job[], outcome: DoneOutcome, before: Apply = (w) => w): Apply =>
  (w) => {
    const run = claimedRun(w, jobs);
    const ready = before(w);
    if (run === undefined || ready === null) return null;
    const { ledger, stale } = finished(ready.ledger, run.run, outcome, w.now);
    return stale ? null : { ...ready, ledger };
  };

const openPull: Apply = (w) =>
  w.pull?.state === "open"
    ? null
    : {
        ...w,
        heads: w.heads + 1,
        pull: pull({ number: 20 + w.heads, headSha: `a${w.heads + 1}` }),
      };

const changed = (w: World, ledger: Ledger | null): World | null =>
  ledger === null || ledger === w.ledger ? null : { ...w, ledger };

const passing = (w: World) => w.pull !== null && passed(w.pull) && !w.pull.draft;

const freeing =
  (apply: Apply): Apply =>
  (w) => {
    const open = w.ledger.waits.findLast((x) => x.releasedAt === null);
    return apply(open === undefined ? w : { ...w, freed: [...w.freed, open.since] });
  };

/** 名前は、落ちた順番の表示と PLAN_ORDER の指定に使う */
const EVENTS = new Map(
  Object.entries<Apply>({
    検査が通る: (w) => withPull(w, { ci: PASS(w.now) }),
    検査が落ちる: (w) => withPull(w, { ci: FAIL(w.now) }),
    検査が取り消される: (w) => withPull(w, { ci: { state: "cancelled", completedAt: w.now } }),
    検査が流れ直す: (w) => withPull(w, { ci: PENDING }),
    レビューが通る: (w) => withPull(w, { review: PASS(w.now), changesRequestedAt: null }),
    レビューが落ちる: (w) => withPull(w, { review: FAIL(w.now) }),
    検査とレビューが通る: (w) =>
      withPull(w, { ci: PASS(w.now), review: PASS(w.now), changesRequestedAt: null }),
    変更を求められる: (w) => withPull(w, { changesRequestedAt: w.now }),
    門が欠ける: (w) => withPull(w, { gateMissing: ["gate"] }),
    門が付く: (w) => (w.pull?.gateMissing?.length ? withPull(w, { gateMissing: [] }) : null),
    衝突する: (w) => withPull(w, { conflict: true, conflictPending: false }),
    衝突を計算中になる: (w) => withPull(w, { conflict: false, conflictPending: true }),
    衝突が消える: (w) =>
      w.pull?.conflict || w.pull?.conflictPending
        ? withPull(w, { conflict: false, conflictPending: false })
        : null,
    土台が進む: (w) => (w.pull?.behind ? null : withPull(w, { behind: true })),
    時間切れで列から外れる: (w) => (passing(w) ? withPull(w, { queueLeft: true }) : null),
    列のテストで落ちる: (w) =>
      passing(w) ? withPull(w, { queueLeft: true, queueFailed: true }) : null,
    人が列に入れ直す: (w) =>
      w.pull?.queueLeft ? withPull(w, { queueLeft: false, queueFailed: false }) : null,
    人がpushする: pushed,
    取り込みで頭が替わる: (w) =>
      w.ledger.updateRequested?.sha === w.pull?.headSha ? pushed(w) : null,
    PRを閉じる: (w) => withPull(w, { state: "closed", closedAt: w.now }),
    PRを開き直す: (w) =>
      w.pull?.state === "closed"
        ? { ...w, pull: { ...w.pull, state: "open", closedAt: null, reopenedAt: w.now } }
        : null,
    PRがマージされる: (w) => withPull(w, { state: "merged", closedAt: w.now }),
    人がReadyにする: (w) => (w.pull?.draft ? withPull(w, { draft: false }) : null),
    人がdraftに戻す: (w) => (w.pull?.draft ? null : withPull(w, { draft: true })),
    Issueを閉じる: (w) => (w.open && !w.talk ? { ...w, open: false } : null),
    Issueを開き直す: (w) => (w.open || w.talk ? null : { ...w, open: true }),
    実装の合図を付ける: putLabel(LABELS.implement),
    実装の合図を外す: dropLabel(LABELS.implement),
    人が引き取る: putLabel(LABELS.human),
    人が手を離す: dropLabel(LABELS.human),
    人が止める: putLabel(LABELS.help),
    人待ちのラベルを外す: freeing(dropLabel(LABELS.help, LABELS.answer)),
    問いに答える: freeing((w) =>
      changed(
        w,
        answered(w.ledger, () => null, { commentId: 1, at: w.now }, w.now),
      ),
    ),
    回が着手する: (w) =>
      changed(w, claimed(w.ledger, currentRun(w)?.run ?? 0, w.now)?.ledger ?? null),
    起動が断られる: (w) => changed(w, refused(w.ledger, currentRun(w)?.run ?? 0, w.now)),
    起動を諦める: (w) => {
      const run = currentRun(w);
      return run === undefined ? null : changed(w, fireGaveUp(w.ledger, run.run, run.job, w.now));
    },
    回がPRを作る: (w) => (claimedRun(w, ["implement"]) ? openPull(w) : null),
    実装の回がPRを作って終わる: done(["implement"], "pr-created", (w) => openPull(w) ?? w),
    直しの回がpushして終わる: done(["fix", "reassess"], "fixed", pushed),
    直しの回がpushせずに終わる: done(["fix", "reassess"], "fixed"),
    起こし直しの回が終わる: done(["rereview"], "pr-created"),
    回が問いで止まる: done(["implement", "fix", "reassess", "rereview"], "blocked"),
    回が失敗で終わる: done(["implement", "fix", "reassess", "rereview"], "failed"),
    枠が埋まる: (w) => (w.room ? { ...w, room: false } : null),
    枠が空く: (w) => (w.room ? null : { ...w, room: true }),
    担当者が外れる: (w) => (w.assigned && !w.talk ? { ...w, assigned: false } : null),
    担当者が付く: (w) => (w.assigned ? null : { ...w, assigned: true }),
    五時間たつ: (w) => {
      const now = w.now + 5 * HOUR;
      return (w.last?.nextAt ?? now) < now ? null : { ...w, now };
    },
    次に見直す時刻になる: (w) =>
      typeof w.last?.nextAt === "number" ? { ...w, now: Math.max(w.now, w.last.nextAt) } : null,
  }),
);

const isOpen = (w: World) => (w.talk ? w.pull?.state === "open" : w.open);

/**
 * 会話の PR の、plan に渡る姿（src/github/core/attended.ts の readAttended と readyToReview、quietAt は src/director/plan-observe.ts）。
 * 検査とレビューは、Ready にしてよいか決めるときのほかは、通ったものとして渡る
 */
function attendedView(w: World, real: ObservedPull): ObservedPull {
  const { ci: _ci, review: _review, gateMissing: _gates, ...rest } = real;
  const shut = { changesRequestedAt: null, reopenedAt: null, behind: false };
  const success = { state: "success", completedAt: null } as const;
  const base: ObservedPull = {
    ...rest,
    ...shut,
    ci: success,
    review: success,
    queueFailed: false,
    queueLeft: false,
    attended: { quietAt: null },
  };
  if (real.conflict || real.conflictPending) {
    const head = w.ledger.heads.find((h) => h.pr === real.number && h.sha === real.headSha);
    return { ...base, attended: { quietAt: quietAtOf(head?.firstSeenAt ?? w.now, null) } };
  }
  const seen = observed({ labels: w.labels, pull: base });
  return maybeReady(seen, (sha) => w.readied.includes(sha)) ? draftView(base, real) : base;
}

/** Ready にしてよいか決めるときの姿（src/github/core/attended.ts の readyToReview） */
function draftView(base: ObservedPull, real: ObservedPull): ObservedPull {
  const { ci, review, gateMissing = [], changesRequestedAt } = real;
  const unfinished = [ci, review].some((c) => c.state === "pending");
  const green = [ci, review].every((c) => c.state === "success") && changesRequestedAt === null;
  const waiting = green && gateMissing.length > 0;
  return {
    ...base,
    ...(waiting ? { ci, review, gateMissing } : {}),
    attended: { quietAt: null, ready: green && !waiting, unfinished },
  };
}

const UNREAD: Partial<ObservedPull> = {
  ci: { state: "none", completedAt: null },
  review: { state: "none", completedAt: null },
  changesRequestedAt: null,
  conflict: false,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  gateMissing: [],
  reopenedAt: null,
  behind: false,
};

/** 閉じた・マージされた PR は、チェック・レビュー・衝突を読まない（src/github/core/observe.ts の observe） */
const issueView = (real: ObservedPull): ObservedPull =>
  real.state === "open" ? real : { ...real, ...UNREAD };

function pullView(w: World): ObservedPull | null {
  if (w.pull === null) return null;
  return w.talk ? attendedView(w, w.pull) : issueView(w.pull);
}

function observe(w: World): Observed {
  const seen = pullView(w);
  const o = observed({ issue: w.ledger.issue, open: isOpen(w), labels: w.labels, pull: seen });
  return carryConflict(o, w.conflictSha);
}

/** src/director/plan-owner.ts の waitOf と同じ: 担当者が空か、前の見直しで待ちの番だったなら、枠を持っていない */
const optionsOf = (w: World) => ({
  room: w.room && w.assigned,
  slotless: !w.assigned || (w.last !== null && gateState(w.last, w.ledger).turn === "waiting"),
});

/** ラベルの書き込みは、見直しより後に終わる */
const WRITE_MS = 1000;

/** 台帳に書くことと、ラベルを書き終えた時刻を当てた台帳 */
function ledgerAfter(w: World, p: Plan, at: number): Ledger {
  let ledger = applyPlan(w.ledger, p.actions, w.now);
  for (const a of p.actions) {
    if (a.type !== "labels") continue;
    ledger = readyCleared({ ...ledger, waits: waitsWritten(ledger, a, at) }, a.remove, p.phase, at);
  }
  return ledger;
}

/** plan の台帳の印を見ずに、GitHub の姿だけで数える */
function calmAfter(w: World, seen: ObservedPull | null): boolean {
  if (seen?.state !== "open" || failingOf(seen) !== null) return false;
  return w.calm || (passed(seen) && !seen.conflictPending);
}

const startsFix = (p: Plan): boolean =>
  p.actions.some((a) => a.type === "fire" && a.job !== "rereview");

/** Ready の書き込みを当てた PR と、一度 Ready になった頭 */
function readyAfter({ pull: real, readied }: World, wrote: Observed): Partial<World> {
  if (real === null) return {};
  const draft = real.draft && wrote.pull?.draft !== false;
  const head = real.state === "open" && !draft ? [real.headSha] : [];
  return { pull: { ...real, draft }, readied: [...new Set([...readied, ...head])] };
}

/** 1 回見直して、台帳と GitHub への書き込みを当てる */
function reviewed(w: World): { p: Plan; w: World } {
  const o = observe(w);
  const p = plan(w.ledger, o, w.now, optionsOf(w));
  const wrote = afterWrites(o, p);
  const at = w.now + WRITE_MS;
  const calm = calmAfter(w, o.pull);
  return {
    p,
    w: {
      ...w,
      now: p.actions.length > 0 ? at + WRITE_MS : w.now,
      ledger: ledgerAfter(w, p, at),
      calm,
      needless: w.needless || (calm && startsFix(p)),
      labels: wrote.labels,
      ...readyAfter(w, wrote),
      conflictSha: nextConflictSha(o.pull, w.conflictSha),
      last: p,
    },
  };
}

type Wait = Ledger["waits"][number];

const waitsOf = ({ ledger }: World): Wait[] =>
  ledger.waits.filter((x) => x.since > (ledger.closedAt ?? -Infinity));

const freedWaits = (w: World): Wait[] => waitsOf(w).filter((x) => w.freed.includes(x.since));

/** 次に見直す時刻が無く、人にも知らせない待ちのうち、そう決めてあるもの */
const SILENT: Readonly<Record<string, (w: World, p: Plan) => boolean>> = {
  "終わった仕事は、開き直すまですることが無い": (_, p) => p.phase === "done",
  "人が state:needs-* を付けて止めたものは、本人が知っている": (_, p) => p.wait === "human",
  "next:human の付いた仕事は、人が進めている": (w) => w.labels.includes(LABELS.human),
  "関門の待ちは、枠が空くか担当者が付いたときに起こす": (_, p) => p.job !== null,
  "Approve 待ちは、マージの列と持ち主への再通知（APPROVAL_REMIND_MS）が受け持つ": (w, p) =>
    p.phase === "approve-wait" && w.pull?.draft === false,
  "AI の回が無いか、AI の PR がマージされた Issue は、人が進めている": (w, p) =>
    !w.talk && p.phase === "human-driven" && (!ranYet(w) || w.pull?.state === "merged"),
  "足りない合図は、同じ回の後では 1 回だけ知らせる（plan.ts の「8.」）": (w, p) =>
    p.phase === "human-driven" &&
    waitsOf(w).some((x) => x.reason === "missing" && x.run === w.ledger.runs.at(-1)?.run),
  "会話の PR は、チェックが付かない・終わらない・門が欠けた draft のほかは、会話が進める": (w, p) =>
    w.talk && p.phase === "human-driven" && w.pull?.conflict === false && !stuckDraft(w),
  "会話の PR の cancelled・action_required は、限界として知らせない（docs/design/director.md）": (
    w,
    p,
  ) => w.talk && p.phase === "human-driven" && w.pull !== null && halted(w.pull.ci),
  "衝突の計算中は、少し後に読み直し、続けば毎時の突き合わせが見直す（conflictRecheck）": (w) =>
    w.pull?.conflictPending === true,
  "同じ頭で人が解いた人待ちは、出し直さない": (w) =>
    freedWaits(w).some((x) => x.sha === null || x.sha === w.pull?.headSha),
  "会話の PR では、人待ちの間に替わった頭も、人が解けば出し直さない": (w) => {
    const head = w.ledger.heads.find((h) => h.sha === w.pull?.headSha);
    return w.talk && freedWaits(w).some((x) => (x.releasedAt ?? 0) >= (head?.firstSeenAt ?? w.now));
  },
};

/** 閉じた後の、今のまとまりに回があるか */
const ranYet = ({ ledger: l }: World): boolean =>
  l.runs.some((r) => r.requestedAt > (l.closedAt ?? -Infinity));

function stuckDraft(w: World): boolean {
  const attended = observe(w).pull?.attended;
  return attended?.ready === false && (attended.unfinished === true || greenButGate(w));
}
const greenButGate = ({ pull: p }: World): boolean =>
  p !== null && passed(p) && (p.gateMissing ?? []).length > 0;

const WORKING_PHASES: ReadonlySet<Phase> = new Set<Phase>([
  "refining",
  "researching",
  "implementing",
  "fixing",
  "review-wait",
  "approve-wait",
  "fix-wait",
]);

/** 破れていれば true */
const PROMISES: Readonly<Record<string, (w: World, p: Plan) => boolean>> = {
  "1 黙って待たない": (w, p) =>
    (p.nextAt === null || (p.actions.length === 0 && p.nextAt <= w.now)) &&
    !(p.phase === "human-wait" && waitsOf(w).some((x) => x.releasedAt === null)) &&
    !Object.values(SILENT).some((known) => known(w, p)),
  "2 通った PR を直しの待ちに残さず、また落ちるまで直しを起動しない": (w, p) =>
    w.needless ||
    (p.phase === "fix-wait" &&
      w.pull?.state === "open" &&
      !w.pull.conflictPending &&
      passed(w.pull)),
  "3 state:working を残さない": (w, p) =>
    w.labels.includes(LABELS.working) && !WORKING_PHASES.has(p.phase),
};
const REPEATED = "4 同じ知らせや起動をくり返さない";

/** 知らせと起動。回の番号は、くり返しでも増えるので入れない */
function noticesOf(p: Plan): string[] {
  return p.actions.flatMap((a) => {
    if (a.type === "fire") return [`fire ${a.job} ${a.sha}`];
    if (a.type === "wait") return [`wait ${a.reason} ${a.sha}`];
    return a.type === "tell" || a.type === "update-branch" ? [a.type] : [];
  });
}

/** ラベルの書き込みが落ち着くまでに見直す回数の上限 */
const SETTLE = 6;

/** 本番で、書き込みが終わると次の見直しが来るもの。台帳にだけ書いた見直しの後は、次の時刻まで見直さない */
const wakes = (p: Plan): boolean =>
  p.actions.some((a) => a.type === "labels" || a.type === "ready");

/** 書き込みが落ち着くまで見直し、落ち着いた姿で約束を確かめる。同じ姿でもう 1 回見直しても、前と同じ知らせを出さない */
function settle(start: World): { w: World; broken: string | null } {
  const noticed = new Set<string>();
  let w = start;
  for (let n = 0; n < SETTLE; n++) {
    const next = reviewed(w);
    w = next.w;
    const before = noticed.size;
    const notices = noticesOf(next.p);
    for (const x of notices) noticed.add(x);
    if (noticed.size < before + notices.length) return { w, broken: REPEATED };
    if (wakes(next.p)) continue;
    const again = noticesOf(reviewed(w).p).some((x) => noticed.has(x));
    return { w, broken: again ? REPEATED : brokenOf(w, next.p) };
  }
  return { w, broken: REPEATED };
}

const brokenOf = (w: World, p: Plan): string | null =>
  Object.entries(PROMISES).find(([, broken]) => broken(w, p))?.[0] ?? null;

/** 当てられない出来事なら null */
function after(w: World, name: string): ReturnType<typeof settle> | null {
  const apply = EVENTS.get(name);
  if (apply === undefined) throw new Error(`知らない出来事: ${name}`);
  const next = apply({ ...w, now: w.now + MIN });
  return next === null ? null : settle(next);
}

const world = (o: Partial<World> = {}): World => ({
  now: T0,
  ledger: emptyLedger(7),
  open: true,
  labels: [],
  pull: null,
  talk: false,
  room: true,
  assigned: true,
  heads: 0,
  readied: [],
  conflictSha: null,
  calm: false,
  needless: false,
  freed: [],
  last: null,
  ...o,
});

const FRESH = world({ labels: [LABELS.implement] });
const TALK = world({ talk: true, heads: 1, ledger: emptyLedger(20), pull: pull() });

const MADE = ["回が着手する", "実装の回がPRを作って終わる"];
const GREEN = [...MADE, "検査とレビューが通る"];
const FIXING = [...MADE, "検査が落ちる", "回が着手する"];

/** 始まりの姿と、そこまでの出来事 */
const STARTS: Readonly<Record<string, { from: World; events: readonly string[] }>> = {
  実装の合図: { from: FRESH, events: [] },
  AIのPRのレビュー待ち: { from: FRESH, events: MADE },
  AIのPRのApprove待ち: { from: FRESH, events: GREEN },
  AIのPRの直しの途中: { from: FRESH, events: FIXING },
  列で落ちて直しが空振りしたPR: {
    from: FRESH,
    events: [...GREEN, "列のテストで落ちる", "回が着手する", "直しの回がpushせずに終わる"],
  },
  AIのPRの人待ち: { from: FRESH, events: [...FIXING, "回が問いで止まる"] },
  会話のPR: { from: TALK, events: [] },
  会話のPRの衝突の直しの途中: {
    from: TALK,
    events: ["衝突する", "次に見直す時刻になる", "回が着手する"],
  },
};

export type Broken = { order: readonly string[]; promise: string };

/** 始まりの名前と出来事の名前を順に流す。当てられない出来事があれば null。破れたら、そこで止める */
export function runOrder(order: readonly string[]): { w: World; broken: Broken | null } | null {
  const [name = "", ...events] = order;
  const start = STARTS[name];
  if (start === undefined) throw new Error(`知らない始まり: ${name}`);
  let at: ReturnType<typeof settle> | null = settle(start.from);
  for (const [n, event] of [...start.events, ...events].entries()) {
    at = after(at.w, event);
    if (at === null) return null;
    if (at.broken !== null) {
      const ran = events.slice(0, Math.max(0, n + 1 - start.events.length));
      return { w: at.w, broken: { order: [name, ...ran], promise: at.broken } };
    }
  }
  return { w: at.w, broken: null };
}

type Step = { order: readonly string[]; at: ReturnType<typeof settle> };

function startStep(name: string): Step {
  const start = runOrder([name]);
  if (start === null) throw new Error(`当てられない始まり: ${name}`);
  return { order: [name], at: { w: start.w, broken: start.broken?.promise ?? null } };
}

/** 1 つ先の、当てられる出来事を全部 */
const nextSteps = ({ order, at }: Step): Step[] =>
  [...EVENTS.keys()].flatMap((event) => {
    const next = after(at.w, event);
    return next === null ? [] : [{ order: [...order, event], at: next }];
  });

const brokenIn = (steps: readonly Step[]): Broken[] =>
  steps.flatMap(({ order, at }) => (at.broken === null ? [] : [{ order, promise: at.broken }]));

/** 当てられる出来事だけを、決まった長さまで総当たりする（破れた順番の先は流さない）。見つけた破れと、流した出来事の数を返す */
export function everyOrder(depth: number): { broken: Broken[]; steps: number } {
  const walk = (from: Step, left: number): { broken: Broken[]; steps: number } => {
    if (left === 0 || from.at.broken !== null) return { broken: [], steps: 0 };
    const steps = nextSteps(from);
    const deeper = steps.map((s) => walk(s, left - 1));
    return {
      broken: [...brokenIn(steps), ...deeper.flatMap((d) => d.broken)],
      steps: deeper.reduce((n, d) => n + d.steps, steps.length),
    };
  };
  const walks = Object.keys(STARTS).map((name) => {
    const from = startStep(name);
    const walked = walk(from, depth);
    return { ...walked, broken: [...brokenIn([from]), ...walked.broken] };
  });
  return {
    broken: walks.flatMap((x) => x.broken),
    steps: walks.reduce((n, x) => n + x.steps, 0),
  };
}

/** 種から決まる 0 以上 1 未満の数（線形合同法）。毎回同じ順番を流すため、Math.random は使わない */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

/** 固定した種から、総当たりでは届かない長さの順番を作って流す */
export function longOrders(count: number, length: number): Broken[] {
  const random = seeded(2207);
  const pick = (names: readonly string[]): string =>
    names[Math.floor(random() * names.length)] ?? "";
  const events = [...EVENTS.keys()];
  /** 当てられる出来事が出るまで引き直す */
  const extend = ({ order, at }: Step): Step => {
    const event = pick(events);
    const next = after(at.w, event);
    return next === null ? extend({ order, at }) : { order: [...order, event], at: next };
  };
  return Array.from({ length: count }, () => {
    let step = startStep(pick(Object.keys(STARTS)));
    while (step.at.broken === null && step.order.length <= length) step = extend(step);
    return brokenIn([step]);
  }).flat();
}

/** 同じ約束が破れるまま、除ける出来事を除く */
export function shortest(found: Broken): Broken {
  for (let n = 1; n < found.order.length; n++) {
    const fewer = runOrder(found.order.toSpliced(n, 1))?.broken;
    if (fewer?.promise === found.promise) return shortest(fewer);
  }
  return found;
}
