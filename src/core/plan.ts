/**
 * 「GitHub の今の姿を読んで、次にすることを決める」形の試作（Issue #133）。今の決まり（turn.ts・deadline.ts・run.ts）の隣に置き、
 * 置き換えない。plan は純関数で、台帳（GitHub が知らないことだけ）と今の姿（observe.ts）と今の時刻から、状態の名前・すること・
 * 次に見直す時刻を返す。環境変数も時計も読まない。
 *
 * 決め方（上から順に、最初に当たったもの。場面ごとの枝は持たない）:
 * 1. Issue が閉じている → 終わり。
 * 2. implement:interactive がある → 人が進めている（係は何も起動しない）。
 * 3. 進行中の回の期限（起動を待つ上限・取るまで・生存）が切れていれば、その回を「期限切れ」「起動の失敗」で終える。
 * 4. 人待ち: 台帳の人待ちが、今の姿で原因が消えた（係が出したものだけ）か、人がラベルを外した（係が書き終えた後）なら解く。
 *    解けなければ人待ち。台帳が人待ちでないのに needs:* があれば、人が止めたとして人待ちにする。
 * 5. 進行中の回があれば、その仕事の「中」（実装の回は、PR が開いていれば PR の事実に任せる）。
 * 6. 終わった回の終わり方から、係が出す人待ち（問いで止まった・失敗・期限切れが続いた・起動の失敗）。期限切れが 1 回目なら出し直す。
 * 7. PR の事実: 開いた PR（係の回が無ければ人が進めている）→ チェックの取り消し・落ちた（直しの上限）・通った・まだ。
 *    係の PR がマージされずに閉じた → 人待ち。
 * 8. 合図: refine → リファインメントの待ち。implement:auto と（status:ready か、係がもう着手した）→ 実装の待ち。
 *    係が着手した後で implement:auto が無い → 人待ち（足りないもの）。どれも無ければ人が進めている。
 *
 * 係が出す人待ちは、原因の時刻が、最後に人待ちを解いた時刻より後のときだけ出す（人が解いたものを、同じ原因で出し直さない）。
 * 同じ原因で同じ仕事を 2 度頼まない（直しは、落ちた時刻より後に頼んだ直しがあれば頼まない）。
 */
import { selectToStart, type Owners } from "./gate.ts";
import { labelFlags } from "./labels.ts";
import {
  LABEL_SINK,
  type Mode,
  type Phase,
  type Sink,
  type StatusNames,
  DEFAULT_STATUS_NAMES,
  type WaitKind,
  type Write,
  writesOf,
} from "./label-of.ts";
import type { Check, Observed, ObservedPull } from "./observe.ts";
import type { DoneOutcome } from "./run.ts";
import {
  AI_DEADLINE_MS,
  MAX_EXPIRED,
  MAX_FIRE_WAIT_MS,
  MAX_FIXES,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
} from "./rules.ts";
import type { Limits } from "./ports.ts";
import { initialState } from "./turn.ts";
import type { IssueState, Job, Turn } from "./types.ts";

/** 回の終わり方（Routine の終わり方と、係が決める期限切れ・起動の失敗） */
export type RunEnd = DoneOutcome | "expired" | "fire-failed";

/**
 * 台帳の回の行。requestedAt: 頼んだ・firedAt: 起動した（`/fire` が受けた）・claimedAt: 取った・aliveAt: 最後の生存・
 * end・endedAt: 終わり方と時刻（まだなら null）。pr: 直し・起こし直しの回が向いた PR（直しの回数を、今の PR について数える）
 */
export type RunRow = {
  run: number;
  job: Job;
  owner: string | null;
  pr: number | null;
  requestedAt: number;
  firedAt: number | null;
  claimedAt: number | null;
  aliveAt: number | null;
  end: RunEnd | null;
  endedAt: number | null;
};

/**
 * 人待ちの理由（台帳に持つ）。answer: Routine が問いで止まった・routine-failed: Routine の失敗・expired: 期限切れが続いた・
 * fire-failed: 起動の失敗・check-halted: チェックの取り消し・承認待ち・fix-limit: 直しの上限・ready-failed: Ready の失敗・
 * pr-closed: 係の PR がマージされずに閉じた・human: 人が止めた（人が needs:* を付けた）
 */
export type WaitReason =
  | "answer"
  | "routine-failed"
  | "expired"
  | "fire-failed"
  | "check-halted"
  | "fix-limit"
  | "ready-failed"
  | "pr-closed"
  | "human";

/**
 * 台帳の人待ちの行。since: 入った時刻・labelWrittenAt: 係がラベルを書き終えた時刻（人が止めたときは入った時刻）・
 * releasedAt: 解いた時刻（まだなら null）。解いた行も残す（最後に解いた時刻を読む）
 */
export type WaitRow = {
  reason: WaitReason;
  since: number;
  labelWrittenAt: number | null;
  releasedAt: number | null;
};

/** 台帳（GitHub が知らないことだけ）。通った commit・Approve 待ちの印・前の仕事・期限・PR とラベルの写しは持たない */
export type Ledger = { issue: number; runs: readonly RunRow[]; waits: readonly WaitRow[] };

/** 人待ちの、書き先に出す理由（人が止めたときは、人が付けたものに触らない） */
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
};

/** 係が出した人待ちのうち、頭の commit で両方が通ったら、人がラベルを外さなくても解くもの */
const UNLOCK_ON_PASS: ReadonlySet<WaitReason> = new Set([
  "expired",
  "check-halted",
  "fire-failed",
  "fix-limit",
  "ready-failed",
  "routine-failed",
]);

/**
 * 係がすること（台帳に書くものと、GitHub に書くもの）。
 * fire: Routine の起動を頼む（台帳に回の行を作る）・end-run: 回を期限切れ・起動の失敗で終える（台帳）・
 * wait: 人待ちに入る（台帳）・unwait: 人待ちを解く（台帳）・ready: PR を Ready にする・
 * tell: 人待ちのまま、足りないものを知らせる・labels・status・field: GitHub に書く差分（label-of.ts）
 */
export type PlanAction =
  | { type: "fire"; issue: number; run: number; job: Job; pr: number | null }
  | { type: "end-run"; issue: number; run: number; end: "expired" | "fire-failed"; at: number }
  | { type: "wait"; issue: number; reason: WaitReason; labelWritten: boolean }
  | { type: "unwait"; issue: number }
  | { type: "ready"; issue: number; pr: number; sha: string }
  | { type: "tell"; issue: number; missing: string[] }
  | Write;

/**
 * plan の答え。phase: 状態の名前・wait: 人待ちの理由（人待ちでなければ null。missing は足りないもの）・
 * job: 待ち（関門の前）で、通ったら起動する仕事（待ちでなければ null）・nextAt: 次に見直す時刻（期限が無ければ null）
 */
export type Plan = {
  issue: number;
  phase: Phase;
  wait: WaitReason | "missing" | null;
  job: Job | null;
  actions: PlanAction[];
  nextAt: number | null;
};

/** plan の設定。room: 関門に空きがあるか（待ちなら起動する）・sink: 人待ちの理由と進め方の書き先・statusNames: ステータスの名前 */
export type PlanOptions = { room?: boolean; sink?: Sink; statusNames?: StatusNames };

/** 導いた状態（書くことを決める前） */
type Derived = {
  phase: Phase;
  wait: WaitReason | "missing" | null;
  job: Job | null;
  mode: Mode | null;
  /** 関門を通さずに起動する仕事（出し直し・起こし直し。枠はもう使っている） */
  reissue: Job | null;
  ledger: PlanAction[];
  nextAt: number | null;
};

const max = (...xs: (number | null | undefined)[]): number | null => {
  const ns = xs.filter((x): x is number => typeof x === "number");
  return ns.length === 0 ? null : Math.max(...ns);
};

const halted = (c: Check): boolean => c.state === "cancelled" || c.state === "action_required";

/** 開いた PR の頭の commit で、両方が通った時刻（通っていなければ null） */
function passedAt(pull: ObservedPull | null): number | null {
  if (pull === null || pull.state !== "open") return null;
  if (pull.ci.state !== "success" || pull.review.state !== "success") return null;
  if (pull.changesRequestedAt !== null) return null;
  return max(pull.ci.completedAt, pull.review.completedAt) ?? 0;
}

/** 開いた PR が落ちた時刻（CI・Pullfrog の失敗・変更を求めるレビュー。落ちていなければ null） */
function failedAt(pull: ObservedPull): number | null {
  const ci = pull.ci.state === "failure" ? (pull.ci.completedAt ?? 0) : null;
  const review = pull.review.state === "failure" ? (pull.review.completedAt ?? 0) : null;
  return max(ci, review, pull.changesRequestedAt);
}

/** チェックが取り消し・承認待ちで止まった時刻（止まっていなければ null） */
function haltedAt(pull: ObservedPull): number | null {
  const ci = halted(pull.ci) ? (pull.ci.completedAt ?? 0) : null;
  const review = halted(pull.review) ? (pull.review.completedAt ?? 0) : null;
  return max(ci, review);
}

/** 係の人待ちの原因が、今の姿にまだあるか（無ければ、人がラベルを外さなくても解く） */
function stillCaused(row: WaitRow, obs: Observed): boolean {
  const pull = obs.pull?.state === "open" ? obs.pull : null;
  const passed = passedAt(pull);
  if (UNLOCK_ON_PASS.has(row.reason) && passed !== null && passed > row.since) return false;
  switch (row.reason) {
    case "check-halted":
      return pull !== null && haltedAt(pull) !== null;
    case "fix-limit":
      return pull !== null && failedAt(pull) !== null;
    case "ready-failed":
      return pull !== null && pull.draft && passed !== null;
    case "pr-closed":
      return pull === null;
    default:
      return true;
  }
}

/** 回の期限（起動を待つ上限・取るまで・生存）。期限が過ぎていれば、その終わり方と時刻 */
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

/** 回の終わり方から、係が出す人待ちの理由（出さない終わり方は null） */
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

/** 係が出す人待ち（導いた状態の一部） */
type Raised = Partial<Derived> & { phase: Phase };

/** 状態を導く（書くことは決めない） */
function derive(ledger: Ledger, obs: Observed, now: number): Derived {
  const issue = obs.issue;
  const base = { job: null, mode: null, reissue: null, nextAt: null };
  const ledgerActions: PlanAction[] = [];
  const result = (d: Partial<Derived> & { phase: Phase }): Derived => ({
    ...base,
    wait: null,
    ...d,
    ledger: [...ledgerActions, ...(d.ledger ?? [])],
  });

  // 1. 終わり
  if (!obs.open) return result({ phase: "done" });
  const f = labelFlags(obs.labels);
  // 2. 人が引き取った
  if (f.interactive) return result({ phase: "human-driven" });

  // 3. 進行中の回の期限
  const runs = ledger.runs.toSorted((a, b) => a.run - b.run).map((r) => ({ ...r }));
  const openPull = obs.pull?.state === "open" ? obs.pull : null;
  let last = runs.at(-1) ?? null;
  // 実装の回は、PR が開いたら役目を終えている（終わりの知らせを待たない）
  const handedOver = (r: RunRow) => r.job === "implement" && openPull !== null;
  let active =
    last !== null && last.end === null && last.job !== "rereview" && !handedOver(last)
      ? last
      : null;
  let runNextAt: number | null = null;
  if (active !== null) {
    const due = runDeadline(active);
    if (now >= due.at) {
      active.end = due.end;
      active.endedAt = due.at;
      ledgerActions.push({ type: "end-run", issue, run: active.run, end: due.end, at: due.at });
      active = null;
    } else {
      runNextAt = due.at;
    }
  }
  last = runs.at(-1) ?? null;

  // 4. 人待ち
  const waits = ledger.waits.toSorted((a, b) => a.since - b.since);
  const current = waits.filter((w) => w.releasedAt === null).at(-1) ?? null;
  let lastRelease = max(...waits.map((w) => w.releasedAt)) ?? Number.NEGATIVE_INFINITY;
  const held = f.answer || f.help;
  if (current !== null) {
    const system = current.reason !== "human";
    const causeGone = system && !stillCaused(current, obs);
    const humanReleased = !held && current.labelWrittenAt !== null;
    if (!causeGone && !humanReleased) {
      return result({ phase: "human-wait", wait: current.reason, nextAt: runNextAt });
    }
    ledgerActions.push({ type: "unwait", issue });
    lastRelease = now;
  } else if (held) {
    return result({
      phase: "human-wait",
      wait: "human",
      nextAt: runNextAt,
      ledger: [{ type: "wait", issue, reason: "human", labelWritten: true }],
    });
  }
  /** 係が出す人待ち（原因が、最後に人待ちを解いた時刻より後のときだけ） */
  const raise = (reason: WaitReason, causeAt: number): Raised | null =>
    causeAt > lastRelease
      ? {
          phase: "human-wait",
          wait: reason,
          nextAt: runNextAt,
          ledger: [{ type: "wait", issue, reason, labelWritten: false }],
        }
      : null;

  // 5. 進行中の回
  if (active !== null) return result({ phase: phaseOfJob[active.job], nextAt: runNextAt });

  // 6. 終わった回の終わり方
  if (last !== null && last.end !== null && last.endedAt !== null && last.job !== "rereview") {
    const passed = passedAt(openPull);
    const cleared = passed !== null && passed > last.endedAt;
    if (last.end === "expired") {
      if (expiredTail(runs) < MAX_EXPIRED) {
        return result({
          phase: phaseOfJob[last.job],
          reissue: last.job,
          nextAt: now + START_DEADLINE_MS,
        });
      }
      const waited = cleared ? null : raise("expired", last.endedAt);
      if (waited) return result(waited);
    }
    const reason = WAIT_OF_END[last.end];
    if (reason !== undefined && !(cleared && UNLOCK_ON_PASS.has(reason))) {
      const waited = raise(reason, last.endedAt);
      if (waited) return result(waited);
    }
  }

  // 7. PR の事実
  const mine = runs.some((r) => r.job === "implement");
  if (openPull !== null) {
    if (!mine) return result({ phase: "human-driven" });
    return result(pullPhase(runs, openPull, now, lastRelease, raise));
  }
  const pull = obs.pull;
  const merged = pull?.state === "merged";
  if (pull !== null && pull.state === "closed" && mine && pull.closedAt !== null) {
    const lastImplement = max(
      ...runs.filter((r) => r.job === "implement").map((r) => r.requestedAt),
    );
    if (pull.closedAt > (lastImplement ?? 0)) {
      const waited = raise("pr-closed", pull.closedAt);
      if (waited) return result(waited);
    }
  }
  if (last?.end === "pr-created" && pull === null) return result({ phase: "review-wait" });

  // 8. 合図
  const started = runs.length > 0 && !merged;
  if (started && last?.end === "refined") {
    const mode = f.auto ? null : "auto";
    return result({ phase: "implement-wait", job: "implement", mode });
  }
  if (started && last?.end === "refined-interactive")
    return result({ phase: "human-driven", mode: "human" });
  if (f.refine) return result({ phase: "refine-wait", job: "refine" });
  if (f.auto && (f.ready || started)) return result({ phase: "implement-wait", job: "implement" });
  if (started) return result({ phase: "human-wait", wait: "missing" });
  return result({ phase: "human-driven" });
}

/** 開いた係の PR の事実から、状態を導く */
function pullPhase(
  runs: readonly RunRow[],
  pull: ObservedPull,
  now: number,
  lastRelease: number,
  raise: (reason: WaitReason, causeAt: number) => Raised | null,
): Raised {
  const halt = haltedAt(pull);
  if (halt !== null) {
    const waited = raise("check-halted", halt);
    if (waited) return waited;
  }
  const failed = failedAt(pull);
  if (failed !== null) {
    const asked = max(
      ...runs.filter((r) => r.job === "fix" && r.pr === pull.number).map((r) => r.requestedAt),
    );
    if (asked === null || asked < failed) {
      const fixes = runs.filter((r) => r.job === "fix" && r.pr === pull.number).length;
      if (fixes >= MAX_FIXES) {
        const waited = raise("fix-limit", failed);
        if (waited) return waited;
      }
      return { phase: "fix-wait", job: "fix" };
    }
  }
  if (passedAt(pull) !== null) return { phase: "approve-wait" };
  // レビュー待ち: 動かないまま OUTSIDE_DEADLINE_MS が過ぎたら、レビューを起こし直す（2 回めは人待ち）
  const lastMove =
    max(
      ...runs.flatMap((r) => [r.requestedAt, r.claimedAt, r.endedAt]),
      Number.isFinite(lastRelease) ? lastRelease : null,
    ) ?? now;
  const due = lastMove + OUTSIDE_DEADLINE_MS;
  if (now < due) return { phase: "review-wait", nextAt: due };
  const lastWork = max(...runs.filter((r) => r.job !== "rereview").map((r) => r.requestedAt)) ?? 0;
  const rereviews = runs.filter((r) => r.job === "rereview" && r.requestedAt >= lastWork).length;
  if (rereviews + 1 >= MAX_EXPIRED || pull.review.state === "success") {
    const waited = raise("expired", due);
    if (waited) return waited;
    return { phase: "review-wait", nextAt: null };
  }
  return { phase: "review-wait", reissue: "rereview", nextAt: now + OUTSIDE_DEADLINE_MS };
}

/** 次の回の番号 */
const nextRun = (ledger: Ledger): number => (max(...ledger.runs.map((r) => r.run)) ?? 0) + 1;

/** 回が向く PR（直し・起こし直しは今開いている PR。ほかは null） */
const pullOf = (job: Job, obs: Observed): number | null =>
  (job === "fix" || job === "rereview") && obs.pull?.state === "open" ? obs.pull.number : null;

/**
 * 1 つの Issue を決める（plan）。台帳・今の姿・今の時刻から、状態の名前・すること・次に見直す時刻を返す。
 * 待ち（関門の前）は、room が true なら起動する（関門をまたいで数えるのは planAll）。
 * 書くことは、今の姿との差分だけ（label-of.ts）
 */
export function plan(ledger: Ledger, obs: Observed, now: number, options: PlanOptions = {}): Plan {
  const sink = options.sink ?? LABEL_SINK;
  const d = derive(ledger, obs, now);
  const actions: PlanAction[] = [...d.ledger];
  const fire = d.reissue ?? (options.room !== false ? d.job : null);
  if (fire !== null) {
    actions.push({
      type: "fire",
      issue: obs.issue,
      run: nextRun(ledger),
      job: fire,
      pr: pullOf(fire, obs),
    });
  }
  if (d.phase === "approve-wait" && obs.pull?.draft) {
    actions.push({ type: "ready", issue: obs.issue, pr: obs.pull.number, sha: obs.pull.headSha });
  }
  if (d.wait === "missing")
    actions.push({ type: "tell", issue: obs.issue, missing: missingOf(obs) });
  const wait = d.wait === null || d.wait === "missing" ? null : WAIT_KIND[d.wait];
  actions.push(
    ...writesOf(
      { phase: d.phase, wait, mode: d.mode },
      obs,
      sink,
      options.statusNames ?? DEFAULT_STATUS_NAMES,
    ),
  );
  return { issue: obs.issue, phase: d.phase, wait: d.wait, job: d.job, actions, nextAt: d.nextAt };
}

/** 係が続けるのに足りない、人が付けるラベル */
function missingOf(obs: Observed): string[] {
  const f = labelFlags(obs.labels);
  return f.auto ? [] : ["implement:auto"];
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
    passed: p.phase === "approve-wait",
  };
}

/**
 * 開いている Issue をまとめて決める。関門（gate.ts の selectToStart。人ごとの上限と全体の上限）を、導いた状態から回す。
 * 作業中に数えるのは、リファインメント中・実装中・直し中と、Approve 待ちでない PR（レビュー待ち）。
 * 直しの待ちは待ちとして数えない（数えると、自分の枠で自分が止まる）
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
