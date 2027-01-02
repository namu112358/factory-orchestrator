/**
 * 分けた PR がマージされた後に残りを続けるか（core/continue.ts）を、台帳の控え（plan_issues の continues・carried・continue_wait）と
 * 読んだ今の姿から決める。決まりは docs/design/director.md の「分けた PR の残り」
 */
import { type Protection, protectionOf } from "../dispatch/core/protected-paths.ts";
import type { AutoLine } from "../flow/core/flow.ts";
import { LABELS } from "../flow/core/labels.ts";
import { parseRemaining, type Remaining } from "../flow/core/remaining.ts";
import type { Action } from "../flow/core/types.ts";
import type { Observed } from "../github/core/observe.ts";
import { unreadSettingsOf } from "../repository/repository.ts";
import { isPaused } from "./contract.ts";
import { continuedNote, type HeldBack, heldBackNote } from "./core/continue-note.ts";
import { type ContinueFacts, continueWait } from "./core/continue.ts";
import { lastRun } from "./core/plan-ledger.ts";
import type { Ledger, Plan } from "./core/plan.ts";
import { type Resume, resumes } from "./core/resume.ts";
import type { PlanHost } from "./plan-host.ts";
import { closingNote } from "./plan-line.ts";
import { type IssueRow, parseList, type PlanSql } from "./plan-store.ts";

const remainingIn = (raw: string | null): Remaining | null =>
  raw === null ? null : parseRemaining(JSON.parse(raw));

/** 続けると決めた後、まだ 1 回も起動していない（引き上げた回は始まっていないので、数えない） */
function pending(sql: PlanSql, { issue, continues, closed_at }: IssueRow): boolean {
  if (continues === 0) return false;
  const started =
    "SELECT 1 FROM plan_runs WHERE issue = ? AND requested_at > ? AND recalled IS NULL LIMIT 1";
  return sql.exec(started, issue, closed_at ?? -1).toArray().length === 0;
}

/** 続けてよいかを決めうる見直しか（書いた人の権限と CODEOWNERS を読む） */
export const mayContinue = (sql: PlanSql, row: IssueRow | null): boolean =>
  row !== null &&
  row.wait !== "pr-merged" &&
  (remainingIn(row.remaining) !== null || pending(sql, row));

/** why: 続けない理由（続けるなら null）。remaining: 続きに渡す残り。told: 理由を Issue に書く（残りを送らなかった回では書かない） */
type Continuing = {
  resume: Resume;
  why: HeldBack | null;
  remaining: Remaining | null;
  told: boolean;
};

const NOTHING: Continuing = { resume: null, why: null, remaining: null, told: false };

/** 残りと、前の続きの控え。起動を待つ間は、続けると決めたときに見た回数と減り方を、もう一度数えない */
function kept(row: IssueRow, waiting: boolean) {
  const carried = remainingIn(row.carried);
  return waiting
    ? { remaining: carried, before: null, continued: 0 }
    : { remaining: remainingIn(row.remaining), before: carried, continued: row.continues };
}

function protectionNow(env: Env): Protection {
  const { PROTECTED_PATHS } = env as { PROTECTED_PATHS?: string };
  return protectionOf(PROTECTED_PATHS, unreadSettingsOf(env));
}

const signalled = (labels: readonly string[]): boolean => labels.includes(LABELS.implement);

const whyOf = (facts: ContinueFacts): HeldBack | null =>
  continueWait(facts) ?? (signalled(facts.now.labels) ? null : "no-signal");

/** 決めることが無い見直し。起動を待つ間に人が合図を外したら、続きをやめたと読み、人待ちにせず、残った合図に従う */
const undecided = (waiting: boolean, { pull, labels }: Observed): boolean =>
  waiting ? !signalled(labels) : pull?.state !== "merged";

/** line: 自動で始めてよい、今の上限 */
export function continuing(
  host: PlanHost,
  row: IssueRow,
  seen: Observed,
  line: AutoLine,
): Continuing {
  const waiting = pending(host.sql, row);
  if (undecided(waiting, seen)) return NOTHING;
  const env = host.env();
  const { body = null, labels, authorTrust = "unverified", codeowners = null } = seen;
  const facts: ContinueFacts = {
    ...kept(row, waiting),
    merged: true,
    started: { body: row.started_body, labels: parseList<string>(row.started_labels) ?? [] },
    now: { body, labels },
    // 止めている間は起動しないので、もう続けると決めたものは、止め札を外した後に続ける
    stopped: !waiting && isPaused(env.DIRECTOR_MODE),
    authorTrust,
    codeowners,
    protection: protectionNow(env),
    line,
  };
  const why = whyOf(facts);
  const { remaining } = facts;
  if (waiting) return { resume: why === null ? null : "hold", why, remaining, told: true };
  return { resume: why === null ? "go" : null, why, remaining, told: row.remaining !== null };
}

type Decided = { p: Plan; ledger: Ledger; next: Ledger; labels: readonly string[] };

/** この見直しで Issue に書くコメント。続けるかの控えも書き替える */
export function reviewNotes(
  sql: PlanSql,
  row: IssueRow,
  resuming: Continuing,
  d: Decided,
): Action[] {
  const notes = [closingNote(sql, row, d.ledger), noteContinue(sql, row, resuming, d)];
  return notes.filter((a) => a !== null);
}

function noteContinue(
  sql: PlanSql,
  row: IssueRow,
  { remaining, why, told }: Continuing,
  { p, next, labels }: Decided,
): Action | null {
  const { issue } = row;
  const run = lastRun(next);
  if (resumes(p.actions) && remaining !== null) {
    const count = row.continues + 1;
    keep(sql, issue, { continues: count, carried: JSON.stringify(remaining), wait: null });
    const body = continuedNote(run, count, remaining);
    return { type: "comment", issue, run, body, note: "continued" };
  }
  if (p.actions.some((a) => a.type === "wait" && a.reason === "pr-merged")) {
    keep(sql, issue, { continues: 0, carried: null, wait: why });
    if (why === null || !told) return null;
    const body = heldBackNote(run, why, remaining);
    return { type: "comment", issue, run, body, note: "continue-held" };
  }
  recount(sql, row, p, labels);
  return null;
}

/** 人の合図で実装を始めた（やめた続きの残りを渡さない） */
const startsAnew = (row: IssueRow, p: Plan): boolean =>
  row.continues === 0 && p.actions.some((a) => a.type === "fire" && a.job === "implement");

/**
 * まとまりが終わるか、人の合図で実装を始めたら控えを消し、人が合図を外したら数え直す（動いている続きの回には、残りを渡したままにする）
 */
function recount(sql: PlanSql, row: IssueRow, p: Plan, labels: readonly string[]): void {
  if (p.actions.some((a) => a.type === "close") || startsAnew(row, p)) {
    keep(sql, row.issue, { continues: 0, carried: null, wait: null });
  } else if (row.continues > 0 && !signalled(labels)) {
    sql.exec("UPDATE plan_issues SET continues = 0 WHERE issue = ?", row.issue);
  }
}

function keep(
  sql: PlanSql,
  issue: number,
  {
    continues,
    carried,
    wait,
  }: { continues: number; carried: string | null; wait: HeldBack | null },
): void {
  sql.exec(
    "UPDATE plan_issues SET continues = ?, carried = ?, continue_wait = ? WHERE issue = ?",
    continues,
    carried,
    wait,
    issue,
  );
}

/** 続きの実装の回に渡す残り */
export const carriedOf = (row: IssueRow | null): Remaining | null =>
  remainingIn(row?.carried ?? null);
