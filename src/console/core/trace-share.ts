/** 人と進めたセッションの出来事を、時刻で PR に分ける。決め方は、費用のビュー session_request_links（migrations/20270101113730_otel_totals.sql）と同じ */

export type WorkRow = { session_id: string; at: number; repository: string; pr: number | null };
export type MadeRow = { session_id: string; at: number; repository: string; pr: number };
type Pull = { repository: string; pr: number };

/** works・pulls は 1 つのセッションの分で、時刻の順。ビューは API の呼び出しだけを分けるので、道具などはここで分ける */
export function pullAt(
  at: number,
  works: readonly WorkRow[],
  pulls: readonly MadeRow[],
): Pull | null {
  const told = works.findLastIndex((work) => work.at <= at);
  // はじめの作業は、伝える前から始まっている
  const current = Math.max(told, 0);
  const work = works[current];
  if (work !== undefined && work.pr !== null) return { repository: work.repository, pr: work.pr };
  const since = work === undefined || current === 0 ? 0 : work.at;
  const until = works[current + 1]?.at ?? Infinity;
  return (
    pulls.find((pull) => pull.at >= at && pull.at < until) ??
    pulls.findLast((pull) => pull.at < at && pull.at >= since) ??
    pulls.find((pull) => pull.at >= at) ??
    null
  );
}
