import type { RefineLimits } from "../../dispatch/core/ports.ts";
import type { SlotKind } from "../../dispatch/core/slot.ts";
/**
 * 盤面（`GET /board`）: 決め方 plan の台帳を、人がブラウザで見る 1 枚の HTML の表にする。
 * 外のスクリプト・フォント・画像は読み込まない（埋め込みの CSS だけ）。鍵・合言葉・起動の口の値は受け取らない。
 */
import { loginKey } from "../../flow/core/person.ts";
import { PHASE_NAME } from "../../flow/core/phase-words.ts";
import type { Job, Phase, Turn } from "../../flow/core/types.ts";

/** plan の見直しの答えの控えに、持ち主を足したもの */
export type BoardRow = {
  issue: number;
  phase: string | null;
  wait: string | null;
  job: Job | null;
  run: number | null;
  turn: Turn;
  slot: SlotKind | null;
  /** 動いている回は回の持ち主・待ちは今の持ち主（オーケストレーターの枠の数えと同じ選び方）。無ければ null */
  owner: string | null;
  nextAt: number | null;
  reviewedAt: number | null;
  /** 着手を止めた、開いている前提の Issue の数 */
  blockedBy?: number;
  /** 実装しない種類なので着手を止めた */
  excluded?: boolean;
};

/** `Director.boardSnapshot` */
export type BoardSnapshot = {
  rows: BoardRow[];
  /** plan_reads・PLAN_READS_PER_HOUR */
  reads: { calls: number; limit: number };
  /** WIP_LIMIT_PER_OWNER・WIP_LIMIT_REFINE_PRIORITY_PER_OWNER と WIP_LIMIT_REFINE_SCOPE_PER_OWNER・WIP_LIMIT_TOTAL */
  limits: { perOwner: number; refinePerOwner: RefineLimits; total: number | null };
};

/** 終わりの行は、最後に見直した時刻の新しい順にこの件数だけ出す */
export const DONE_ROWS = 20;

/** 秒 */
const REFRESH_SECONDS = 30;

const GROUP: Readonly<Record<Turn, number>> = { ai: 0, waiting: 1, outside: 2, human: 3, done: 4 };

const TURN_NAME: Readonly<Record<Turn, string>> = {
  ai: "作業中",
  waiting: "待ち",
  outside: "外の番",
  human: "人待ち",
  done: "終わり",
};

const later = (a: number | null, b: number | null): number =>
  (a ?? Number.MAX_SAFE_INTEGER) - (b ?? Number.MAX_SAFE_INTEGER);

/** 同じ組の中で決まらなければ Issue の番号の順 */
export function orderBoard(rows: readonly BoardRow[]): BoardRow[] {
  const open = rows
    .filter((r) => r.turn !== "done")
    .toSorted(
      (a, b) =>
        GROUP[a.turn] - GROUP[b.turn] ||
        (a.turn === "waiting" ? later(a.nextAt, b.nextAt) : 0) ||
        a.issue - b.issue,
    );
  const done = rows
    .filter((r) => r.turn === "done")
    .toSorted((a, b) => (b.reviewedAt ?? -1) - (a.reviewedAt ?? -1) || b.issue - a.issue)
    .slice(0, DONE_ROWS);
  return [...open, ...done];
}

/** 作業中と、Approve 待ちでない外の番 */
const occupies = (r: BoardRow): boolean => r.slot !== null && r.turn !== "waiting";

/** 持ち主の無い行は空の名前にまとめる */
export type OwnerUsage = { owner: string; used: Record<SlotKind, number> };

/**
 * ログイン名の大文字と小文字は区別しない（名前は最初に出た書き方）。持ち主の無い行は最後
 */
export function usageByOwner(rows: readonly BoardRow[]): OwnerUsage[] {
  const byKey = new Map<string, OwnerUsage>();
  for (const r of rows.filter(occupies)) {
    const key = r.owner === null ? "" : loginKey(r.owner);
    const usage = byKey.get(key) ?? {
      owner: r.owner ?? "",
      used: { implement: 0, "refine-priority": 0, "refine-scope": 0 },
    };
    if (r.slot !== null) usage.used[r.slot]++;
    byKey.set(key, usage);
  }
  return [...byKey.entries()]
    .toSorted(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a < b ? -1 : a > b ? 1 : 0))
    .map(([, usage]) => usage);
}

/** WIP_LIMIT_TOTAL と比べる */
export function totalUsage(rows: readonly BoardRow[]): number {
  return rows.filter(occupies).length;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const time = (at: number | null): string => (at === null ? "" : new Date(at).toISOString());

const STYLE = `
body { font-family: system-ui, sans-serif; margin: 16px; color: #1f2328; background: #ffffff; }
h1 { font-size: 1.25rem; }
h2 { font-size: 1rem; margin-top: 1.5rem; }
table { border-collapse: collapse; font-size: 0.875rem; }
th, td { border: 1px solid #d0d7de; padding: 4px 8px; text-align: left; white-space: nowrap; }
th { background: #f6f8fa; }
tr.ai td { background: #dafbe1; }
tr.human td { background: #fff8c5; }
tr.done td { color: #656d76; }
.note { color: #656d76; font-size: 0.8125rem; }
@media (prefers-color-scheme: dark) {
  body { color: #e6edf3; background: #0d1117; }
  th, td { border-color: #30363d; }
  th { background: #161b22; }
  tr.ai td { background: #12261e; }
  tr.human td { background: #272115; }
  tr.done td, .note { color: #8d96a0; }
}
`;

function page(title: string, body: string, now: number): string {
  return [
    "<!doctype html>",
    '<html lang="ja">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="refresh" content="${REFRESH_SECONDS}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    `<h1>${escapeHtml(title)}</h1>`,
    `<p class="note">作った時刻: ${escapeHtml(time(now))}（${REFRESH_SECONDS} 秒ごとに読み直す）</p>`,
    body,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

const cell = (value: string | number | null): string =>
  `<td>${value === null ? "" : escapeHtml(String(value))}</td>`;

function stateText(r: BoardRow): string {
  const phase = r.phase === null ? TURN_NAME[r.turn] : (PHASE_NAME[r.phase as Phase] ?? r.phase);
  if (r.wait !== null) return `${phase}（${r.wait}）`;
  const blockedBy = r.blockedBy ?? 0;
  if (blockedBy > 0) return `${phase}（前提の Issue が ${blockedBy} 本開いている）`;
  return r.excluded === true ? `${phase}（実装しない種類）` : phase;
}

export function renderBoard(snapshot: BoardSnapshot, now: number): string {
  const { limits, reads } = snapshot;
  const usage = usageByOwner(snapshot.rows);
  const usageRows = usage.map(
    (u) =>
      `<tr>${cell(u.owner === "" ? "（持ち主なし）" : u.owner)}${cell(`${u.used.implement} / ${limits.perOwner}`)}${cell(`${u.used["refine-priority"]} / ${limits.refinePerOwner.priority}`)}${cell(`${u.used["refine-scope"]} / ${limits.refinePerOwner.scope}`)}</tr>`,
  );
  const total =
    limits.total === null
      ? ""
      : `<p>全体: ${escapeHtml(`${totalUsage(snapshot.rows)} / ${limits.total}`)}</p>`;
  const rows = orderBoard(snapshot.rows).map(
    (r) =>
      `<tr class="${r.turn}">${cell(r.issue)}${cell(stateText(r))}${cell(r.job)}${cell(r.run)}${cell(r.owner)}${cell(time(r.nextAt))}${cell(time(r.reviewedAt))}</tr>`,
  );
  const body = [
    "<h2>枠の使われ方</h2>",
    usageRows.length === 0
      ? "<p>作業中の Issue はありません。</p>"
      : [
          "<table>",
          "<thead><tr><th>持ち主</th><th>実装（本数 / 上限）</th><th>リファインメント・優先度（本数 / 上限）</th><th>リファインメント・自動の範囲（本数 / 上限）</th></tr></thead>",
          `<tbody>${usageRows.join("\n")}</tbody>`,
          "</table>",
        ].join("\n"),
    total,
    "<h2>GitHub の読み</h2>",
    `<p>この 1 時間: ${escapeHtml(`${reads.calls} / ${reads.limit}`)}</p>`,
    "<h2>Issue</h2>",
    rows.length === 0
      ? "<p>台帳に Issue はありません。</p>"
      : [
          "<table>",
          "<thead><tr><th>Issue</th><th>状態</th><th>仕事</th><th>回</th><th>持ち主</th><th>次に見直す時刻</th><th>最後に見直した時刻</th></tr></thead>",
          `<tbody>${rows.join("\n")}</tbody>`,
          "</table>",
        ].join("\n"),
    `<p class="note">終わりは直近の ${DONE_ROWS} 件だけ出します。時刻は UTC です。</p>`,
  ].join("\n");
  return page("盤面", body, now);
}
