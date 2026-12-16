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
