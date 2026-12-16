/**
 * 監視のダッシュボードに載せる 5 つの JSON（board・lead・hourly・waits・summary）を、D1 の行から作る（Issue #198）。
 *
 * 純な関数だけを置く。GitHub も Cloudflare も読まず、時刻は引数で受ける。D1 を読み、ファイルに書くのは
 * scripts/collect-dashboard.ts。JSON の形は docs/dashboard-data.md。
 */

/** 見直しの行（queries/dashboard-reviews.sql） */
export type ReviewRow = {
  issue: number;
  at: number;
  cause: string | null;
  phase: string | null;
  wait: string | null;
  api_calls: number;
};

/** 読みの行（queries/dashboard-reads.sql） */
export type ReadRow = { at: number; api_calls: number };

/** 起動の行（queries/dashboard-fires.sql） */
export type FireRow = {
  issue: number;
  job: string;
  /** NULL は結果が分からない（指揮が /fire を呼ぶ前に書き、結果を渡す前に落ちた行） */
  result: string | null;
  http_status: number | null;
  called_at: number;
};

/** 費用の行（queries/dashboard-costs.sql） */
export type CostRow = { issue: number | null; at: number; cost_usd: number };

export type Rows = {
  reviews: ReviewRow[];
  reads: ReadRow[];
  fires: FireRow[];
  costs: CostRow[];
};

/** Issue の番号 → 題（読めなかった題は null） */
export type Titles = ReadonlyMap<number, string | null>;

export type Window = { repository: string; since: number; now: number };

type Period = { repository: string; since: string; until: string };

export type Board = Period & {
  issues: {
    issue: number;
    title: string | null;
    phase: string | null;
    wait: string | null;
    at: string;
  }[];
};

export type Lead = Period & {
  issues: {
    issue: number;
    title: string | null;
    phases: Record<string, number>;
    total_ms: number;
  }[];
};

export type Hourly = Period & {
  hours: { hour: string; fires: Record<string, number>; fires_total: number; api_calls: number }[];
};

export type Waits = Period & {
  phase_waits: Record<string, number>;
  human_waits: Record<string, number>;
  phase_waits_total: number;
  human_waits_total: number;
};

export type Summary = Period & {
  issues: number;
  fires: number;
  fires_by_result: Record<string, number>;
  api_calls: number;
  cost_usd: number;
  cost_by_issue: { issue: number | null; cost_usd: number }[];
};

export type Dashboard = {
  board: Board;
  lead: Lead;
  hourly: Hourly;
  waits: Waits;
  summary: Summary;
};

/** 結果の分からない起動（routine_fire_attempts.result が NULL）を数える名前 */
export const UNKNOWN_FIRE_RESULT = "(unknown)";

/**
 * 起動の結果（routine_fire_attempts.result の CHECK と同じ）と、結果の分からない起動。
 * 無い結果も 0 で出し、形をそろえる
 */
export const FIRE_RESULTS = [
  "fired",
  "rate-limited",
  "error",
  "fatal",
  "dropped-shadow",
  UNKNOWN_FIRE_RESULT,
] as const;

/** 工程の名前が無い見直しの行を数える名前 */
export const UNKNOWN_PHASE = "(unknown)";

const HOUR_MS = 60 * 60 * 1000;

export const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** 出さないキー（人やセッション・ホストに結びつく） */
export const FORBIDDEN_KEYS = [
  "session_id",
  "ccr_session_id",
  "owner",
  "login",
  "user",
  "host",
  "hostname",
  "email",
] as const;

const iso = (ms: number): string => new Date(ms).toISOString();

const period = (w: Window): Period => ({
  repository: w.repository,
  since: iso(w.since),
  until: iso(w.now),
});

/** 米ドルの和の丸め（浮動小数の端を落とす） */
const usd = (n: number): number => Math.round(n * 1e6) / 1e6;

const titleOf = (titles: Titles, issue: number): string | null => titles.get(issue) ?? null;

/** 見直しの行を Issue ごとに、時刻の順に分ける */
const reviewsByIssue = (reviews: readonly ReviewRow[]): Map<number, ReviewRow[]> => {
  const byIssue = new Map<number, ReviewRow[]>();
  for (const r of reviews) {
    const list = byIssue.get(r.issue) ?? [];
    list.push(r);
    byIssue.set(r.issue, list);
  }
  for (const list of byIssue.values()) list.sort((a, b) => a.at - b.at);
  return new Map([...byIssue.entries()].sort(([a], [b]) => a - b));
};

const lastReviews = (reviews: readonly ReviewRow[]): ReviewRow[] =>
  [...reviewsByIssue(reviews).values()].map((list) => list[list.length - 1]!);

const increment = (counts: Record<string, number>, key: string, by = 1): void => {
  counts[key] = (counts[key] ?? 0) + by;
};

const emptyFireCounts = (): Record<string, number> =>
  Object.fromEntries(FIRE_RESULTS.map((r) => [r, 0])) as Record<string, number>;

export const buildBoard = (rows: Rows, titles: Titles, w: Window): Board => ({
  ...period(w),
  issues: lastReviews(rows.reviews).map((r) => ({
    issue: r.issue,
    title: titleOf(titles, r.issue),
    phase: r.phase,
    wait: r.wait,
    at: iso(r.at),
  })),
});

/**
 * 工程の時間。見直しの行を時刻の順に並べ、隣の行との差を前の行の phase の時間として足す。
 * 最後の行は now までを足す（now が前なら 0）。単位はミリ秒。
 */
export const buildLead = (rows: Rows, titles: Titles, w: Window): Lead => ({
  ...period(w),
  issues: [...reviewsByIssue(rows.reviews).entries()].map(([issue, list]) => {
    const phases: Record<string, number> = {};
    let total = 0;
    list.forEach((r, i) => {
      const end = i + 1 < list.length ? list[i + 1]!.at : w.now;
      const ms = Math.max(0, end - r.at);
      increment(phases, r.phase ?? UNKNOWN_PHASE, ms);
      total += ms;
    });
    return { issue, title: titleOf(titles, issue), phases, total_ms: total };
  }),
});

const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;

/**
 * UTC の 1 時間ごとの起動（result ごとの本数）と読み（api_calls の合計）。
 * 時間帯は、期間の始まりと最初の行の遅いほうの時間帯から、now と最後の行の遅いほうの時間帯まで、間を空けずに並べる。
 * 行が 1 つも無ければ空。
 */
export const buildHourly = (rows: Rows, w: Window): Hourly => {
  const times = [...rows.fires.map((f) => f.called_at), ...rows.reads.map((r) => r.at)];
  if (times.length === 0) return { ...period(w), hours: [] };
  const first = hourOf(
    Math.max(
      w.since,
      times.reduce((a, b) => Math.min(a, b)),
    ),
  );
  const last = hourOf(
    Math.max(
      w.now,
      times.reduce((a, b) => Math.max(a, b)),
    ),
  );
  const hours = new Map<number, Hourly["hours"][number]>();
  for (let h = first; h <= last; h += HOUR_MS) {
    hours.set(h, { hour: iso(h), fires: emptyFireCounts(), fires_total: 0, api_calls: 0 });
  }
  for (const f of rows.fires) {
    const slot = hours.get(hourOf(f.called_at));
    if (!slot) continue;
    increment(slot.fires, f.result ?? UNKNOWN_FIRE_RESULT);
    slot.fires_total += 1;
  }
  for (const r of rows.reads) {
    const slot = hours.get(hourOf(r.at));
    if (!slot) continue;
    slot.api_calls += r.api_calls;
  }
  return { ...period(w), hours: [...hours.values()] };
};

/**
 * 今の待ち（期間の中で最後の見直しの phase が -wait で終わる Issue の数を phase ごとに）と、
 * 人待ち（最後の見直しの wait が NULL でない Issue の数を wait ごとに）。
 */
export const buildWaits = (rows: Rows, w: Window): Waits => {
  const phaseWaits: Record<string, number> = {};
  const humanWaits: Record<string, number> = {};
  for (const r of lastReviews(rows.reviews)) {
    if (r.phase !== null && r.phase.endsWith("-wait")) increment(phaseWaits, r.phase);
    if (r.wait !== null) increment(humanWaits, r.wait);
  }
  const sum = (c: Record<string, number>): number => Object.values(c).reduce((a, b) => a + b, 0);
  return {
    ...period(w),
    phase_waits: phaseWaits,
    human_waits: humanWaits,
    phase_waits_total: sum(phaseWaits),
    human_waits_total: sum(humanWaits),
  };
};

/**
 * 全体の数字。issues は、見直し・起動・費用のどれかに出た Issue の数（番号の無い費用は数えない）。
 * cost_by_issue は番号の順（番号の無い費用は最後に null でまとめる）。
 */
export const buildSummary = (rows: Rows, w: Window): Summary => {
  const issues = new Set<number>();
  for (const r of rows.reviews) issues.add(r.issue);
  for (const f of rows.fires) issues.add(f.issue);
  const byResult = emptyFireCounts();
  for (const f of rows.fires) increment(byResult, f.result ?? UNKNOWN_FIRE_RESULT);
  const costs = new Map<number | null, number>();
  let cost = 0;
  for (const c of rows.costs) {
    if (c.issue !== null) issues.add(c.issue);
    costs.set(c.issue, (costs.get(c.issue) ?? 0) + c.cost_usd);
    cost += c.cost_usd;
  }
  const costByIssue = [...costs.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a - b))
    .map(([issue, c]) => ({ issue, cost_usd: usd(c) }));
  return {
    ...period(w),
    issues: issues.size,
    fires: rows.fires.length,
    fires_by_result: byResult,
    api_calls: rows.reads.reduce((a, r) => a + r.api_calls, 0),
    cost_usd: usd(cost),
    cost_by_issue: costByIssue,
  };
};

export const buildDashboard = (rows: Rows, titles: Titles, w: Window): Dashboard => ({
  board: buildBoard(rows, titles, w),
  lead: buildLead(rows, titles, w),
  hourly: buildHourly(rows, w),
  waits: buildWaits(rows, w),
  summary: buildSummary(rows, w),
});

/** 題に出てくる Issue の番号（board と lead の題を読む先） */
export const issuesNeedingTitles = (rows: Rows): number[] =>
  [...new Set(rows.reviews.map((r) => r.issue))].sort((a, b) => a - b);

/** ログイン名の当たりを見るため、文字を GitHub のログイン名に使える字の並びに切る */
const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .filter(Boolean);

/**
 * 出すものの守り。禁止のキーか、渡されたログイン名（大文字小文字を問わず、字の並びとして一致）が入っていたら投げる。
 * allowValues の文字（リポジトリの名前など、出すと決めた値）と全く同じ文字は、ログイン名を見ない。
 */
export const assertSafe = (
  value: unknown,
  denyLogins: readonly string[],
  allowValues: readonly string[] = [],
  path = "$",
): void => {
  const deny = new Set(denyLogins.map((l) => l.trim().toLowerCase()).filter(Boolean));
  const allow = new Set(allowValues);
  const walk = (v: unknown, at: string): void => {
    if (typeof v === "string") {
      if (allow.has(v)) return;
      if (tokens(v).some((t) => deny.has(t)))
        throw new Error(`出さない値（ログイン名）が ${at} にある`);
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${at}[${i}]`));
      return;
    }
    if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if ((FORBIDDEN_KEYS as readonly string[]).includes(k.toLowerCase())) {
          throw new Error(`出さないキー ${k} が ${at} にある`);
        }
        if (tokens(k).some((t) => deny.has(t)))
          throw new Error(`出さない値（ログイン名）が ${at} のキーにある`);
        walk(x, `${at}.${k}`);
      }
    }
  };
  walk(value, path);
};

export type Options = {
  repository: string;
  out: string;
  since: number;
  mode: "remote" | "local";
  database: string;
  denyLogins: string[];
};

const DAY_MS = 24 * HOUR_MS;

/** --since の値（ISO 8601 か UNIX 時刻のミリ秒）を読む */
export const parseSince = (value: string): number => {
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`--since が読めない: ${value}`);
  return ms;
};

/** 引数を読む。合わなければ投げる */
export const parseArgs = (argv: readonly string[], now: number): Options => {
  const opts: Partial<Options> & { denyLogins: string[] } = {
    since: now - DAY_MS,
    mode: "remote",
    database: "routines-metrics",
    denyLogins: [],
  };
  const value = (i: number, name: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} に値が無い`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--repository":
        opts.repository = value(i++, arg);
        break;
      case "--out":
        opts.out = value(i++, arg);
        break;
      case "--since":
        opts.since = parseSince(value(i++, arg));
        break;
      case "--remote":
        opts.mode = "remote";
        break;
      case "--local":
        opts.mode = "local";
        break;
      case "--database":
        opts.database = value(i++, arg);
        break;
      case "--deny-logins":
        opts.denyLogins = value(i++, arg)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      default:
        throw new Error(`知らない引数: ${arg}`);
    }
  }
  if (opts.repository === undefined) throw new Error("--repository が要る");
  if (!REPOSITORY_PATTERN.test(opts.repository))
    throw new Error(`--repository の形が合わない: ${opts.repository}`);
  if (opts.out === undefined) throw new Error("--out が要る");
  if (!/^[A-Za-z0-9_-]+$/.test(opts.database!))
    throw new Error(`--database の形が合わない: ${opts.database}`);
  return opts as Options;
};

/** 問い合わせの仮の文字（__REPOSITORY__・__SINCE__）を置き換える。置き換え残しがあれば投げる */
export const renderQuery = (sql: string, repository: string, since: number): string => {
  if (!REPOSITORY_PATTERN.test(repository))
    throw new Error(`リポジトリの形が合わない: ${repository}`);
  if (!Number.isSafeInteger(since) || since < 0)
    throw new Error(`期間の始まりが合わない: ${since}`);
  const out = sql.replaceAll("__REPOSITORY__", repository).replaceAll("__SINCE__", String(since));
  if (/__[A-Z]+__/.test(out)) throw new Error("置き換えていない仮の文字がある");
  return out;
};

/** `wrangler d1 execute --json` の出力から行を取り出す（文ごとの結果をつなぐ） */
export const rowsOfWranglerJson = (stdout: string): Record<string, unknown>[] => {
  const start = stdout.indexOf("[");
  if (start < 0) throw new Error("wrangler の出力に JSON が無い");
  const parsed: unknown = JSON.parse(stdout.slice(start));
  if (!Array.isArray(parsed)) throw new Error("wrangler の出力が配列でない");
  const rows: Record<string, unknown>[] = [];
  for (const result of parsed) {
    const r = (result as { results?: unknown } | null)?.results;
    if (!Array.isArray(r)) throw new Error("wrangler の出力に results が無い");
    rows.push(...(r as Record<string, unknown>[]));
  }
  return rows;
};

const num = (v: unknown, name: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${name} が数でない`);
  return v;
};
const numOrNull = (v: unknown, name: string): number | null => (v === null ? null : num(v, name));
const str = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new Error(`${name} が文字でない`);
  return v;
};
const strOrNull = (v: unknown, name: string): string | null => (v === null ? null : str(v, name));

export const toReviewRow = (r: Record<string, unknown>): ReviewRow => ({
  issue: num(r.issue, "issue"),
  at: num(r.at, "at"),
  cause: strOrNull(r.cause ?? null, "cause"),
  phase: strOrNull(r.phase ?? null, "phase"),
  wait: strOrNull(r.wait ?? null, "wait"),
  api_calls: num(r.api_calls, "api_calls"),
});

export const toReadRow = (r: Record<string, unknown>): ReadRow => ({
  at: num(r.at, "at"),
  api_calls: num(r.api_calls, "api_calls"),
});

export const toFireRow = (r: Record<string, unknown>): FireRow => ({
  issue: num(r.issue, "issue"),
  job: str(r.job, "job"),
  result: strOrNull(r.result ?? null, "result"),
  http_status: numOrNull(r.http_status ?? null, "http_status"),
  called_at: num(r.called_at, "called_at"),
});

export const toCostRow = (r: Record<string, unknown>): CostRow => ({
  issue: numOrNull(r.issue ?? null, "issue"),
  at: num(r.at, "at"),
  cost_usd: num(r.cost_usd, "cost_usd"),
});
