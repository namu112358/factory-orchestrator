/**
 * 盤面（`GET /board`。Issue #172）: 決め方 plan の台帳を、人がブラウザで見る 1 枚の HTML の表にする。
 * 並べ替え・人ごとの数え・エスケープ・HTML の組み立てだけを置く（GitHub も Cloudflare も読まず、時刻は引数で受ける）。
 * 外のスクリプト・フォント・画像は読み込まない（埋め込みの CSS だけ）。鍵・合言葉・起動の口の値は受け取らない。
 */
import type { SlotKind } from "./gate.ts";
import type { Engine } from "./plan-ledger.ts";
import { loginKey } from "./person.ts";
import type { Job, Turn } from "./types.ts";

/** 盤面の 1 行（plan の見直しの答えの控えに、持ち主を足したもの） */
export type BoardRow = {
  issue: number;
  phase: string | null;
  wait: string | null;
  job: Job | null;
  run: number | null;
  turn: Turn;
  slot: SlotKind | null;
  /** 動いている回は回の持ち主・待ちは今の持ち主（指揮の枠の数えと同じ選び方）。無ければ null */
  owner: string | null;
  nextAt: number | null;
  reviewedAt: number | null;
};

/** 指揮が盤面に返す値（`Director.boardSnapshot`） */
export type BoardSnapshot = {
  engine: Engine;
  rows: BoardRow[];
  /** この 1 時間の GitHub の読みの回数と上限（plan_reads・PLAN_READS_PER_HOUR） */
  reads: { calls: number; limit: number };
  /** 枠の上限（WIP_LIMIT_PER_OWNER・WIP_LIMIT_REFINE_PER_OWNER・WIP_LIMIT_TOTAL。total は無ければ null） */
  limits: { perOwner: number; refinePerOwner: number; total: number | null };
};

/** 終わりの行は、直近（最後に見直した時刻の新しい順）のこの件数だけ出す */
export const DONE_ROWS = 20;

/** 読み直す間隔（秒） */
export const REFRESH_SECONDS = 30;

/** 並びの組（作業中 → 待ち → 外の番 → 人待ち → 終わり） */
const GROUP: Readonly<Record<Turn, number>> = { ai: 0, waiting: 1, outside: 2, human: 3, done: 4 };

const TURN_NAME: Readonly<Record<Turn, string>> = {
  ai: "作業中",
  waiting: "待ち",
  outside: "外の番",
  human: "人待ち",
  done: "終わり",
};

const PHASE_NAME: Readonly<Record<string, string>> = {
  "refine-wait": "リファインメントの待ち",
  refining: "リファインメント中",
  "implement-wait": "実装の待ち",
  implementing: "実装中",
  "review-wait": "レビュー待ち",
  "approve-wait": "Approve 待ち",
  "fix-wait": "直しの待ち",
  fixing: "直し中",
  "human-wait": "人待ち",
  "human-driven": "人が進める",
  done: "終わり",
};

const later = (a: number | null, b: number | null): number =>
  (a ?? Number.MAX_SAFE_INTEGER) - (b ?? Number.MAX_SAFE_INTEGER);

/**
 * 盤面の並び: 作業中 → 待ち（次に見直す時刻の順）→ 外の番 → 人待ち → 終わり（最後に見直した時刻の新しい順に DONE_ROWS 件だけ）。
 * 同じ組の中で決まらなければ Issue の番号の順
 */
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

/** 枠を使っている行（作業中と、Approve 待ちでない外の番。台帳の slot が付いていて、待ちでないもの） */
const occupies = (r: BoardRow): boolean => r.slot !== null && r.turn !== "waiting";

/** 人ごとの作業中の本数（枠の種類ごと）。持ち主の無い行は空の名前にまとめる */
export type OwnerUsage = { owner: string; implement: number; refine: number };

/**
 * 人ごとの作業中の本数を数える（ログイン名の大文字と小文字は区別しない。名前は最初に出た書き方）。
 * 並びはログイン名の順（持ち主の無い行は最後）
 */
export function usageByOwner(rows: readonly BoardRow[]): OwnerUsage[] {
  const byKey = new Map<string, OwnerUsage>();
  for (const r of rows.filter(occupies)) {
    const key = r.owner === null ? "" : loginKey(r.owner);
    const usage = byKey.get(key) ?? { owner: r.owner ?? "", implement: 0, refine: 0 };
    if (r.slot === "refine") usage.refine++;
    else usage.implement++;
    byKey.set(key, usage);
  }
  return [...byKey.entries()]
    .toSorted(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a < b ? -1 : a > b ? 1 : 0))
    .map(([, usage]) => usage);
}

/** 全体の作業中の本数（WIP_LIMIT_TOTAL と比べる） */
export function totalUsage(rows: readonly BoardRow[]): number {
  return rows.filter(occupies).length;
}

/** HTML の文字のエスケープ（& < > " '） */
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
  const phase = r.phase === null ? TURN_NAME[r.turn] : (PHASE_NAME[r.phase] ?? r.phase);
  return r.wait === null ? phase : `${phase}（${r.wait}）`;
}

/** 決め方 plan の盤面の HTML（時刻は引数で受ける） */
export function renderBoard(snapshot: BoardSnapshot, now: number): string {
  const { limits, reads } = snapshot;
  const usage = usageByOwner(snapshot.rows);
  const usageRows = usage.map(
    (u) =>
      `<tr>${cell(u.owner === "" ? "（持ち主なし）" : u.owner)}${cell(`${u.implement} / ${limits.perOwner}`)}${cell(`${u.refine} / ${limits.refinePerOwner}`)}</tr>`,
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
          "<thead><tr><th>持ち主</th><th>実装（本数 / 上限）</th><th>リファインメント（本数 / 上限）</th></tr></thead>",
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
  return page("係の盤面", body, now);
}

/** 決め方が plan でないときの HTML（表は出さない） */
export function renderNotPlan(engine: Engine, now: number): string {
  const body = `<p>今の決め方は <code>${escapeHtml(engine)}</code> です。盤面の表は、決め方が <code>plan</code> のときだけ出ます。</p>`;
  return page("係の盤面", body, now);
}
