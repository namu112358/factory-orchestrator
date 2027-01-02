import { limitOf } from "../../flow/core/limits.ts";
import { byCodeUnit } from "../../flow/core/order.ts";
import { envValue, positiveNumberText } from "../../flow/core/schema.ts";

/**
 * 1 日の読み書きの行の数え。対象（オーケストレーターの SQLite か D1 か）に依らない形にして、D1 の見える化でも使い回す。
 */

/** alertRatio: 毎時のまとめに 1 行足すしきい値（上限に対する割合） */
export type UsageLimits = { readLimit: number; writtenLimit: number; alertRatio: number };

/** 環境変数の文字列 */
export type UsageLimitVars = {
  rowsReadLimit: string | undefined;
  rowsWrittenLimit: string | undefined;
  alertRatio: string | undefined;
};

/**
 * オーケストレーターの SQLite の既定の上限。Workers Paid に日ごとの上限は無いので、31 日続けても月の込みの枠（読み 250 億行・
 * 書き 5,000 万行）に収まる値を、暴走に気付いて抑えるために置く（値の決め方と出どころは docs/design/director.md）
 */
export const DIRECTOR_USAGE_DEFAULTS: UsageLimits = {
  readLimit: 500_000_000,
  writtenLimit: limitOf("director-rows-per-day"),
  alertRatio: 0.8,
};

/** day: UTC の日付のキー。割合は、上限が無い（0 以下）ときは null */
export type UsageView = {
  day: string;
  rowsRead: number;
  rowsWritten: number;
  readLimit: number;
  writtenLimit: number;
  readRatio: number | null;
  writtenRatio: number | null;
};

/** 例 `"2026-12-16"`。日が替われば別のキーなので、数えは 0 から始まる */
export function usageDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** 1 を超えることもある。上限が無い・0 以下・数でなければ null */
export function usageRatio(rows: number, limit: number | null | undefined): number | null {
  if (limit === null || limit === undefined || !Number.isFinite(limit) || limit <= 0) return null;
  return Math.max(0, rows) / limit;
}

/** ちょうどしきい値は超えていない */
export function overThreshold(ratio: number | null, alertRatio: number): boolean {
  return ratio !== null && ratio > alertRatio;
}

export function usageView(
  day: string,
  rowsRead: number,
  rowsWritten: number,
  limits: Pick<UsageLimits, "readLimit" | "writtenLimit">,
): UsageView {
  return {
    day,
    rowsRead,
    rowsWritten,
    readLimit: limits.readLimit,
    writtenLimit: limits.writtenLimit,
    readRatio: usageRatio(rowsRead, limits.readLimit),
    writtenRatio: usageRatio(rowsWritten, limits.writtenLimit),
  };
}

type UsageAlert = { kind: "read" | "written"; rows: number; limit: number; ratio: number };

export function usageAlerts(view: UsageView, alertRatio: number): UsageAlert[] {
  const alerts: UsageAlert[] = [];
  if (view.readRatio !== null && overThreshold(view.readRatio, alertRatio)) {
    alerts.push({
      kind: "read",
      rows: view.rowsRead,
      limit: view.readLimit,
      ratio: view.readRatio,
    });
  }
  if (view.writtenRatio !== null && overThreshold(view.writtenRatio, alertRatio)) {
    alerts.push({
      kind: "written",
      rows: view.rowsWritten,
      limit: view.writtenLimit,
      ratio: view.writtenRatio,
    });
  }
  return alerts;
}

/** 値が無い・数でない・0 以下なら既定を使う（無いとき以外は problems に名前を出す） */
export function parseUsageLimits(
  vars: UsageLimitVars,
  defaults: UsageLimits,
  names: { [K in keyof UsageLimitVars]: string },
): { limits: UsageLimits; problems: string[] } {
  const problems: string[] = [];
  const read = (key: keyof UsageLimitVars, fallback: number): number => {
    const n = envValue(positiveNumberText, vars[key]);
    if (n === null) problems.push(`${names[key]} が正の数ではありません`);
    return n ?? fallback;
  };
  return {
    limits: {
      readLimit: read("rowsReadLimit", defaults.readLimit),
      writtenLimit: read("rowsWrittenLimit", defaults.writtenLimit),
      alertRatio: read("alertRatio", defaults.alertRatio),
    },
    problems,
  };
}

/**
 * オーケストレーターの読み書きの行を分ける動き。
 * - `review`: アラームの中の時刻の来た見直しも入る
 * - `outbox`: アラームの中の D1 への書き込みと、すること の送り
 * - `alarm`: アラームのうち、見直しと書き戻しの外（次のアラームを掛けるなど）
 * - `meter`: 数えそのもの（sql_usage_ops への書き込み）
 * - `schema`: オーケストレーターを作ったときのスキーマ作成（作り直すたび。次の合図で数える）
 */
export const DIRECTOR_OPS = [
  "signal",
  "review",
  "outbox",
  "alarm",
  "state",
  "fire",
  "label",
  "routine",
  "digest",
  "axiom",
  "meter",
  "schema",
  "other",
] as const;
type DirectorOp = (typeof DIRECTOR_OPS)[number];

/** ここに無い名前は、中から呼ぶメソッド（動きを変えない） */
const DIRECTOR_OP_OF: Readonly<Record<string, DirectorOp>> = {
  receive: "signal",
  draftCheck: "signal",
  openCheckWindow: "signal",
  closeCheckWindow: "signal",
  defer: "signal",
  planSweep: "review",
  restateStopped: "review",
  alarm: "alarm",
  planSnapshot: "state",
  d1Status: "state",
  firePorts: "state",
  fireLimits: "state",
  sqlUsage: "state",
  limitHits: "state",
  afkPeople: "state",
  beginFire: "fire",
  fireResult: "fire",
  dropFire: "fire",
  beginLabel: "label",
  endLabel: "label",
  readyFailed: "label",
  wasReady: "label",
  noteReady: "label",
  issueOwners: "label",
  placeAssignee: "label",
  assignSettled: "label",
  claim: "routine",
  refuse: "routine",
  notePausedClaim: "routine",
  finish: "routine",
  checkDone: "routine",
  owner: "routine",
  sessionRun: "routine",
  heldByAi: "routine",
  waitingRun: "routine",
  runAccount: "routine",
  beginRemake: "label",
  moveRemake: "label",
  remakesUnderway: "review",
  remakeHolding: "review",
  approvalEntries: "digest",
  queueStats: "digest",
  humanEntries: "digest",
  isHumanEntry: "digest",
  axiomCount: "axiom",
  axiomCounts: "axiom",
  reviewerPermission: "other",
  rememberPermission: "other",
  isWriter: "other",
  knownGates: "other",
};

/** 知らない名前は null（中から呼ぶメソッド。合図の外側なら `other` に数える） */
export function directorOpOf(method: string): DirectorOp | null {
  return (Object.hasOwn(DIRECTOR_OP_OF, method) ? DIRECTOR_OP_OF[method] : undefined) ?? null;
}

export type OpRows = { rowsRead: number; rowsWritten: number };

/** 行が 0 の動きは出さない。並べた順は JSON でも残る */
export function opsView(rows: readonly ({ op: string } & OpRows)[]): Record<string, OpRows> {
  const sum = new Map<string, OpRows>();
  for (const r of rows) {
    const read = Math.max(0, r.rowsRead);
    const written = Math.max(0, r.rowsWritten);
    if (read === 0 && written === 0) continue;
    const s = sum.get(r.op) ?? { rowsRead: 0, rowsWritten: 0 };
    sum.set(r.op, { rowsRead: s.rowsRead + read, rowsWritten: s.rowsWritten + written });
  }
  const sorted = [...sum].sort(
    ([a, x], [b, y]) =>
      y.rowsRead - x.rowsRead || y.rowsWritten - x.rowsWritten || byCodeUnit(a, b),
  );
  return Object.fromEntries(sorted);
}
