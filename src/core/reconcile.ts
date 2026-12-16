import { isOwnPull, issueOfBranch } from "./github.ts";
import {
  humanHeld,
  LABELS,
  type LabelFlags,
  labelFlags,
  OLD_LABELS,
  startSignal,
} from "./labels.ts";
import { DEFAULT_NAMING, isCiCheck, type Naming } from "./naming.ts";
import { STATUS_LABELS } from "./rules.ts";
import { decide, initialState } from "./turn.ts";
import type { IssueState, StatusLabel, Turn, TurnEvent } from "./types.ts";

/** 開いている Issue の姿（GitHub の API から読んだ素の値） */
export type IssueView = { issue: number; labels: string[] };

/** CI のチェック（設定の名前。既定は rules.ts の CI_CHECK_NAMES）の結論。unknown: 読んでいない・チェックが無い */
export type CiConclusion = "success" | "failure" | "pending" | "unknown";

/** PR の姿。issue は PR のブランチの名前（設定のブランチの形。既定は `claude/issue-<番号>`）から引いた Issue の番号 */
export type PrView = {
  pr: number;
  issue: number;
  open: boolean;
  draft: boolean;
  merged: boolean;
  sha: string | null;
  ci: CiConclusion;
  /** マージされた時刻（UNIX 時刻のミリ秒。マージされていない・読めなければ null か無し。Issue #126） */
  mergedAt?: number | null;
};

/**
 * 終わりにしてよいマージか（Issue #126 の R6）。開き直した Issue（reopenedAt がある）は、それより後にマージされた PR だけで
 * 終わりにする（開き直す前のマージで、終わりに戻さない。マージの時刻が読めない PR も数えない）
 */
const mergedSince = (p: PrView, reopenedAt: number | null): boolean =>
  p.merged &&
  (reopenedAt === null ||
    (p.mergedAt !== undefined && p.mergedAt !== null && p.mergedAt > reopenedAt));

/**
 * GitHub の今の姿。closed: Issue ごとに読み直して、閉じていると確かめた Issue の番号。
 * 開いている一覧に無いことだけでは「閉じた」とみなさない（ページ送りの途中で 1 件繰り上がると、
 * 開いている Issue がどのページでも読まれないことがある）。
 * reopened: 終わりの番の Issue のうち、Issue ごとに読み直して開いていると確かめたものの番号（Issue #126 の R6。無ければ空）。
 *   一覧だけで開き直しとみなさない（一覧を読んだ後・指揮の状態を読む前に閉じた Issue を、終わりから出さないため）。
 */
export type GithubView = {
  issues: IssueView[];
  closed: number[];
  prs: PrView[];
  reopened?: number[];
};

/**
 * 食い違い。fix: 指揮に出来事として渡して直す・record: 記録だけ（指揮を変えない）。
 * from は今の番（指揮が知らない Issue は人の番）、to は直した後の番（記録だけなら null）。
 */
export type Finding = {
  issue: number;
  kind: "fix" | "record";
  reason: string;
  from: Turn;
  to: Turn | null;
  event: TurnEvent | null;
};

const FAILED = new Set(["failure", "timed_out"]);

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const pos = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;

/**
 * `GET /repos/{owner}/{repo}/issues?state=open` の答え（配列）を、開いている Issue の姿に直す。
 * PR（`pull_request` を持つ行）と、形の合わない行は捨てる。ラベルの名前だけを読む（本文・題は読まない）。
 */
export function parseIssues(json: unknown): IssueView[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((row): IssueView[] => {
    const r = obj(row);
    const issue = pos(r?.["number"]);
    if (r === null || issue === null || r["pull_request"] !== undefined) return [];
    const raw = r["labels"];
    const labels = Array.isArray(raw)
      ? raw.flatMap((l) => {
          const name = obj(l)?.["name"];
          return typeof name === "string" ? [name] : [];
        })
      : [];
    return [{ issue, labels }];
  });
}

/** ISO 8601 の時刻を UNIX 時刻のミリ秒に（読めなければ null） */
const msOf = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};

/**
 * `GET /repos/{owner}/{repo}/pulls?state=all` の答え（配列）を、PR の姿に直す。
 * ブランチの名前から Issue を引けない PR・fork から出た PR（isOwnPull でない）は捨てる。CI の結論は、ここでは unknown（別に読む）。
 */
export function parsePulls(json: unknown, naming: Naming = DEFAULT_NAMING): PrView[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((row): PrView[] => {
    const r = obj(row);
    const pr = pos(r?.["number"]);
    const head = obj(r?.["head"]);
    const issue = issueOfBranch(head?.["ref"], naming);
    if (r === null || pr === null || issue === null || !isOwnPull(r)) return [];
    const sha = head?.["sha"];
    return [
      {
        pr,
        issue,
        open: r["state"] === "open",
        draft: r["draft"] === true,
        merged: typeof r["merged_at"] === "string",
        sha: typeof sha === "string" ? sha : null,
        ci: "unknown",
        mergedAt: msOf(r["merged_at"]),
      },
    ];
  });
}

/**
 * `GET /repos/{owner}/{repo}/commits/{ref}/check-runs` の答えから、CI のチェックの結論を決める。
 * CI のチェックが 1 つでも failure か timed_out なら failure、全部が終わって success なら success、
 * 終わっていないものがあれば pending、CI のチェックが無ければ unknown。
 */
export function ciConclusion(json: unknown, naming: Naming = DEFAULT_NAMING): CiConclusion {
  const runs = obj(json)?.["check_runs"];
  if (!Array.isArray(runs)) return "unknown";
  const ci = runs.flatMap((run) => {
    const r = obj(run);
    return r !== null && isCiCheck(r["name"], naming) ? [r] : [];
  });
  if (ci.length === 0) return "unknown";
  if (ci.some((r) => FAILED.has(String(r["conclusion"])))) return "failure";
  if (ci.every((r) => r["status"] === "completed" && r["conclusion"] === "success")) {
    return "success";
  }
  return "pending";
}

/**
 * `GET /repos/{owner}/{repo}/issues/{n}` の答えから、Issue が閉じているか。
 * 閉じた Issue なら true、開いている・PR・形が合わないなら false（読めないものは閉じたとしない）。
 */
export function isClosedIssue(json: unknown): boolean {
  const r = obj(json);
  return r !== null && r["pull_request"] === undefined && r["state"] === "closed";
}

/** 閉じたかを読み直す Issue: 指揮が知っている終わりでない Issue のうち、開いている一覧に無いもの（番号の小さい順） */
export function closeCandidates(
  states: readonly IssueState[],
  issues: readonly IssueView[],
): number[] {
  const open = new Set(issues.map((v) => v.issue));
  return states
    .filter((s) => s.turn !== "done" && !open.has(s.issue))
    .map((s) => s.issue)
    .toSorted((a, b) => a - b);
}

/**
 * 開き直したかを読み直す Issue: 指揮が終わりの番としている Issue のうち、開いている一覧にあるもの（番号の小さい順。
 * Issue #126 の R6）
 */
export function reopenCandidates(
  states: readonly IssueState[],
  issues: readonly IssueView[],
): number[] {
  const open = new Set(issues.map((v) => v.issue));
  return states
    .filter((s) => s.turn === "done" && open.has(s.issue))
    .map((s) => s.issue)
    .toSorted((a, b) => a - b);
}

/** `GET /repos/{owner}/{repo}/issues/{n}` の答えが、開いている Issue か（PR は Issue でない） */
export function isOpenIssue(json: unknown): boolean {
  const r = obj(json);
  return r !== null && r["pull_request"] === undefined && r["state"] === "open";
}

/** CI の結論を読む PR（指揮が外の番としている Issue の、開いている PR だけ。CI の結論は外の番の記録にしか使わない） */
export function prsNeedingCi(states: readonly IssueState[], prs: readonly PrView[]): PrView[] {
  const outside = new Set(states.filter((s) => s.turn === "outside").map((s) => s.issue));
  return prs.filter((p) => p.open && p.sha !== null && outside.has(p.issue));
}

const fix = (state: IssueState, reason: string, event: TurnEvent): Finding => {
  const step = decide(state, event);
  if (!step.accepted) {
    return {
      issue: state.issue,
      kind: "record",
      reason: `${reason}:not-accepted`,
      from: state.turn,
      to: null,
      event: null,
    };
  }
  return { issue: state.issue, kind: "fix", reason, from: state.turn, to: step.state.turn, event };
};
const record = (state: IssueState, reason: string): Finding => ({
  issue: state.issue,
  kind: "record",
  reason,
  from: state.turn,
  to: null,
  event: null,
});

/** まだ一度も着手していない人の番（関門を通ったことが無く、直し待ちの期限も無い） */
const neverStarted = (s: IssueState): boolean =>
  s.turn === "human" && s.run === 0 && s.deadline === null;

/**
 * 指揮のいちばん新しいラベルの写しを、GitHub を読む前に書き終えているか（settledAt はその時刻。影の間・まだなら undefined）。
 * 書き終えた後に残っているラベルは、人が付けた（付け直した）ものと読める。
 */
const settledBefore = (settledAt: number | undefined, at: number): boolean =>
  settledAt !== undefined && settledAt <= at;

/**
 * 整えが止まった後（人の番・前の仕事が整え）に、人が refine を付け直したと読めるか。
 * 指揮が止めたときに写した needs:answer・needs:help を人が外していて（質問に答えた）、着手の合図もそろっていないときだけ、
 * 付け直したと読む（旧ラベル refine:auto は、前の決まりでは指揮が外さなかったので、付いていることだけでは付け直しと見分けられない）。
 */
const refineAgain = (state: IssueState, f: LabelFlags): boolean =>
  state.work === "refine" && state.run > 0 && f.refine && !f.ready && !humanHeld(f);

/**
 * 指揮が自分で写した待ちのラベル（status:ready か refine。整え終えたとき・人の番から待ちに戻したとき）を、GitHub を読む前に
 * 書き終えていないか。ownReady の値は、その写しを書き終えた時刻（まだなら null）。指揮のいちばん新しい写しが待ちのラベルでなければ、表に無い。
 */
const ownReadyUnwritten = (ownReadyAt: number | null | undefined, at: number): boolean =>
  ownReadyAt !== undefined && (ownReadyAt === null || ownReadyAt > at);

function judge(
  state: IssueState,
  known: boolean,
  view: IssueView | undefined,
  prs: readonly PrView[],
  closed: boolean,
  at: number,
  settledAt: number | undefined,
  ownReadyAt: number | null | undefined,
  reopened = false,
): Finding | null {
  if (state.turn === "done") {
    if (!known || !view) return null;
    // 終わった Issue が開いている（開き直した Webhook を落とした。Issue #126 の R6）。マージされた PR がある Issue は、
    // 開き直しとマージを見分けられないので記録だけ（下の merged の直しと行き来しないため）。
    // Issue ごとに読み直して開いていると確かめたものだけを直す（一覧を読んだ後に閉じた Issue で、起動しないため）
    if (prs.some((p) => p.merged)) return record(state, "reopened");
    if (!reopened) return record(state, "reopened-unverified");
    const flags = labelFlags(view.labels);
    const held = humanHeld(flags);
    return fix(state, "reopened", {
      type: "reopened",
      go: !held && startSignal(flags),
      refine: !held && flags.refine,
      at,
    });
  }
  if (known && prs.some((p) => mergedSince(p, state.reopenedAt))) {
    return fix(state, "merged", { type: "merged", at });
  }
  if (!view) {
    return known && closed ? fix(state, "closed", { type: "closed", at }) : null;
  }
  const f = labelFlags(view.labels);
  const go = startSignal(f);
  const openPrs = prs.filter((p) => p.open);
  // 前の仕事・次の仕事が直し（fix）の人の番・待ちの番で、開いた PR が無く、マージされずに閉じた PR がある → pr-closed
  // （PR が閉じた Webhook を落とした。閉じた PR に直しを起動しないよう、仕事を implement に替える）
  const idle = (state.turn === "human" && state.deadline === null) || state.turn === "waiting";
  if (idle && state.work === "fix" && openPrs.length === 0 && prs.some((p) => !p.merged)) {
    return fix(state, "pr-closed", { type: "pr-closed", at });
  }
  switch (state.turn) {
    case "waiting":
      if (f.answer) return fix(state, "blocked", { type: "blocked", at });
      if (f.help) return fix(state, "hold", { type: "hold", at });
      if (state.work === "refine") {
        // 整えの待ち: 着手の合図がそろっていれば整えを飛ばす（出来事を落とした）、refine が無ければ人の番に戻す
        if (go) return fix(state, "ready", { type: "ready", at });
        if (!f.refine) {
          // 人の番から整えの待ちに戻して指揮が写した refine が、まだ GitHub に書かれていない
          if (ownReadyUnwritten(ownReadyAt, at)) return record(state, "refine-unwritten");
          return fix(state, "unrefine", { type: "unrefine", at });
        }
        return openPrs.length > 0 ? record(state, "waiting-with-pr") : null;
      }
      if (!go) {
        // 指揮が写した status:ready（と implement:auto）が、まだ GitHub に書かれていない（影の間・キューの遅れ）。人が外したのと見分けられない
        if (ownReadyUnwritten(ownReadyAt, at)) return record(state, "ready-unwritten");
        return fix(state, "unready", { type: "unready", at });
      }
      return openPrs.length > 0 ? record(state, "waiting-with-pr") : null;
    case "human":
      // まだ一度も着手していない Issue に refine があり、着手の合図・人の番のラベル・開いた PR が無い → 整えの待ちへ（出来事を落とした）
      if (!go && !humanHeld(f) && f.refine && neverStarted(state) && openPrs.length === 0) {
        return fix(state, "refine", { type: "refine", at });
      }
      // 整えが止まった後に、人が refine を付け直した（ready-again と同じく、指揮のいちばん新しい写しを書き終えた後だけ）
      if (refineAgain(state, f) && openPrs.length === 0 && state.deadline === null) {
        return settledBefore(settledAt, at)
          ? fix(state, "refine-again", { type: "refine", at })
          : record(state, "refine-after-start");
      }
      if (!go) return null;
      if (openPrs.length > 0) return record(state, "ready-with-pr");
      if (neverStarted(state)) return fix(state, "ready", { type: "ready", at });
      // 着手したことがある Issue は、指揮のいちばん新しい写し（status:ready を外す）を GitHub に書き終えた後に、
      // 人がそろえ直した着手の合図だけを直す（書く前・影の間に残っている status:ready は、そろえ直しと見分けられない）
      if (settledBefore(settledAt, at)) {
        return fix(state, "ready-again", { type: "ready", at });
      }
      return record(state, "ready-after-start");
    case "ai":
    case "outside":
      if (f.answer) return record(state, "blocked-label");
      if (state.turn === "ai") return null;
      if (openPrs.length === 0) return record(state, "outside-without-pr");
      return openPrs.some((p) => p.ci === "failure") ? record(state, "ci-failed") : null;
  }
}

/**
 * GitHub の今の姿と指揮の状態を突き合わせ、食い違いを返す（食い違いの無い Issue は返さない）。at は直す出来事の時刻。
 * settled は、指揮のいちばん新しいラベルの写しを GitHub に書き終えた Issue と、その時刻（影の間は空）。
 * ownReady は、指揮のいちばん新しい写しが待ちのラベル（status:ready か refine）を付けるものの Issue と、それを書き終えた時刻（まだなら null）。
 * ラベルは Issue #66 の組で読む（旧ラベルは新しいラベルとして読む。core/labels.ts）。「着手の合図」は、status:ready と implement:auto が
 * そろい、implement:interactive と人の番のラベル（needs:answer・needs:help）が無いこと。
 * 直すのは、指揮が古いと言い切れるものだけ:
 * - 終わりの番の Issue が開いていて、マージされた PR が無く、Issue ごとに読み直して開いていると確かめた → reopened
 *   （開き直した Webhook を落とした。Issue #126 の R6。マージされた PR があれば記録 reopened、読み直していなければ記録
 *   reopened-unverified だけ）
 * - 紐づく PR がマージされた（指揮が知っている Issue で、終わりの番でない）→ merged
 * - Issue が閉じた（開いている一覧に無く、Issue ごとに読み直して閉じていると確かめたものだけ）→ closed
 * - 待ちの番で、needs:answer がある → blocked。needs:help がある → hold
 * - 実装・直しの待ちで、着手の合図がそろっていない → unready
 *   （ただし、指揮が写した status:ready を、まだ書き終えていなければ記録だけ。ownReady）
 * - 整えの待ちで、着手の合図がそろっている → ready（実装へ。整えを飛ばす）。refine が無い → unrefine
 *   （ただし、指揮が写した refine を、まだ書き終えていなければ記録だけ。ownReady）
 * - まだ一度も着手していない人の番で、refine があり、着手の合図・人の番のラベル・開いた PR が無い → refine
 * - まだ一度も着手していない人の番（指揮が知らない Issue を含む）で、着手の合図がそろい、開いた PR が無い → ready
 * - 着手したことのある人の番で、着手の合図がそろい、開いた PR が無く、指揮のいちばん新しい写し（人の番にするときの写し
 *   needs:answer・needs:help は、どれも status:ready を外す）を GitHub を読む前に書き終えている
 *   → ready-again（人がそろえ直した。Webhook を落としても 1 時間以内に番が合う）
 * - 整えが止まった後の人の番（前の仕事が整え）で、refine があり、status:ready・人の番のラベル・開いた PR が無く、
 *   指揮のいちばん新しい写しを GitHub を読む前に書き終えている → refine-again
 *   （人が質問に答えて refine を付け直した。書き終える前は記録 refine-after-start だけ）
 * - 前の仕事・次の仕事が直し（fix）の人の番・待ちの番で、開いた PR が無く、マージされずに閉じた PR がある → pr-closed
 *   （仕事を implement に替える。閉じた PR に直しを起動しない）
 * 人が needs:* を外したこと（resume）は直さない（人の番のまま。外したことを、ラベルの今の姿だけからは見分けられない）。
 * AI の番・外の番は、GitHub の姿だけを根拠に巻き戻さない（指揮のほうが新しいことがある。影の間はラベルを写さないので、
 * ラベルが指揮の番に追いつかないこともある）。食い違いは記録だけにする。
 * 直す出来事が decide で受けられないときも、記録だけにする（理由に `:not-accepted` を付ける）。
 */
export function reconcile(
  states: readonly IssueState[],
  view: GithubView,
  at: number,
  settled: ReadonlyMap<number, number> = new Map(),
  ownReady: ReadonlyMap<number, number | null> = new Map(),
): Finding[] {
  const byIssue = new Map(states.map((s) => [s.issue, s]));
  const openIssues = new Map(view.issues.map((v) => [v.issue, v]));
  const closedIssues = new Set(view.closed);
  const reopenedIssues = new Set(view.reopened ?? []);
  const issues = new Set([...byIssue.keys(), ...openIssues.keys()]);
  const findings: Finding[] = [];
  for (const issue of [...issues].toSorted((a, b) => a - b)) {
    const known = byIssue.get(issue);
    const prs = view.prs.filter((p) => p.issue === issue);
    const found = judge(
      known ?? initialState(issue),
      known !== undefined,
      openIssues.get(issue),
      prs,
      closedIssues.has(issue),
      at,
      settled.get(issue),
      ownReady.get(issue),
      reopenedIssues.has(issue),
    );
    if (found) findings.push(found);
  }
  return findings;
}

/** 突き合わせの出来事の時刻。GitHub を読み始めた時刻を秒に切り捨て、さらに 1 秒前にする */
export function reconcileEventTime(readStartedAt: number): number {
  return Math.floor(readStartedAt / 1000) * 1000 - 1000;
}

/** 突き合わせの時間帯（毎時。Cron の予定の時刻を時に切り捨てた時刻） */
export function reconcileWindow(scheduledTime: number): number {
  return Math.floor(scheduledTime / 3_600_000) * 3_600_000;
}

/** 突き合わせで直す出来事の配送の ID。同じ時間帯・同じ Issue・同じ理由なら同じ ID になり、指揮が 2 回めを捨てる */
export function reconcileDeliveryId(window: number, finding: Finding): string {
  return `reconcile:${new Date(window).toISOString()}:${finding.issue}:${finding.reason}`;
}

/**
 * 旧ラベルを新しいラベルに写す頼み（GitHub への写し。add: 付ける新しいラベル・remove: 外す旧ラベル）。
 * 番のラベルの写しの 1 つとして送る（指揮が写しの番号を付け、書く前に今の番に合うかを確かめる）。
 */
export type Relabel = { issue: number; add: StatusLabel[]; remove: StatusLabel[] };

/**
 * 開いている Issue に残った旧ラベル（refine:auto・status:blocked-question・status:needs-human）を、新しいラベルに写す頼みを決める。
 * 旧ラベルは外し、今の番に合うときだけ新しいラベルを付ける（合わない旧ラベルは、前の番の残りなので外すだけ）:
 * - status:blocked-question → needs:answer、status:needs-human → needs:help（人の番のときだけ）
 * - refine:auto → refine（整えの待ち・まだ取られていない整えの回・まだ一度も着手していない人の番のときだけ。整えに着手した後の
 *   refine:auto は、前の決まりで指揮が外さなかった残りなので外すだけ。付け直すと、整えのやり直しと読まれる）
 * 新しいラベルがもう付いていれば、付けない。旧ラベルの無い Issue は返さない（番号の小さい順）。
 */
export function relabels(states: readonly IssueState[], issues: readonly IssueView[]): Relabel[] {
  const byIssue = new Map(states.map((s) => [s.issue, s]));
  return issues
    .toSorted((a, b) => a.issue - b.issue)
    .flatMap((view): Relabel[] => {
      const remove = view.labels.filter((l): l is StatusLabel => l in OLD_LABELS);
      if (remove.length === 0) return [];
      const state = byIssue.get(view.issue) ?? initialState(view.issue);
      const refining =
        state.work === "refine" && (state.phase === "waiting" || state.phase === "starting");
      const fits = (label: StatusLabel): boolean => {
        if (label === LABELS.refine) return refining || neverStarted(state);
        return state.turn === "human";
      };
      const add = [...new Set(remove.map((l) => OLD_LABELS[l] as StatusLabel))].filter(
        (l) => fits(l) && !view.labels.includes(l),
      );
      return [{ issue: view.issue, add, remove }];
    });
}

/**
 * 閉じた Issue に残った番のラベルを探すときに読むラベル（Issue #97。rules.ts の STATUS_LABELS と同じ。旧ラベルと refine も含む）。
 * GitHub の一覧の labels はすべてを持つ Issue に絞る（どれかでなく）ので、ラベルごとに 1 回読む
 */
export const DONE_LABELS: readonly StatusLabel[] = STATUS_LABELS;

/**
 * `GET /repos/{owner}/{repo}/issues?state=closed&labels=...` の答え（配列）を、閉じた Issue の姿に直す。
 * 閉じていると書かれた行（state が closed）だけを残す（PR と形の合わない行は parseIssues と同じく捨てる）
 */
export function parseClosedIssues(json: unknown): IssueView[] {
  if (!Array.isArray(json)) return [];
  return parseIssues(json.filter((row) => obj(row)?.["state"] === "closed"));
}

/**
 * 閉じた Issue に残った番のラベル（status:ready・status:in-progress・needs:answer・needs:help・refine と旧ラベル）を外す頼みを決める
 * （Issue #97。終わったときの写しを落とした・あきらめた Issue や、決まりより前に終わった Issue の残りを片付ける）。
 * 付けるものは無い。implement:auto・implement:interactive は残す。
 * 指揮が終わりの番（done）と知っている Issue と、指揮の知らない Issue だけを返す。指揮がまだ終わりと知らない Issue は、
 * 突き合わせの「閉じた」の直し（指揮が終わりの番にするときに、同じラベルを外す写しを出す）に任せる。
 * 同じ Issue が何度出てきても 1 つにまとめる（番号の小さい順）。
 */
export function doneRelabels(
  states: readonly IssueState[],
  closed: readonly IssueView[],
): Relabel[] {
  const byIssue = new Map(states.map((s) => [s.issue, s]));
  const labels = new Map<number, Set<string>>();
  for (const view of closed) {
    const set = labels.get(view.issue) ?? new Set<string>();
    for (const l of view.labels) set.add(l);
    labels.set(view.issue, set);
  }
  return [...labels]
    .toSorted(([a], [b]) => a - b)
    .flatMap(([issue, names]): Relabel[] => {
      const state = byIssue.get(issue);
      if (state !== undefined && state.turn !== "done") return [];
      const remove = DONE_LABELS.filter((l) => names.has(l));
      return remove.length === 0 ? [] : [{ issue, add: [], remove }];
    });
}
