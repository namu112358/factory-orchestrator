/**
 * 監視のダッシュボードの材料を D1 から集め、5 つの JSON を書く道具（Issue #198。使い方は docs/dashboard-data.md）。
 *
 *   node --experimental-strip-types scripts/collect-dashboard.ts --repository owner/name --out ./dashboard
 *
 * D1 は手元の wrangler の認証で、Issue の題は手元の gh の認証で読む。鍵・トークンは扱わない。
 * 判定と JSON の形は scripts/dashboard.ts（純な関数）。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertSafe,
  buildDashboard,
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

const QUERIES = {
  reviews: "dashboard-reviews.sql",
  reads: "dashboard-reads.sql",
  fires: "dashboard-fires.sql",
  costs: "dashboard-costs.sql",
} as const;

const queryRows = (opts: Options, dir: string, file: string): Record<string, unknown>[] => {
  const template = readFileSync(new URL(`../queries/${file}`, import.meta.url), "utf8");
  const path = join(dir, file);
  writeFileSync(path, renderQuery(template, opts.repository, opts.since));
  const stdout = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", opts.database, `--${opts.mode}`, "--json", "--file", path],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 256 * 1024 * 1024 },
  );
  return rowsOfWranglerJson(stdout);
};

const readTitle = (repository: string, issue: number): string | null => {
  try {
    const out = execFileSync(
      "gh",
      ["api", `repos/${repository}/issues/${issue}`, "--jq", ".title"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return out.replace(/\n$/, "") || null;
  } catch {
    return null;
  }
};

const main = (): void => {
  const now = Date.now();
  const opts = parseArgs(process.argv.slice(2), now);
  const dir = mkdtempSync(join(tmpdir(), "dashboard-"));
  let rows: Rows;
  try {
    rows = {
      reviews: queryRows(opts, dir, QUERIES.reviews).map(toReviewRow),
      reads: queryRows(opts, dir, QUERIES.reads).map(toReadRow),
      fires: queryRows(opts, dir, QUERIES.fires).map(toFireRow),
      costs: queryRows(opts, dir, QUERIES.costs).map(toCostRow),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const titles = new Map(
    issuesNeedingTitles(rows).map((n) => [n, readTitle(opts.repository, n)] as const),
  );
  const dashboard = buildDashboard(rows, titles, {
    repository: opts.repository,
    since: opts.since,
    now,
  });
  // 書く前に 5 つとも守りを通す（1 つでも断られたら、どれも書かない）
  for (const value of Object.values(dashboard))
    assertSafe(value, opts.denyLogins, [opts.repository]);
  mkdirSync(opts.out, { recursive: true });
  for (const [name, value] of Object.entries(dashboard)) {
    writeFileSync(join(opts.out, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
  }
  console.log(`${Object.keys(dashboard).length} つの JSON を ${opts.out} に書いた`);
};

try {
  main();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
