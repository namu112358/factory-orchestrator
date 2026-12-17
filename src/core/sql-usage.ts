/**
 * 1 日の読み書きの行の数え（Issue #285）。指揮の SQLite の数えに使う。対象（指揮の SQLite か D1 か）に依らない形にして、
 * D1 の見える化（#271）でも使い回す。GitHub も Cloudflare も読まず、時刻は引数で受ける。
 */

/** 1 日の読み・書きの行の上限と、毎時のまとめに 1 行足すしきい値（上限に対する割合） */
export type UsageLimits = { readLimit: number; writtenLimit: number; alertRatio: number };

/** 上限・しきい値の設定（環境変数の文字列。無ければ undefined） */
export type UsageLimitVars = {
  rowsReadLimit: string | undefined;
  rowsWrittenLimit: string | undefined;
  alertRatio: string | undefined;
};

/**
 * 指揮の SQLite の既定の上限。Durable Objects の SQLite の Workers Free の 1 日の上限（読み 5,000,000 行・書き 100,000 行）。
 * 出どころ: https://developers.cloudflare.com/durable-objects/platform/pricing/ と
 * https://developers.cloudflare.com/durable-objects/platform/limits/ （docs/director.md）
 */
export const DIRECTOR_USAGE_DEFAULTS: UsageLimits = {
  readLimit: 5_000_000,
  writtenLimit: 100_000,
  alertRatio: 0.8,
};

/** 今日の数えと割合。day: UTC の日付のキー。割合は、上限が無い（0 以下）ときは null */
export type UsageView = {
  day: string;
  rowsRead: number;
  rowsWritten: number;
  readLimit: number;
  writtenLimit: number;
  readRatio: number | null;
  writtenRatio: number | null;
};

/** 時刻（UNIX 時刻のミリ秒）から、UTC の日付のキー（例 `"2026-12-16"`）を作る。日が替われば別のキーなので、数えは 0 から始まる */
export function usageDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** 行の数と上限から、上限に対する割合（0〜。1 を超えることもある）。上限が無い・0 以下・数でなければ null */
export function usageRatio(rows: number, limit: number | null | undefined): number | null {
  if (limit === null || limit === undefined || !Number.isFinite(limit) || limit <= 0) return null;
  return Math.max(0, rows) / limit;
}

/** 割合がしきい値を超えたか（ちょうどしきい値は超えていない。割合が null なら超えていない） */
export function overThreshold(ratio: number | null, alertRatio: number): boolean {
  return ratio !== null && ratio > alertRatio;
}

/** 今日の数えと上限から、見せる形を作る */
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

/** しきい値を超えた側（読み・書きの順。超えていなければ空） */
export type UsageAlert = { kind: "read" | "written"; rows: number; limit: number; ratio: number };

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

/**
 * 上限・しきい値の設定を読む。値が無い・数でない・0 以下なら既定を使う（無いとき以外は problems に名前を出す）。
 * defaults は対象ごとの既定（指揮の SQLite なら DIRECTOR_USAGE_DEFAULTS）
 */
export function parseUsageLimits(
  vars: UsageLimitVars,
  defaults: UsageLimits,
  names: { [K in keyof UsageLimitVars]: string },
): { limits: UsageLimits; problems: string[] } {
  const problems: string[] = [];
  const read = (key: keyof UsageLimitVars, fallback: number): number => {
    const raw = vars[key];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0) return n;
    problems.push(`${names[key]} が正の数ではありません`);
    return fallback;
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
 * 指揮の読み書きの行を分ける動き（Issue #309）。
 * - `signal`: 合図の受け取り（出来事・受け口が書けなかった記録）
 * - `review`: 見直し（アラームの中の時刻の来た見直し・毎時の突き合わせ）
 * - `outbox`: 送り待ちの書き戻し（アラームの中の D1 への書き込みと、すること の送り）
 * - `alarm`: アラームのうち、見直しと書き戻しの外（次のアラームを掛けるなど）
 * - `state`: `GET /state`・`GET /board` の読み
 * - `fire`: 起動の始めと結果
 * - `label`: ラベルの写しの始めと終わり・Ready の失敗
 * - `routine`: `/claim`・`/done`・`/owner`・セッションの回
 * - `digest`: 毎時のまとめ・人待ちの知らせの読み
 * - `axiom`: Axiom へ流した数の足し込みと読み（Issue #320）
 * - `meter`: 数えそのもの（sql_usage_ops への書き込み）
 * - `schema`: 指揮を作ったときのスキーマ作成（作り直すたび。次の合図で数える）
 * - `other`: そのほか（名前を知らない合図）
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
export type DirectorOp = (typeof DIRECTOR_OPS)[number];

/** 指揮の合図（外側のメソッドの名前）と動き。ここに無い名前は、中から呼ぶメソッド（動きを変えない） */
const DIRECTOR_OP_OF: Readonly<Record<string, DirectorOp>> = {
  receive: "signal",
  defer: "signal",
  planSweep: "review",
  alarm: "alarm",
  planSnapshot: "state",
  boardSnapshot: "state",
  d1Status: "state",
  firePorts: "state",
  fireLimits: "state",
  sqlUsage: "state",
  beginFire: "fire",
  fireResult: "fire",
  dropFire: "fire",
  beginLabel: "label",
  endLabel: "label",
  readyFailed: "label",
  claim: "routine",
  finish: "routine",
  owner: "routine",
  sessionRun: "routine",
  approvalEntries: "digest",
  queueStats: "digest",
  humanEntries: "digest",
  isHumanEntry: "digest",
  axiomCount: "axiom",
  axiomCounts: "axiom",
  reviewerPermission: "other",
  rememberPermission: "other",
};

/** 合図（外側のメソッドの名前）の動き。知らない名前は null（中から呼ぶメソッド。合図の外側なら `other` に数える） */
export function directorOpOf(method: string): DirectorOp | null {
  return Object.hasOwn(DIRECTOR_OP_OF, method) ? DIRECTOR_OP_OF[method] : null;
}

/** 動きごとの読み・書きの行 */
export type OpRows = { rowsRead: number; rowsWritten: number };

/**
 * 動きごとの行を、見せる形にする。行が 0 の動きは出さない。読みの多い順（同じなら書きの多い順・名前の順）に並べた
 * オブジェクト（JSON で順が残る）
 */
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
      y.rowsRead - x.rowsRead || y.rowsWritten - x.rowsWritten || (a < b ? -1 : a > b ? 1 : 0),
  );
  return Object.fromEntries(sorted);
}
