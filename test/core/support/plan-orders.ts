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
import {
  gateState,
  type Ledger,
  type Plan,
  plan,
  type RunRow,
} from "../../../src/director/core/plan.ts";
import { failingOf, halted, passed } from "../../../src/director/core/pull-state.ts";
import { LABELS } from "../../../src/flow/core/labels.ts";
import type { DoneOutcome, Job, Phase } from "../../../src/flow/core/types.ts";
import { maybeLeft, maybeReady } from "../../../src/github/core/attended.ts";
import { carryConflict, nextConflictSha } from "../../../src/github/core/carry-conflict.ts";
import type { Observed, ObservedPull } from "../../../src/github/core/observe.ts";
import { afterWrites, check, HOUR, MIN, observed, PENDING, pull, T0 } from "./plan-fixtures.ts";

type World = {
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

/** like に書いた欄が、どれも同じ値か */
const matches = <T extends object>(x: T | null, like: Partial<T>): boolean =>
  Object.entries(like).every(([key, value]) => Reflect.get(x ?? {}, key) === value);

const onWorld =
  (when: Partial<World>, edit: Partial<World>): Apply =>
  (w) =>
    matches(w, when) ? { ...w, ...edit } : null;

/** チェックは状態の名前で書き、終わった時刻は、起きた時刻にする */
type PullEdit = Partial<Omit<ObservedPull, CheckName>> & Partial<Record<CheckName, CheckState>>;
type CheckName = "ci" | "review";
type CheckState = ObservedPull["ci"]["state"];
type TimeName = "changesRequestedAt" | "closedAt" | "reopenedAt";

const readCheck = (state: CheckState, now: number) =>
  state === "pending" ? PENDING : check(state, now);

/** stamp: 起きた時刻を入れる欄。when に state が無ければ、開いた PR にだけ起きる */
const onPull =
  (edit: PullEdit, when: Partial<ObservedPull> = {}, stamp: readonly TimeName[] = []): Apply =>
  (w) => {
    if (w.pull === null || !matches(w.pull, { state: "open", ...when })) return null;
    const { ci = null, review = null, ...rest } = edit;
    const checks = Object.entries({ ci, review }).flatMap(([name, state]) =>
      state === null ? [] : [[name, readCheck(state, w.now)]],
    );
    const times = stamp.map((name) => [name, w.now]);
    return { ...w, pull: { ...w.pull, ...rest, ...Object.fromEntries([...checks, ...times]) } };
  };

const onlyIf =
  (ok: (w: World) => boolean, apply: Apply): Apply =>
  (w) =>
    ok(w) ? apply(w) : null;

/** 付け外しで何も変わらなければ、起きなかったとする */
const relabel =
  (add: readonly string[], remove: readonly string[]): Apply =>
  (w) => {
    const moved = new Set([...add, ...remove]);
    const labels = [...w.labels.filter((l) => !moved.has(l)), ...add];
    return labels.length === w.labels.length ? null : { ...w, labels };
  };
const putLabel = (label: string): Apply => relabel([label], []);
const dropLabel = (...labels: string[]): Apply => relabel([], labels);

/** 前の頭のチェック・レビュー・列の結果は、新しい頭に引き継がれない */
const pushed: Apply = (w) => {
  const heads = w.heads + 1;
  const fresh = onPull({
    headSha: `a${heads}`,
    ci: "pending",
    review: "pending",
    changesRequestedAt: null,
    conflict: false,
    conflictPending: false,
    queueFailed: false,
    queueLeft: false,
    behind: false,
  });
  return fresh({ ...w, heads });
};

const currentRun = (w: World) => w.ledger.runs.findLast((r) => r.end === null);
const claimedRun = (w: World, jobs: readonly Job[]) =>
  w.ledger.runs.findLast((r) => r.end === null && r.claimedAt !== null && jobs.includes(r.job));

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

const openPull: Apply = onlyIf(
  (w) => w.pull?.state !== "open",
  (w) => {
    const heads = w.heads + 1;
    return { ...w, heads, pull: pull({ number: 19 + heads, headSha: `a${heads}` }) };
  },
);

/** 台帳だけを書き換える。変わらなければ、起きなかったとする */
const onLedger =
  (write: (w: World) => Ledger | null | undefined): Apply =>
  (w) => {
    const ledger = write(w) ?? w.ledger;
    return ledger === w.ledger ? null : { ...w, ledger };
  };
/** 動いている回の行を書き換える */
const onRun = (write: (l: Ledger, run: RunRow, now: number) => Ledger | null | undefined): Apply =>
  onLedger((w) => {
    const run = currentRun(w);
    return run && write(w.ledger, run, w.now);
  });

const passing = (w: World) => passed(w.pull);

const freeing =
  (apply: Apply): Apply =>
  (w) => {
    const open = w.ledger.waits.filter((x) => x.releasedAt === null).slice(-1);
    return apply({ ...w, freed: [...w.freed, ...open.map((x) => x.since)] });
  };

const GATE = ["gate"];

/** 名前は、落ちた順番の表示と PLAN_ORDER の指定に使う */
const EVENTS = new Map(
  Object.entries<Apply>({
    検査が通る: onPull({ ci: "success" }),
    検査が落ちる: onPull({ ci: "failure" }),
    検査が取り消される: onPull({ ci: "cancelled" }),
    検査が流れ直す: onPull({ ci: "pending" }),
    レビューが通る: onPull({ review: "success", changesRequestedAt: null }),
    レビューが落ちる: onPull({ review: "failure" }),
    検査とレビューが通る: onPull({ ci: "success", review: "success", changesRequestedAt: null }),
    変更を求められる: onPull({}, {}, ["changesRequestedAt"]),
    門が欠ける: onPull({ gateMissing: GATE }),
    門が付く: onPull({ gateMissing: [] }, { gateMissing: GATE }),
    衝突する: onPull({ conflict: true, conflictPending: false }),
    衝突を計算中になる: onPull({ conflict: false, conflictPending: true }),
    衝突が消える: onlyIf(
      (w) => !matches(w.pull, { conflict: false, conflictPending: false }),
      onPull({ conflict: false, conflictPending: false }),
    ),
    土台が進む: onPull({ behind: true }, { behind: false }),
    時間切れで列から外れる: onlyIf(passing, onPull({ queueLeft: true }, { draft: false })),
    列のテストで落ちる: onlyIf(
      passing,
      onPull({ queueLeft: true, queueFailed: true }, { draft: false }),
    ),
    人が列に入れ直す: onPull({ queueLeft: false, queueFailed: false }, { queueLeft: true }),
    人がpushする: pushed,
    取り込みで頭が替わる: onlyIf((w) => w.ledger.updateRequested?.sha === w.pull?.headSha, pushed),
    PRを閉じる: onPull({ state: "closed" }, {}, ["closedAt"]),
    PRを開き直す: onPull({ state: "open", closedAt: null }, { state: "closed" }, ["reopenedAt"]),
    PRがマージされる: onPull({ state: "merged" }, {}, ["closedAt"]),
    人がReadyにする: onPull({ draft: false }, { draft: true }),
    人がdraftに戻す: onPull({ draft: true }, { draft: false }),
    Issueを閉じる: onWorld({ open: true, talk: false }, { open: false }),
    Issueを開き直す: onWorld({ open: false, talk: false }, { open: true }),
    実装の合図を付ける: putLabel(LABELS.implement),
    実装の合図を外す: dropLabel(LABELS.implement),
    人が引き取る: putLabel(LABELS.human),
    人が手を離す: dropLabel(LABELS.human),
    人が止める: putLabel(LABELS.help),
    人待ちのラベルを外す: freeing(dropLabel(LABELS.help, LABELS.answer)),
    問いに答える: freeing(
      onLedger((w) => answered(w.ledger, () => null, { commentId: 1, at: w.now }, w.now)),
    ),
    回が着手する: onRun((l, { run }, now) => claimed(l, run, now)?.ledger),
    起動が断られる: onRun((l, { run }, now) => refused(l, run, now)),
    起動を諦める: onRun((l, { run, job }, now) => fireGaveUp(l, run, job, now)),
    回がPRを作る: onlyIf((w) => claimedRun(w, ["implement"]) !== undefined, openPull),
    実装の回がPRを作って終わる: done(["implement"], "pr-created", (w) => openPull(w) ?? w),
    直しの回がpushして終わる: done(["fix", "reassess"], "fixed", pushed),
    直しの回がpushせずに終わる: done(["fix", "reassess"], "fixed"),
    起こし直しの回が終わる: done(["rereview"], "pr-created"),
    回が問いで止まる: done(["implement", "fix", "reassess", "rereview"], "blocked"),
    回が失敗で終わる: done(["implement", "fix", "reassess", "rereview"], "failed"),
    枠が埋まる: onWorld({ room: true }, { room: false }),
    枠が空く: onWorld({ room: false }, { room: true }),
    担当者が外れる: onWorld({ assigned: true, talk: false }, { assigned: false }),
    担当者が付く: onWorld({ assigned: false }, { assigned: true }),
    五時間たつ: (w) => {
      const now = w.now + 5 * HOUR;
      return (w.last?.nextAt ?? now) < now ? null : { ...w, now };
    },
    次に見直す時刻になる: (w) =>
      typeof w.last?.nextAt === "number" ? { ...w, now: Math.max(w.now, w.last.nextAt) } : null,
  }),
);

/** 今の頭を初めて見た時刻（まだ台帳に無ければ今） */
const headSeenAt = ({ ledger, pull: real, now }: World): number =>
  ledger.heads.find((h) => h.sha === real?.headSha)?.firstSeenAt ?? now;

const isOpen = (w: World) => (w.talk ? w.pull?.state === "open" : w.open);

/**
 * 会話の PR の、plan に渡る姿（src/github/core/attended.ts の readAttended・readyToReview・leftChecks、quietAt は
 * src/director/plan-observe.ts）。検査とレビューは、Ready にしてよいか決めるときのほかは、通ったものとして渡る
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
  if (!matches(real, { conflict: false, conflictPending: false })) {
    return { ...base, attended: { quietAt: quietAtOf(headSeenAt(w), null) } };
  }
  const seen = observed({ labels: w.labels, pull: base });
  if (maybeLeft(seen)) return leftView(base, real);
  return maybeReady(seen, (sha) => w.readied.includes(sha)) ? draftView(base, real) : base;
}

/** Ready の後の姿（src/github/core/attended.ts の leftChecks）。列に入っている間は、出来事に無いので作らない */
function leftView(base: ObservedPull, { ci, review }: ObservedPull): ObservedPull {
  const left = [ci, review].filter((c) => c.state !== "success");
  if (left.length === 0) return base;
  const checksMovedAt = Math.max(...left.map((c) => c.completedAt ?? 0)) || null;
  return { ...base, checksMovedAt, attended: { quietAt: null, ready: false, unfinished: true } };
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

/** 検査とレビューが通り、衝突を計算中でもない、開いた PR か */
const passedOpen = (real: ObservedPull | null): boolean =>
  passed(real) && matches(real, { state: "open", conflictPending: false });

/** plan の台帳の印を見ずに、GitHub の姿だけで数える */
function calmAfter(w: World, seen: ObservedPull | null): boolean {
  if (seen?.state !== "open" || failingOf(seen) !== null) return false;
  return w.calm || passedOpen(seen);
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

/** 今のまとまり（閉じた後）が始まった時刻 */
const beganAt = ({ ledger }: World): number => ledger.closedAt ?? 0;

const waitsOf = (w: World): Wait[] => w.ledger.waits.filter((x) => x.since > beganAt(w));

const freedWaits = (w: World): Wait[] => waitsOf(w).filter((x) => w.freed.includes(x.since));

/** 解いた後に、新しい人待ちも回も入っていないか（入っていれば、別の原因で止まったかもしれない） */
const nothingSince = (w: World, { since, releasedAt }: Wait): boolean =>
  waitsOf(w).every((x) => x.since <= since) &&
  w.ledger.runs.every((r) => r.requestedAt <= (releasedAt ?? 0));

/** どの欄も合い、when も真なら当たる。書かない欄は問わない */
type Silent = {
  plan?: Partial<Plan>;
  world?: Partial<World>;
  pull?: Partial<ObservedPull>;
  when?: (w: World) => boolean;
};

/** 次に見直す時刻が無く、人にも知らせない待ちのうち、そう決めてあるもの（関門の待ちは quiet が見る） */
const SILENT: Readonly<Record<string, Silent>> = {
  "終わった仕事は、開き直すまですることが無い": { plan: { phase: "done" } },
  "人が state:needs-* を付けて止めたものは、本人が知っている": { plan: { wait: "human" } },
  "next:human の付いた仕事は、人が進めている": { when: (w) => w.labels.includes(LABELS.human) },
  "Approve 待ちは、マージの列と持ち主への再通知（APPROVAL_REMIND_MS）が受け持つ": {
    plan: { phase: "approve-wait" },
    pull: { draft: false },
  },
  "AI の回が無い Issue は、人が進めている": {
    plan: { phase: "human-driven" },
    world: { talk: false },
    when: (w) => !ranYet(w),
  },
  "AI の PR がマージされた Issue は、人が進めている": {
    plan: { phase: "human-driven" },
    world: { talk: false },
    pull: { state: "merged" },
  },
  "足りない合図は、同じ回の後では 1 回だけ知らせる（plan.ts の「8.」）": {
    plan: { phase: "human-driven" },
    when: (w) =>
      waitsOf(w).some((x) => x.reason === "missing" && x.run === w.ledger.runs.at(-1)?.run),
  },
  "会話の PR は、チェックが付かない・終わらない・門が欠けた draft と、チェックが残った Ready のほかは、会話が進める":
    {
      plan: { phase: "human-driven" },
      world: { talk: true },
      pull: { conflict: false },
      when: (w) => !stuckTalk(w),
    },
  "会話の draft の cancelled・action_required は、限界として知らせない（docs/design/director.md）":
    {
      plan: { phase: "human-driven" },
      world: { talk: true },
      pull: { draft: true },
      when: (w) => w.pull !== null && halted(w.pull.ci),
    },
  "衝突の計算中は、少し後に読み直し、続けば毎時の突き合わせが見直す（conflictRecheck）": {
    pull: { conflictPending: true },
  },
  "同じ頭で人が解いた人待ちは、出し直さない": {
    when: (w) =>
      freedWaits(w).some((x) => [null, w.pull?.headSha].includes(x.sha) && nothingSince(w, x)),
  },
  "会話の PR では、人待ちの間に替わった頭も、人が解けば出し直さない": {
    world: { talk: true },
    when: (w) =>
      freedWaits(w).some((x) => (x.releasedAt ?? 0) >= headSeenAt(w) && nothingSince(w, x)),
  },
};

const fits = (row: Silent, w: World, p: Plan): boolean => {
  const {
    plan: planLike = {},
    world: worldLike = {},
    pull: pullLike = {},
    when = () => true,
  } = row;
  return (
    [matches(p, planLike), matches(w, worldLike), matches(w.pull, pullLike)].every(Boolean) &&
    when(w)
  );
};

/** 関門の待ち（job がある）は、枠が空くか担当者が付いたときに起こす */
const quiet = (w: World, p: Plan): boolean =>
  p.job !== null || Object.values(SILENT).some((row) => fits(row, w, p));

/** 閉じた後の、今のまとまりに回があるか */
const ranYet = (w: World): boolean => w.ledger.runs.some((r) => r.requestedAt > beganAt(w));

/**
 * 会話の PR が、チェックを待っているか（Ready の後は落ちたものも）、門だけが欠けている（draftView が gateMissing を渡すのは、
 * そのときだけ）
 */
function stuckTalk(w: World): boolean {
  const seen = observe(w).pull;
  const gateOnly = seen?.gateMissing !== undefined;
  return seen?.attended?.ready === false && (gateOnly || seen.attended.unfinished === true);
}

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
    !quiet(w, p),
  "2 通った PR を直しの待ちに残さず、また落ちるまで直しを起動しない": (w, p) =>
    w.needless || (p.phase === "fix-wait" && passedOpen(w.pull)),
  "3 state:working を残さない": (w, p) =>
    w.labels.includes(LABELS.working) && !WORKING_PHASES.has(p.phase),
};
const REPEATED = "4 同じ知らせや起動をくり返さない";

/** 知らせと起動の、同じものと見分ける欄。回の番号は、くり返しでも増えるので入れない */
const NOTICES: Readonly<Record<string, string[]>> = {
  fire: ["type", "job", "sha"],
  wait: ["type", "reason", "sha"],
  tell: ["type"],
  "update-branch": ["type"],
};
const noticesOf = (p: Plan): string[] =>
  p.actions.filter((a) => a.type in NOTICES).map((a) => JSON.stringify(a, NOTICES[a.type]));

/** ラベルの書き込みが落ち着くまでに見直す回数の上限 */
const SETTLE = 6;

/** 本番で、書き込みが終わると次の見直しが来るもの。台帳にだけ書いた見直しの後は、次の時刻まで見直さない */
const wakes = (p: Plan): boolean => p.actions.some((a) => ["labels", "ready"].includes(a.type));

/** 書き込みが落ち着くまで見直し、落ち着いた姿で、破れた約束を返す。同じ姿でもう 1 回見直しても、前と同じ知らせを出さない */
function settle(start: World): { w: World; promises: string[] } {
  const noticed = new Set<string>();
  let w = start;
  for (let n = 0; n < SETTLE; n++) {
    const next = reviewed(w);
    w = next.w;
    const before = noticed.size;
    const notices = noticesOf(next.p);
    for (const x of notices) noticed.add(x);
    if (noticed.size < before + notices.length) break;
    if (wakes(next.p)) continue;
    const again = noticesOf(reviewed(w).p).some((x) => noticed.has(x));
    return { w, promises: again ? [REPEATED] : brokenOf(w, next.p) };
  }
  return { w, promises: [REPEATED] };
}

const brokenOf = (w: World, p: Plan): string[] =>
  Object.entries(PROMISES).flatMap(([promise, broken]) => (broken(w, p) ? [promise] : []));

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
/** broken: この姿で破れた約束（破れていなければ空） */
type Step = { order: readonly string[]; w: World; broken: readonly Broken[] };

function settled(order: readonly string[], start: World): Step {
  const { w, promises } = settle(start);
  return { order, w, broken: promises.map((promise) => ({ order, promise })) };
}

/** 出来事を 1 つ流した後。当てられなければ空 */
function advance({ order, w }: Step, event: string): Step[] {
  const apply = EVENTS.get(event);
  if (apply === undefined) throw new Error(`知らない出来事: ${event}`);
  const next = apply({ ...w, now: w.now + MIN });
  return next === null ? [] : [settled([...order, event], next)];
}

/** 順に流した後。当てられない出来事があれば undefined。破れたら、そこで止める */
const follow = (from: Step, events: readonly string[]): Step | undefined =>
  events.reduce<Step[]>(
    (steps, event) => steps.flatMap((s) => (s.broken.length > 0 ? [s] : advance(s, event))),
    [from],
  )[0];

/** 始まりまでの出来事は、順番に出さない */
function startStep(name: string): Step {
  const start = STARTS[name];
  const step = start && follow(settled([name], start.from), start.events);
  if (step === undefined) throw new Error(`知らないか、当てられない始まり: ${name}`);
  const order = [name];
  return { order, w: step.w, broken: step.broken.map(({ promise }) => ({ order, promise })) };
}

/** 始まりの名前と出来事の名前を順に流す。当てられない出来事があれば undefined。破れたら、そこで止める */
export const runOrder = ([name = "", ...events]: readonly string[]): Step | undefined =>
  follow(startStep(name), events);

const brokenIn = (steps: readonly Step[]): Broken[] => steps.flatMap((s) => s.broken);

/** 当てられる出来事だけを、決まった長さまで総当たりする（破れた順番の先は流さない）。見つけた破れと、流した出来事の数を返す */
export function everyOrder(depth: number): { broken: Broken[]; steps: number } {
  const events = [...EVENTS.keys()];
  let ends = Object.keys(STARTS).map(startStep);
  const broken = brokenIn(ends);
  let steps = 0;
  for (let n = 0; n < depth; n++) {
    const kept = ends.filter((s) => s.broken.length === 0);
    ends = kept.flatMap((s) => events.flatMap((event) => advance(s, event)));
    broken.push(...brokenIn(ends));
    steps += ends.length;
  }
  return { broken, steps };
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
  const extend = (step: Step): Step => advance(step, pick(events))[0] ?? extend(step);
  return Array.from({ length: count }, () => {
    let step = startStep(pick(Object.keys(STARTS)));
    while (step.broken.length === 0 && step.order.length <= length) step = extend(step);
    return brokenIn([step]);
  }).flat();
}

/** 同じ約束が破れるまま、除ける出来事を除く */
export function shortest(found: Broken): Broken {
  const fewer = found.order
    .slice(1)
    .flatMap((_, n) => runOrder(found.order.toSpliced(n + 1, 1))?.broken ?? [])
    .find((b) => b.promise === found.promise);
  return fewer === undefined ? found : shortest(fewer);
}
