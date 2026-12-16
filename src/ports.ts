import {
  DEFAULT_PORTS_NAME,
  parseLimits,
  parsePortBook,
  parseRefineLimit,
  PORTS_PREFIX,
  type LimitVars,
  type Limits,
  type PortBook,
  type PortVars,
} from "./core/ports.ts";

/**
 * 人ごとの起動の口（秘密の値 ROUTINE_FIRE_PORTS_<ログイン名>・ROUTINE_FIRE_PORTS_DEFAULT と ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN）と、
 * 枠の設定（WIP_LIMIT_PER_OWNER・WIP_LIMIT_TOTAL）を環境変数から読む（Issue #125・#128。docs/routines.md）。
 * 人ごとの口は、`ROUTINE_FIRE_PORTS_` で始まる環境の値を全部読む（秘密の値も env に並ぶ。test/worker/fire-ports.test.ts で確かめる）。
 * どれも任意なので、生成した Env の型には無い（wrangler.jsonc に書かない。無ければ既定）。
 * 合わない値は使わずに既定にし、記録に出す（ログイン名・URL・トークンは出さない）。
 * 関門と起動のたびに呼ばれるので、読んだ結果を値ごとに覚え、同じ値の誤りは 1 回だけ記録に出す（値が替わったら読み直して出す）
 */
let bookMemo: { key: string; book: PortBook } | null = null;
let limitsMemo: { key: string; limits: Limits } | null = null;
let refineMemo: { key: string | undefined; limit: number } | null = null;

/** 環境の値から、起動の口の設定を集める */
export function portVarsOf(env: object): PortVars {
  const record = env as Record<string, unknown>;
  const people: [string, string][] = [];
  for (const name of Object.keys(record)) {
    if (!name.startsWith(PORTS_PREFIX) || name === DEFAULT_PORTS_NAME) continue;
    const raw = str(record[name]);
    if (raw !== undefined) people.push([name.slice(PORTS_PREFIX.length), raw]);
  }
  return {
    people,
    defaultUrl: str(record["ROUTINE_FIRE_URL"]),
    defaultToken: str(record["ROUTINE_FIRE_TOKEN"]),
    defaultList: str(record[DEFAULT_PORTS_NAME]),
    perOwner: str(record["FIRE_PORTS_PER_OWNER"]),
    legacy: (str(record["ROUTINE_FIRE_PORTS"]) ?? "").trim() !== "",
  };
}

export function portBookOf(env: object): PortBook {
  const vars = portVarsOf(env);
  const key = JSON.stringify(vars);
  if (bookMemo && bookMemo.key === key) return bookMemo.book;
  const { book, problems } = parsePortBook(vars);
  for (const problem of problems) console.error(`起動の口の設定: ${problem}`);
  bookMemo = { key, book };
  return book;
}

export function limitsOf(env: object): Limits {
  const vars = env as LimitVars;
  const input = {
    WIP_LIMIT_PER_OWNER: str(vars.WIP_LIMIT_PER_OWNER),
    WIP_LIMIT_TOTAL: str(vars.WIP_LIMIT_TOTAL),
  };
  const key = JSON.stringify(input);
  if (limitsMemo && limitsMemo.key === key) return limitsMemo.limits;
  const { limits, problems } = parseLimits(input);
  for (const problem of problems) console.error(`枠の設定: ${problem}。既定を使います`);
  limitsMemo = { key, limits };
  return limits;
}

/**
 * 人ごとのリファインメントの枠の上限（WIP_LIMIT_REFINE_PER_OWNER。無ければ 3。Issue #204）。plan の指揮だけが使う
 * （limitsOf と合わせて関門に渡すと、リファインメントと実装の枠を分けて数える）
 */
export function refineLimitOf(env: object): number {
  const raw = str((env as Record<string, unknown>)["WIP_LIMIT_REFINE_PER_OWNER"]);
  if (refineMemo && refineMemo.key === raw) return refineMemo.limit;
  const { limit, problems } = parseRefineLimit(raw);
  for (const problem of problems) console.error(`枠の設定: ${problem}。既定を使います`);
  refineMemo = { key: raw, limit };
  return limit;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
