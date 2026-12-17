/**
 * D1 に書く行を減らす決め方と、1 日の書き込みの見積もり（Issue #271。docs/d1-writes.md）。
 *
 * D1 は、表の行と索引に書いた行の両方を「書いた行」として数え、無料の枠では 1 日（UTC）に 10 万行まで。
 * 分析に使わない記録は書かず（keepOtelEvent・keepGithubEvent）、毎時の突き合わせが残した表ごとの rowid の最大
 * （その時点までに入れた行の目印）と今の rowid の最大の差から、今日入れた行を見積もる（dailyWrites）。
 *
 * core は D1 も時計も環境変数も読まない。Worker（src/d1-usage.ts）が rowid・索引の数・時刻・設定の文字列を渡す。
 */
import { API_REQUEST, TOOL_RESULT } from "./otlp.ts";

const TOOL_DECISION = "claude_code.tool_decision";
const API_ERROR = "claude_code.api_error";

/** D1 の無料の枠の、1 日に書ける行の数（索引に書いた行も数える） */
export const DEFAULT_D1_DAILY_WRITE_LIMIT = 100_000;

/** 費用・トークン・道具の数と失敗・止まった理由に使うので、いつも書く OTel のイベント */
const ALWAYS_KEPT: ReadonlySet<string> = new Set([TOOL_RESULT, API_REQUEST, API_ERROR]);

/**
 * いつも書かない OTel のイベント: フックを動かし始めた・終えた印（claude_code.hook_execution_start・
 * claude_code.hook_execution_complete）。フックを動かすたびに 2 つ届き、otel_events の半分近くになるが、読む問い合わせ・
 * コード・ビューが無い（生存の印は tool_result と api_request だけから作る）。
 */
const NEVER_KEPT: ReadonlySet<string> = new Set([
  "claude_code.hook_execution_start",
  "claude_code.hook_execution_complete",
]);

/**
 * OTel のイベントを D1 の otel_events に書くか。書かないのは次の 2 つだけ:
 * - フックを動かし始めた・終えた印（NEVER_KEPT）
 * - 許可の判定（claude_code.tool_decision）のうち、断った（decision = 'reject'）もの以外。道具を使うたびに 1 つ届き、
 *   道具の結果（tool_result）と同じ数になるが、問い合わせが読むのは断ったものだけ（queries/otel-stop-reasons.sql の denied）
 * ほかの種類（知らない名前を含む）は、形を調べるために書く。
 * 生存の印（heartbeat）とセッションの回の問い合わせは、書くかどうかに関わらず、受けた記録すべてから作る。
 */
export function keepOtelEvent(e: { name: string; decision: string | null }): boolean {
  if (ALWAYS_KEPT.has(e.name)) return true;
  if (NEVER_KEPT.has(e.name)) return false;
  if (e.name === TOOL_DECISION) return e.decision === "reject";
  return true;
}

/**
 * GitHub の出来事を D1 の github_events に書くか。読まれる行だけを書く:
 * - turn: 番の出来事になった（見直しの合図）
 * - fact: PR・チェック・レビューの事実（queries/rebuild-*.sql が読む）
 * - task: Issue の出来事（tasks の行が github_events を参照する）
 * - ignored: 捨てた理由がある（queries/ignored-events.sql が数える）
 * どれでもない出来事（コメント・チェックの途中経過（created・in_progress）・check_suite・土台への push など）は書かない。
 * 書かない出来事でも、指揮へ渡すもの（土台が進んだ合図。Issue #270）は、受け口が渡す。
 */
export function keepGithubEvent(r: {
  turn: boolean;
  fact: boolean;
  task: boolean;
  ignored: boolean;
}): boolean {
  return r.turn || r.fact || r.task || r.ignored;
}

/** 1 日の書き込みの上限の設定を読む（1 以上の整数。空・無し・合わない値は既定の 10 万行） */
export function parseD1WriteLimit(raw: string | undefined): number {
  const v = (raw ?? "").trim();
  return /^[1-9][0-9]{0,9}$/.test(v) ? Number(v) : DEFAULT_D1_DAILY_WRITE_LIMIT;
}

const DAY_MS = 24 * 60 * 60_000;

/** その時刻を含む日（UTC）の始まり（D1 の 1 日の上限は UTC の 0 時に戻る） */
export function utcDayStart(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

/** 表ごとの rowid の最大（行の無い表は 0） */
export type RowidSnapshot = Record<string, number>;

/**
 * rowid の差で入れた行を数えられない表: `id INTEGER PRIMARY KEY`（AUTOINCREMENT なし）で、rowid が GitHub の ID
 * （10^10 くらい。migrations/0016_pr_entities.sql）になる表。1 行入るだけで rowid の差が数百万になるので、見積もりから外す
 * （dailyWrites の uncounted に出す。日ごとの数は queries/d1-writes-by-day.sql が時刻の列で数える）。
 * 表を足すときは、全部のマイグレーションを当てたスキーマで確かめる（test/worker/d1-writes.test.ts が、
 * `INTEGER PRIMARY KEY` で AUTOINCREMENT の無い表がここにあるかを見る）。AUTOINCREMENT の表（session_signals）は、
 * rowid が 1 ずつ増えるので数える。
 */
export const ROWID_UNCOUNTED_TABLES: readonly string[] = ["check_results", "reviews"];
const UNCOUNTED: ReadonlySet<string> = new Set(ROWID_UNCOUNTED_TABLES);

/** rowid の差で入れた行を数える表か（ROWID_UNCOUNTED_TABLES に無い表） */
export function countsByRowid(table: string): boolean {
  return !UNCOUNTED.has(table);
}

/** 表ごとの、今日入れた行の見積もり。writes = rows ×（1 + 索引の数） */
export type TableWrites = { table: string; rows: number; indexes: number; writes: number };

/**
 * 今日の書き込みの見積もり。since: 比べた目印を取った時刻（今日の 0 時（UTC）か、その前の最後の目印。null なら目印が無い）。
 * ratio: writes ÷ limit（小数。1 で上限）。tables は writes の多い順（同じなら表の名前の順）。
 * uncounted: rowid の差で数えられないので、rows・writes に入れていない表（ROWID_UNCOUNTED_TABLES のうち、今ある表）
 */
export type DailyWrites = {
  since: number | null;
  rows: number;
  writes: number;
  limit: number;
  ratio: number | null;
  tables: TableWrites[];
  uncounted: string[];
};

/**
 * 今日（UTC）入れた行と、索引を含めて書いた行を見積もる。
 * 目印（baseline）の rowid と今の rowid の差を、その表に入れた行とみなす（SQLite は新しい行に、今の最大 + 1 の rowid を
 * 付ける。ON CONFLICT DO NOTHING で捨てた行は数えない）。索引に書いた行は、入れた行 × 索引の数とみなす（条件付きの索引も
 * 全部の行に書いたとみなすので、多めに出る）。行を書き換えた分（UPDATE・ON CONFLICT DO UPDATE）は rowid が増えないので
 * 入らない（少なめに出る。docs/d1-writes.md）。
 * 目印に無い表（今日できた表）は、今の rowid をそのまま入れた行とみなす。表を作り直して rowid が減った表は 0 にする。
 * rowid が GitHub の ID になる表（ROWID_UNCOUNTED_TABLES）は数えず、uncounted に出す。
 * 目印が無ければ（毎時の突き合わせがまだ残していない）、行の数を出さず ratio は null。
 */
export function dailyWrites(
  baseline: { at: number; rowids: RowidSnapshot } | null,
  now: RowidSnapshot,
  indexes: Readonly<Record<string, number>>,
  limit: number,
): DailyWrites {
  const uncounted = ROWID_UNCOUNTED_TABLES.filter((t) => t in now);
  if (baseline === null) {
    return { since: null, rows: 0, writes: 0, limit, ratio: null, tables: [], uncounted };
  }
  const tables: TableWrites[] = [];
  for (const [table, rowid] of Object.entries(now)) {
    if (!countsByRowid(table)) continue;
    const before = baseline.rowids[table] ?? 0;
    const rows = Math.max(0, rowid - before);
    if (rows === 0) continue;
    const n = indexes[table] ?? 0;
    tables.push({ table, rows, indexes: n, writes: rows * (1 + n) });
  }
  tables.sort((a, b) => b.writes - a.writes || (a.table < b.table ? -1 : 1));
  const rows = tables.reduce((s, t) => s + t.rows, 0);
  const writes = tables.reduce((s, t) => s + t.writes, 0);
  return { since: baseline.at, rows, writes, limit, ratio: writes / limit, tables, uncounted };
}

/**
 * 目印を 1 つ選ぶ。今日の 0 時（UTC）以前の最後の目印（その後に入れた行をすべて数えるため。0 時の少し前の分まで入るので
 * 多めに出る）。それが無ければ、今日の最初の目印。どちらも無ければ null。
 */
export function pickBaseline<T extends { at: number }>(
  snapshots: readonly T[],
  dayStart: number,
): T | null {
  let before: T | null = null;
  let after: T | null = null;
  for (const s of snapshots) {
    if (s.at <= dayStart) {
      if (before === null || s.at > before.at) before = s;
    } else if (after === null || s.at < after.at) {
      after = s;
    }
  }
  return before ?? after;
}

/** 目印の JSON（reconcile_runs.d1_rowids）を読む。形が合わなければ null */
export function parseRowids(text: string | null): RowidSnapshot | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const out: RowidSnapshot = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return null;
    out[k] = v;
  }
  return out;
}

/**
 * reconcile_runs に d1_rowids の列が無いときの誤りか（マイグレーション 0029 を当てる前に Worker を配った間）。
 * そのときは、毎時の突き合わせの記録を、その列を除いて書く（src/reconcile.ts の recordReconcile）
 */
export function beforeD1RowidsMigration(message: string): boolean {
  return /no column named d1_rowids\b|no such column: d1_rowids\b/.test(message);
}
