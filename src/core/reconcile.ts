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
