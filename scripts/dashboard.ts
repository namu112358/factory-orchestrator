/**
 * 監視のダッシュボードに載せる JSON を、D1 の行から作る純な関数。D1 を読み、ファイルに書くのは scripts/collect-dashboard.ts。
 * JSON の形は docs/runbooks/dashboard.md。
 */
import { readArgs } from "./args.ts";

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
  /** NULL は結果が分からない（オーケストレーターが /fire を呼ぶ前に書き、結果を渡す前に落ちた行） */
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

/** owner/name。GitHub の owner は英数字で始まる。頭が `-` の値を通さない */
const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/u;

/** 問い合わせに入れるリポジトリ。入れる直前にも、形を確かめた値を返す（Sonar S8705） */
export const repositoryName = (repository: string): string => {
  if (!REPOSITORY_PATTERN.test(repository))
    throw new Error(`リポジトリの形が合わない: ${repository}`);
  return repository;
};

/** D1 の名前。頭が `-` だと wrangler が引数と読むので、頭は英数字か `_` に限る */
const DATABASE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/u;

const usableName = (name: unknown): name is string =>
  typeof name === "string" && DATABASE_PATTERN.test(name);

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : null;

/** 手元の D1: wrangler の設定（wrangler.jsonc を読んだ値）の d1_databases の名前。形の合わない名前は除く */
export const d1Names = (config: unknown): string[] => {
  const list = fieldOf(config, "d1_databases");
  if (!Array.isArray(list)) return [];
  return list.map((d: unknown) => fieldOf(d, "database_name")).filter(usableName);
};

/** 本番の D1: `wrangler d1 list --json` の出力（アカウントの D1 の一覧）の名前。形の合わない名前は除く */
export const d1NamesOfList = (stdout: string): string[] => {
  // JSON の前に行があっても読む（行の頭の `[` から）。`▲ [WARNING]` のような行の途中の `[` は読まない
  const start = stdout.search(/^\[/mu);
  if (start === -1) throw new Error("wrangler d1 list の出力に JSON が無い");
  const parsed: unknown = JSON.parse(stdout.slice(start));
  if (!Array.isArray(parsed)) throw new Error("wrangler d1 list の出力が配列でない");
  return parsed.map((d: unknown) => fieldOf(d, "name")).filter(usableName);
};

/**
 * --database の値を、流す先にある D1 の名前のどれかに限り、一覧の側の文字を返す。
 * 引数の文字は、形を確かめても Sonar が wrangler の引数になりうる値と見る（S8705。正規表現・頭の `-` の確かめ・
 * `--` を前に置く形のどれでも消えなかった）ので、wrangler には一覧の側の文字を渡す
 */
export const databaseIn = (names: readonly string[], wanted: string): string => {
  for (const name of names) if (name === wanted) return name;
  const known = names.length > 0 ? names.join("・") : "無い";
  throw new Error(`--database は、流す先にある D1 の名前にする（ある D1: ${known}）: ${wanted}`);
};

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
  [...reviewsByIssue(reviews).values()].map((list) => list.at(-1)!);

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

/** 隣の見直しとの差を、前の行の phase の時間として足す（最後の行は now まで）。単位はミリ秒 */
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

/** UTC の 1 時間ごと。時間帯は、行の無い時間も空けずに並べる */
export const buildHourly = (rows: Rows, w: Window): Hourly => {
  const times = [...rows.fires.map((f) => f.called_at), ...rows.reads.map((r) => r.at)];
  if (times.length === 0) return { ...period(w), hours: [] };
  const first = hourOf(
    Math.max(
      w.since,
      times.reduce((a, b) => Math.min(a, b), Infinity),
    ),
  );
  const last = hourOf(
    Math.max(
      w.now,
      times.reduce((a, b) => Math.max(a, b), -Infinity),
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

/** board と lead の題を読む Issue */
export const issuesNeedingTitles = (rows: Rows): number[] =>
  [...new Set(rows.reviews.map((r) => r.issue))].sort((a, b) => a - b);

/** ログイン名の当たりを見るため、文字を GitHub のログイン名に使える字の並びに切る */
const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^a-z0-9-]+/u)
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

/** ISO 8601 か UNIX 時刻のミリ秒 */
export const parseSince = (value: string): number => {
  const ms = /^\d+$/u.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`--since が読めない: ${value}`);
  return ms;
};

const USAGE =
  "--repository <owner/name> --out <出力先> [--since <時刻>] [--remote|--local] [--database <名前>] [--deny-logins <a,b>]";

export const parseArgs = (argv: readonly string[], now: number): Options => {
  const { values, tokens: order } = readArgs(
    {
      args: [...argv],
      tokens: true,
      options: {
        repository: { type: "string" },
        out: { type: "string" },
        since: { type: "string" },
        remote: { type: "boolean" },
        local: { type: "boolean" },
        database: { type: "string", default: "routines-metrics" },
        "deny-logins": { type: "string", default: "" },
      },
    },
    USAGE,
  );
  const { repository, out } = values;
  if (repository === undefined) throw new Error("--repository が要る");
  const repo = repositoryName(repository);
  if (out === undefined) throw new Error("--out が要る");
  // --remote と --local は、後に書いたほうを使う
  const last = order.findLast(
    (t) => t.kind === "option" && (t.name === "remote" || t.name === "local"),
  );
  return {
    repository: repo,
    out,
    since: values.since === undefined ? now - DAY_MS : parseSince(values.since),
    mode: last?.kind === "option" && last.name === "local" ? "local" : "remote",
    database: values.database,
    denyLogins: values["deny-logins"]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
};

export const renderQuery = (sql: string, repository: string, since: number): string => {
  const sinceText = String(since);
  if (!Number.isSafeInteger(since) || !/^\d+$/u.test(sinceText))
    throw new Error(`期間の始まりが合わない: ${since}`);
  const out = sql
    .replaceAll("__REPOSITORY__", repositoryName(repository))
    .replaceAll("__SINCE__", sinceText);
  if (/__[A-Z]+__/u.test(out)) throw new Error("置き換えていない仮の文字がある");
  return out;
};

/** `wrangler d1 execute --json` の出力から行を取り出す（文ごとの結果をつなぐ） */
export const rowsOfWranglerJson = (stdout: string): Record<string, unknown>[] => {
  const start = stdout.indexOf("[");
  if (start === -1) throw new Error("wrangler の出力に JSON が無い");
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
