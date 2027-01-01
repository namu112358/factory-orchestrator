import {
  DIRECTOR_USAGE_DEFAULTS,
  parseUsageLimits,
  type UsageLimits,
  type UsageLimitVars,
} from "../d1/core/sql-usage.ts";
import { parseThrottle, type ThrottleLimits, type ThrottleVars } from "../d1/core/throttle.ts";
import { routePrefix } from "../repository/core/registry.ts";
import { parseAccountRest } from "./core/account-rest.ts";
import {
  parseFireBudget,
  parseFirePortOrder,
  type FireBudget,
  type FireBudgetVars,
  type FirePortOrder,
} from "./core/fire-budget.ts";
import {
  DEFAULT_PORTS_NAME,
  parseLimits,
  parsePortBook,
  parseRefineLimits,
  REFINE_LIMIT_VARS,
  type RefineLimits,
  portAccounts,
  PORTS_PREFIX,
  STORED_PORTS,
  type LimitVars,
  type Limits,
  type PortAccounts,
  type PortBook,
  type PortVars,
  type StoredPorts,
} from "./core/ports.ts";

/**
 * 人ごとの起動の口と枠などの設定を、環境変数から読む（docs/design/routines.md）。
 * 人ごとの口は、`ROUTINE_FIRE_PORTS_` で始まる環境の値を全部読む（秘密の値も env に並ぶ。test/worker/fire-ports.test.ts で確かめる）。
 * どれも任意なので、生成した Env の型には無い（wrangler.jsonc に書かない。無ければ既定）。
 * 合わない値は使わずに既定にし、記録に出す（ログイン名・URL・トークンは出さない）。
 * 関門と起動のたびに呼ばれるので、読んだ結果を値ごとに覚え、同じ値の誤りは 1 回だけ記録に出す（値が替わったら読み直して出す）
 */
const bookMemo = new Map<string, PortBook>();
/** 値を書き換えるたびに鍵が増えるので、溜めすぎない（リポジトリの数より十分に多い） */
const BOOK_MEMO_MAX = 64;
let limitsMemo: { key: string; limits: Limits } | null = null;
let refineMemo: { key: string; limits: RefineLimits } | null = null;
let budgetMemo: { key: string; budget: FireBudget } | null = null;
let usageMemo: { key: string; limits: UsageLimits } | null = null;
let throttleMemo: { key: string; limits: ThrottleLimits } | null = null;
let restMemo: { key: string | undefined; restMs: number } | null = null;
let orderMemo: { key: string | undefined; order: FirePortOrder } | null = null;
const accountsMemo = new WeakMap<PortBook, PortAccounts>();

/** オーケストレーターが、リポジトリ用の環境変数を作るときに重ねる（src/director/scope.ts） */
export { withStoredApp } from "./stored-app.ts";
export { carryOwnerLimits, ownerLimitsIn } from "./owner-limits.ts";
export { carryOwnerPortOrders, ownerPortOrdersIn } from "./owner-port-orders.ts";
export { carryStoredPorts } from "./stored-ports.ts";

export function portVarsOf(env: object): PortVars {
  const record = env as Record<string, unknown>;
  const people: [string, string][] = [];
  for (const name of Object.keys(record)) {
    if (!name.startsWith(PORTS_PREFIX) || name === DEFAULT_PORTS_NAME) continue;
    const raw = str(record[name]);
    if (raw !== undefined) people.push([name.slice(PORTS_PREFIX.length), raw]);
  }
  const director = str(record["directorName"]);
  const stored = record[STORED_PORTS];
  return {
    people,
    defaultUrl: str(record["ROUTINE_FIRE_URL"]),
    defaultToken: str(record["ROUTINE_FIRE_TOKEN"]),
    defaultList: str(record[DEFAULT_PORTS_NAME]),
    perOwner: str(record["FIRE_PORTS_PER_OWNER"]),
    legacy: (str(record["ROUTINE_FIRE_PORTS"]) ?? "").trim() !== "",
    scope: {
      repository: str(record["GITHUB_REPOSITORY"]),
      registry: routePrefix(director === undefined ? {} : { directorName: director }) !== "",
    },
    ...(Array.isArray(stored) ? { stored: stored as StoredPorts[] } : {}),
  };
}

export function portBookOf(env: object): PortBook {
  const vars = portVarsOf(env);
  const key = JSON.stringify(vars);
  const known = bookMemo.get(key);
  if (known) return known;
  const { book, problems } = parsePortBook(vars);
  for (const problem of problems) console.error(`起動の口の設定: ${problem}`);
  if (bookMemo.size >= BOOK_MEMO_MAX) bookMemo.clear();
  bookMemo.set(key, book);
  return book;
}

/** 口の名前 → アカウントの名前（口の値の `account`）。口の帳面ごとに 1 回だけ作る */
export function portAccountsOf(env: object): PortAccounts {
  const book = portBookOf(env);
  const known = accountsMemo.get(book);
  if (known) return known;
  const accounts = portAccounts(book);
  accountsMemo.set(book, accounts);
  return accounts;
}

/** 無い・知らない値なら first */
export function firePortOrderOf(env: object): FirePortOrder {
  const raw = str((env as Record<string, unknown>)["FIRE_PORT_ORDER"]);
  if (orderMemo && orderMemo.key === raw) return orderMemo.order;
  const { order, problems } = parseFirePortOrder(raw);
  for (const problem of problems)
    console.error(`起動の口の選び方の設定: ${problem}。first を使います`);
  orderMemo = { key: raw, order };
  return order;
}

export function limitsOf(env: object): Limits {
  const vars = env as LimitVars;
  const input = {
    WIP_LIMIT_PER_OWNER: str(vars.WIP_LIMIT_PER_OWNER),
    WIP_LIMIT_TOTAL: str(vars.WIP_LIMIT_TOTAL),
  };
  const key = JSON.stringify(input);
  if (limitsMemo?.key === key) return limitsMemo.limits;
  const { limits, problems } = parseLimits(input);
  for (const problem of problems) console.error(`枠の設定: ${problem}。既定を使います`);
  limitsMemo = { key, limits };
  return limits;
}

/**
 * 人ごとのリファインメントの枠の上限（列ごと）。plan のオーケストレーターだけが使う（limitsOf と合わせて関門に渡すと、リファインメントと
 * 実装の枠を分けて数える）
 */
export function refineLimitsOf(env: object): RefineLimits {
  const vars = env as Record<string, unknown>;
  const input = {
    priority: str(vars[REFINE_LIMIT_VARS.priority]),
    scope: str(vars[REFINE_LIMIT_VARS.scope]),
  };
  const key = JSON.stringify(input);
  if (refineMemo?.key === key) return refineMemo.limits;
  const { limits, problems } = parseRefineLimits(input);
  for (const problem of problems) console.error(`枠の設定: ${problem}。既定を使います`);
  refineMemo = { key, limits };
  return limits;
}

/**
 * 起動の回数の設定（無ければ 1 時間に口ごと 30 回・アカウントごと 100 回、残り 10 回で優先度の列のリファインメントを、残り 4 回で
 * 自動の範囲の列のリファインメントと実装を待たせる）
 */
export function fireBudgetOf(env: object): FireBudget {
  const vars = env as Record<string, unknown>;
  const input: FireBudgetVars = {
    FIRE_LIMIT: str(vars["FIRE_LIMIT"]),
    FIRE_LIMIT_WINDOW_MINUTES: str(vars["FIRE_LIMIT_WINDOW_MINUTES"]),
    FIRE_HOLD_REFINE_AT: str(vars["FIRE_HOLD_REFINE_AT"]),
    FIRE_HOLD_IMPLEMENT_AT: str(vars["FIRE_HOLD_IMPLEMENT_AT"]),
    FIRE_LIMIT_PER_ACCOUNT: str(vars["FIRE_LIMIT_PER_ACCOUNT"]),
  };
  const key = JSON.stringify(input);
  if (budgetMemo?.key === key) return budgetMemo.budget;
  const { budget, problems } = parseFireBudget(input);
  for (const problem of problems) console.error(`起動の回数の設定: ${problem}。既定を使います`);
  budgetMemo = { key, budget };
  return budget;
}

/**
 * オーケストレーターの SQLite の 1 日の読み書きの行の上限と、毎時のまとめに 1 行足すしきい値（無ければ DIRECTOR_USAGE_DEFAULTS。
 * docs/design/director.md）
 */
export function directorUsageLimitsOf(env: object): UsageLimits {
  const vars = env as Record<string, unknown>;
  const input: UsageLimitVars = {
    rowsReadLimit: str(vars["DIRECTOR_ROWS_READ_LIMIT"]),
    rowsWrittenLimit: str(vars["DIRECTOR_ROWS_WRITTEN_LIMIT"]),
    alertRatio: str(vars["DIRECTOR_ROWS_ALERT_RATIO"]),
  };
  const key = JSON.stringify(input);
  if (usageMemo?.key === key) return usageMemo.limits;
  const { limits, problems } = parseUsageLimits(input, DIRECTOR_USAGE_DEFAULTS, {
    rowsReadLimit: "DIRECTOR_ROWS_READ_LIMIT",
    rowsWrittenLimit: "DIRECTOR_ROWS_WRITTEN_LIMIT",
    alertRatio: "DIRECTOR_ROWS_ALERT_RATIO",
  });
  for (const problem of problems) console.error(`読み書きの行の設定: ${problem}。既定を使います`);
  usageMemo = { key, limits };
  return limits;
}

/**
 * オーケストレーターの溜め置き（outbox）の行の数の上限と、書く量を絞るしきい値（無ければ、1 日の書き込みの上限の 10% と 0.9。
 * src/d1/core/throttle.ts・docs/design/director.md）
 */
export function directorThrottleOf(env: object): ThrottleLimits {
  const vars = env as Record<string, unknown>;
  const input: ThrottleVars = {
    outboxLimit: str(vars["DIRECTOR_OUTBOX_LIMIT"]),
    throttleRatio: str(vars["DIRECTOR_THROTTLE_RATIO"]),
  };
  const writtenLimit = directorUsageLimitsOf(env).writtenLimit;
  const key = JSON.stringify({ ...input, writtenLimit });
  if (throttleMemo?.key === key) return throttleMemo.limits;
  const { limits, problems } = parseThrottle(input, writtenLimit, {
    outboxLimit: "DIRECTOR_OUTBOX_LIMIT",
    throttleRatio: "DIRECTOR_THROTTLE_RATIO",
  });
  for (const problem of problems) console.error(`書く量を絞る設定: ${problem}。既定を使います`);
  throttleMemo = { key, limits };
  return limits;
}

/** 使用量の上限で休んだアカウントの休みの長さ（無ければ 60 分。core/account-rest.ts） */
export function accountRestMsOf(env: object): number {
  const raw = str((env as Record<string, unknown>)["ACCOUNT_REST_MINUTES"]);
  if (restMemo && restMemo.key === raw) return restMemo.restMs;
  const { restMs, problems } = parseAccountRest(raw);
  for (const problem of problems)
    console.error(`アカウントの休みの設定: ${problem}。既定を使います`);
  restMemo = { key: raw, restMs };
  return restMs;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
