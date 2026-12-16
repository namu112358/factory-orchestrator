/**
 * 毎時の突き合わせ（src/reconcile.ts）が読む GitHub の答えの形と、時間帯の決め方。GitHub も Cloudflare も読まない。
 */

/** 開いている Issue の姿（GitHub の API から読んだ素の値） */
export type IssueView = { issue: number; labels: string[] };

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

/** 突き合わせの時間帯（毎時。Cron の予定の時刻を時に切り捨てた時刻） */
export function reconcileWindow(scheduledTime: number): number {
  return Math.floor(scheduledTime / 3_600_000) * 3_600_000;
}

/** 網（出来事があったのに見直しの記録が無い Issue）から、1 回の突き合わせで足す数の上限（Issue #202） */
export const NET_LIMIT = 50;

/** 網を読む幅（直近 1 時間の出来事。Issue #202） */
export const NET_WINDOW_MS = 3_600_000;

/** 見直しに積む Issue（ラベルで拾った Issue に、網の Issue を足したもの）と、網から足した数・上限で次の回へ回した数 */
export type SweepWithNet = { issues: number[]; added: number; deferred: number };

/**
 * ラベルで拾った Issue（swept）に、網の Issue（net。古い出来事の順）を足す。重なりと 1 未満の番号は捨てる。
 * 網から足すのは、swept に無いものを前から limit 件まで（超えた分は deferred に数え、次の回に任せる）。Issue #202
 */
export function withNet(
  swept: readonly number[],
  net: readonly number[],
  limit: number = NET_LIMIT,
): SweepWithNet {
  const issues = [...new Set(swept.filter((n) => Number.isSafeInteger(n) && n > 0))];
  const seen = new Set(issues);
  const extra: number[] = [];
  for (const n of net) {
    if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    extra.push(n);
  }
  const cap = Math.max(0, Math.floor(limit));
  const added = extra.slice(0, cap);
  return {
    issues: [...issues, ...added],
    added: added.length,
    deferred: extra.length - added.length,
  };
}
