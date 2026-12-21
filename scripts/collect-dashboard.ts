/**
 * 監視のダッシュボードの材料を D1 から集め、5 つの JSON を書く道具（使い方は docs/runbooks/dashboard.md）。
 *
 *   node --experimental-strip-types scripts/collect-dashboard.ts --repository owner/name --out ./dashboard
 *
 * D1 は手元の wrangler の認証で、Issue の題は GitHub の API で読む（非公開のリポジトリは環境変数 GH_TOKEN に
 * `gh auth token` の値を渡す）。トークンはファイルにも出力にも書かない。
 * wrangler は PATH から探さず（PATH に置かれた別の物を動かさないため）、リポジトリに入れた版を今の node で動かす。
 * 判定と JSON の形は scripts/dashboard.ts（純な関数）。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertSafe,
  buildDashboard,
  DATABASE_PATTERN,
  databaseName,
  issuesNeedingTitles,
  type Options,
  parseArgs,
  renderQuery,
  rowsOfWranglerJson,
  type Rows,
  toCostRow,
  toFireRow,
  toReadRow,
  toReviewRow,
} from "./dashboard.ts";
import { fileInside, writeInside } from "./paths.ts";

const QUERIES = {
  reviews: "dashboard-reviews.sql",
  reads: "dashboard-reads.sql",
  fires: "dashboard-fires.sql",
  costs: "dashboard-costs.sql",
} as const;

const WRANGLER = fileURLToPath(
  new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
);

/**
 * `node` に渡す引数（リポジトリに入れた wrangler で、SQL を 1 つ流す）。どの値も wrangler の引数と読まれない形にする。
 * D1 の名前は渡す直前に形を確かめた値を入れ、--remote・--local は決まった文字にする。SQL は `--command=` に続けて 1 つの引数で渡す
 * （問い合わせは SQL のコメント `-- ` で始まるので、`--command` と分けると、wrangler が SQL を引数と読んで流せない）
 */
export const wranglerArgs = (opts: Pick<Options, "database" | "mode">, sql: string): string[] => [
  WRANGLER,
  "d1",
  "execute",
  databaseName(opts.database),
  opts.mode === "local" ? "--local" : "--remote",
  "--json",
  `--command=${sql}`,
];

// 一時の試し（Sonar S8705 が確かめた値と読む形を見る。次の commit で戻す）。動かさない
const probeA = (opts: Options): void => {
  const database = opts.database;
  if (!DATABASE_PATTERN.test(database)) throw new Error("A");
  execFileSync(process.execPath, [WRANGLER, database]);
};
const probeB = (opts: Options): void => {
  const database = opts.database;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/u.test(database)) throw new Error("B");
  execFileSync(process.execPath, [WRANGLER, database]);
};
const probeC = (opts: Options): void => {
  execFileSync(process.execPath, [WRANGLER, "--", opts.database]);
};
const localDatabase = (name: string): string => {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/u.test(name)) throw new Error("D");
  return name;
};
const probeD = (opts: Options): void => {
  execFileSync(process.execPath, [WRANGLER, localDatabase(opts.database)]);
};
const probeE = (opts: Options): void => {
  const database = opts.database;
  if (database.startsWith("-")) throw new Error("E");
  execFileSync(process.execPath, [WRANGLER, database]);
};

/**
 * 置き換えた SQL を --command= で渡す。--remote と --file を合わせると、wrangler は D1 の import の API を通り、
 * SELECT の行を返さず（要約の 1 行だけ）、その間 D1 が使えなくなるため、--file は使わない。
 * execFileSync はシェルを通さず、renderQuery がリポジトリの形と時刻を確かめているので、--command に渡しても安全。
 */
const queryRows = (opts: Options, file: string): Record<string, unknown>[] => {
  const template = readFileSync(new URL(`../queries/${file}`, import.meta.url), "utf8");
  const probe = process.env["SONAR_PROBE"];
  if (probe === "A") probeA(opts);
  if (probe === "B") probeB(opts);
  if (probe === "C") probeC(opts);
  if (probe === "D") probeD(opts);
  if (probe === "E") probeE(opts);
  const args = wranglerArgs(opts, renderQuery(template, opts.repository, opts.since));
  const stdout = execFileSync(process.execPath, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 256 * 1024 * 1024,
  });
  return rowsOfWranglerJson(stdout);
};

/** 読めなければ null にして続ける */
export const readTitle = async (
  repository: string,
  issue: number,
  token: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<string | null> => {
  try {
    const res = await fetcher(`https://api.github.com/repos/${repository}/issues/${issue}`, {
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const title = typeof body === "object" && body !== null ? Reflect.get(body, "title") : null;
    return typeof title === "string" && title !== "" ? title : null;
  } catch {
    return null;
  }
};

/** 題の要る Issue ごとに、1 つずつ題を読む。GH_TOKEN が空なら、トークン無しで読む */
export const readTitles = async (
  repository: string,
  issues: readonly number[],
  env: NodeJS.ProcessEnv,
  fetcher: typeof fetch = fetch,
): Promise<Map<number, string | null>> => {
  const token = env["GH_TOKEN"]?.trim() || undefined;
  const titles = new Map<number, string | null>();
  for (const n of issues) titles.set(n, await readTitle(repository, n, token, fetcher));
  return titles;
};

/**
 * 書き出す先は今のディレクトリ（cwd）の中に限る。道具はエージェントからも流せるので、思わぬ場所に書かせない（Sonar S8707）。
 * 書き出す先は実のパスに直して確かめてから作り、JSON も 1 つずつ確かめて書く
 */
export const writeDashboard = (
  out: string,
  files: Readonly<Record<string, unknown>>,
  cwd: string,
): string => {
  const dir = fileInside(out, cwd);
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files))
    writeInside(join(dir, `${name}.json`), cwd, `${JSON.stringify(value, null, 2)}\n`);
  return dir;
};

const main = async (): Promise<void> => {
  const now = Date.now();
  const opts = parseArgs(process.argv.slice(2), now);
  const rows: Rows = {
    reviews: queryRows(opts, QUERIES.reviews).map(toReviewRow),
    reads: queryRows(opts, QUERIES.reads).map(toReadRow),
    fires: queryRows(opts, QUERIES.fires).map(toFireRow),
    costs: queryRows(opts, QUERIES.costs).map(toCostRow),
  };
  const titles = await readTitles(opts.repository, issuesNeedingTitles(rows), process.env);
  const dashboard = buildDashboard(rows, titles, {
    repository: opts.repository,
    since: opts.since,
    now,
  });
  // 書く前に 5 つとも守りを通す（1 つでも断られたら、どれも書かない）
  for (const value of Object.values(dashboard))
    assertSafe(value, opts.denyLogins, [opts.repository]);
  const dir = writeDashboard(opts.out, dashboard, process.cwd());
  console.log(`${Object.keys(dashboard).length} つの JSON を ${dir} に書いた`);
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename)
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
