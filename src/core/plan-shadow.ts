/**
 * 影の記録（Issue #133）のための純関数。指揮の今の台帳（今の決まりの形）を、plan の台帳（GitHub が知らないことだけ）に写し、
 * 今の決まりの状態を、状態の名前に直す。GitHub も Cloudflare も読まない。
 *
 * 写しは近いものにとどまる（今の台帳は、plan の台帳の項目を全部は持たない）:
 * - 回の行は、起動の記録（fires）と取った記録（claims）から作る。どちらにも無い今の回（影のときは起動の記録が無い）は、
 *   今の番の期限から頼んだ時刻を戻して作る。
 * - 終わり方の無い前の回は、次の回を頼んだ時刻に「期限切れ」で終えたものとする（出し直し・やり直しを見分けない）。
 * - 生存の時刻は、取った回の期限（生存のたびに延びる）から AI_DEADLINE_MS を引いたもの。
 * - 人待ちの行は、今の人の番の入り（human_entries）だけ。理由は Slack の知らせの理由からの近いもの。解いた行・入ったときの
 *   頭の commit・知らせた時刻は持たない。
 * - 回の行の頭の commit は持たない（同じ頭に直しを 2 度頼まないの見分けは、影では効かない）。PR を作った回の PR の番号は、
 *   その回に結んだ PR の版（pull_revisions の run）から。無ければ、いちばん新しい PR。止めた回は無い（今の決まりは止めない）。
 * - 頭の commit を最初に見た時刻は、指揮の PR の版の記録（pull_revisions の first_seen_at）。
 * - 仕事のまとまりの終わりは、今の番が終わりのときだけ、最後の回の後に置く（開き直した後の Issue は、まとまりの終わりを持たない）。
 * - 解いた人待ちの行を持たないので、人が解いた原因で、plan が人待ちを出し直すことがある。
 */
import type { Phase } from "./label-of.ts";
import type { Ledger, RunEnd, RunRow, WaitReason, WaitRow } from "./plan.ts";
import { AI_DEADLINE_MS, START_DEADLINE_MS } from "./rules.ts";
import type { DoneOutcome } from "./run.ts";
import type { HumanReason } from "./slack.ts";
import type { IssueState, Job } from "./types.ts";

/** 指揮の起動の記録の 1 行 */
export type FireRecord = {
  run: number;
  job: Job;
  status: "pending" | "fired" | "failed";
  startedAt: number | null;
  updatedAt: number;
};

/** 指揮の取った記録の 1 行 */
export type ClaimRecord = {
  run: number;
  job: Job;
  claimedAt: number;
  outcome: DoneOutcome | null;
  doneAt: number | null;
};

/** 指揮の人の番の入り（今の入りだけ）と、いちばん新しいラベルの写しを書き終えた時刻 */
export type HumanRecord = { reason: HumanReason | null; since: number };

/** 指揮の台帳の、1 つの Issue の分 */
export type DirectorRows = {
  issue: number;
  state: IssueState | null;
  fires: readonly FireRecord[];
  claims: readonly ClaimRecord[];
  human: HumanRecord | null;
  /** いちばん新しいラベルの写しを書き終えた時刻（まだ・無ければ null） */
  labelWrittenAt: number | null;
  runOwner: string | null;
  /** 指揮が見た PR の版（PR・頭の commit・最初に見た時刻・その版を結んだ回） */
  heads: readonly { pr: number; sha: string; firstSeenAt: number; run?: number | null }[];
};

/** Slack の知らせの理由から、人待ちの理由へ（近いもの。help は、どの「助けが要る」かを持たないので Routine の失敗として読む） */
const WAIT_OF_HUMAN: Readonly<Record<HumanReason, WaitReason>> = {
  answer: "answer",
  help: "routine-failed",
  expired: "expired",
  fire: "fire-failed",
  "pr-closed": "pr-closed",
  approval: "human",
  approve: "human",
  interactive: "human",
  missing: "missing",
  other: "human",
};

/** 今の回の仕事（今の決まりの run.ts の jobOf と同じく、外の番はレビューの起こし直し） */
const jobOfState = (state: IssueState): Job => (state.turn === "outside" ? "rereview" : state.work);

/** 指揮の台帳を、plan の台帳に写す */
export function ledgerOf(rows: DirectorRows): Ledger {
  const byRun = new Map<number, RunRow>();
  const row = (run: number, job: Job): RunRow => {
    const found = byRun.get(run);
    if (found) return found;
    const made: RunRow = {
      run,
      job,
      owner: null,
      pr: null,
      sha: null,
      requestedAt: 0,
      firedAt: null,
      claimedAt: null,
      aliveAt: null,
      end: null,
      endedAt: null,
      madePr: null,
    };
    byRun.set(run, made);
    return made;
  };
  for (const f of rows.fires) {
    const r = row(f.run, f.job);
    r.requestedAt = f.startedAt ?? f.updatedAt;
    if (f.status === "fired") r.firedAt = f.updatedAt;
    if (f.status === "failed") {
      r.end = "fire-failed";
      r.endedAt = f.updatedAt;
    }
  }
  for (const c of rows.claims) {
    const r = row(c.run, c.job);
    if (r.requestedAt === 0) r.requestedAt = c.claimedAt;
    r.firedAt ??= r.requestedAt;
    r.claimedAt = c.claimedAt;
    if (c.outcome !== null) {
      r.end = c.outcome;
      r.endedAt = c.doneAt ?? c.claimedAt;
    }
  }
  const state = rows.state;
  if (state !== null && state.run > 0 && (state.turn === "ai" || state.turn === "outside")) {
    const r = row(state.run, jobOfState(state));
    if (r.requestedAt === 0) {
      r.requestedAt =
        state.turn === "ai" && !state.claimed && state.deadline !== null
          ? state.deadline - START_DEADLINE_MS
          : 0;
      r.firedAt = r.requestedAt;
    }
    if (state.turn === "ai" && state.claimed && state.deadline !== null) {
      r.aliveAt = state.deadline - AI_DEADLINE_MS;
    }
    r.owner = rows.runOwner;
  }
  // 外の番の Issue で、実装の回の記録が無い（影のとき・記録より前の回）: 係の PR とわかるよう、PR を作った実装の回を置く
  if (
    state !== null &&
    state.turn === "outside" &&
    ![...byRun.values()].some((r) => r.job === "implement")
  ) {
    byRun.set(0, { ...row(0, "implement"), end: "pr-created" as RunEnd });
  }
  const runs = [...byRun.values()].toSorted((a, b) => a.run - b.run);
  // PR を作って終えた回の PR: その回に結んだ PR の版（無ければ、いちばん新しい PR）
  const latestPr = Math.max(0, ...rows.heads.map((h) => h.pr));
  for (const r of runs) {
    if (r.job !== "implement" || r.end !== "pr-created") continue;
    r.madePr = rows.heads.find((h) => h.run === r.run)?.pr ?? (latestPr > 0 ? latestPr : null);
  }
  runs.forEach((r, i) => {
    const next = runs[i + 1];
    if (r.end === null && next !== undefined) {
      r.end = "expired";
      r.endedAt = next.requestedAt;
    }
  });
  const waits: WaitRow[] =
    rows.human === null || state?.turn !== "human"
      ? []
      : [
          {
            reason: rows.human.reason === null ? "human" : WAIT_OF_HUMAN[rows.human.reason],
            since: rows.human.since,
            labelWrittenAt:
              rows.human.reason === null
                ? rows.human.since
                : rows.labelWrittenAt !== null && rows.labelWrittenAt >= rows.human.since
                  ? rows.labelWrittenAt
                  : null,
            releasedAt: null,
            labelClearedAt: null,
            run: null,
            sha: null,
            toldAt: null,
          },
        ];
  const lastRequest = Math.max(0, ...runs.map((r) => r.requestedAt));
  return {
    issue: rows.issue,
    runs,
    waits,
    heads: rows.heads.map(({ pr, sha, firstSeenAt }) => ({ pr, sha, firstSeenAt })),
    closedAt: state?.turn === "done" ? lastRequest + 1 : null,
  };
}

/**
 * 今の決まりの状態を、状態の名前に直す（食い違いを数えるため）。人の番は、人の番の入りがあれば人待ち、無ければ人が進めている
 * （まだ着手していない・人が合図を崩した）。待ちの番・AI の番は次の仕事で分ける。外の番は Approve 待ちの印で分ける
 */
export function phaseOfState(state: IssueState | null, human: boolean): Phase {
  if (state === null) return "human-driven";
  switch (state.turn) {
    case "done":
      return "done";
    case "human":
      return human ? "human-wait" : "human-driven";
    case "waiting":
      return state.work === "refine"
        ? "refine-wait"
        : state.work === "fix"
          ? "fix-wait"
          : "implement-wait";
    case "ai":
      return state.work === "refine"
        ? "refining"
        : state.work === "fix"
          ? "fixing"
          : "implementing";
    case "outside":
      return state.passed ? "approve-wait" : "review-wait";
  }
}

/**
 * 毎時の見回りで見直す Issue と順（番号の小さい順に並べ、時間帯ごとに limit 本ずつ先頭をずらす）。開いている Issue が limit を
 * 超えても、ceil(本数 / limit) 時間で全部を 1 回は見直す（位置を覚えずに、時間帯の番号で回す）。hour は時間帯の通し番号
 */
export function shadowBatch(issues: readonly number[], hour: number, limit: number): number[] {
  const sorted = [...new Set(issues)].filter((n) => n > 0).toSorted((a, b) => a - b);
  if (sorted.length <= limit) return sorted;
  const rounds = Math.ceil(sorted.length / limit);
  const start = ((((hour % rounds) + rounds) % rounds) * limit) % sorted.length;
  return [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, limit);
}
