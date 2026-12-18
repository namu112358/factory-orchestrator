/**
 * マイグレーションを当てる前に、D1 に書く行数（索引の行を含む）を見積もる道具。
 *
 *   node --experimental-strip-types scripts/estimate-d1-writes.ts migrations/00NN_xxx.sql \
 *     --rows runs=1234 --rows director_inbox=56 [--rows-file counts.json] [--remaining 80000] [--schema-dir migrations] [--empty]
 *
 * 表の行数は人が問い合わせて渡す（queries/table-row-counts.sql の見本を `npx wrangler d1 execute … --remote --json --command` で流し、
 * 出力を --rows-file に渡す。`--remote --file` は取り込みの API を使い、SELECT の行を返さない）。この道具は D1 にも外のサービスにもつながず、ファイルを読むだけ。
 * 数え方は scripts/d1-writes.ts（純な関数）。
 * `--empty` は、まだ 1 つも当てていない空の D1 のとき（表が無く、行数を問い合わせられない）。渡されていない表を 0 行と数える。
 *
 * 終わりの値: 0 は見積もりを出した（--remaining に収まる）。1 は誤り（行数が渡されていない表がある・引数が違う）。
 * 2 は合計が --remaining を超えた（ファイルを分けて、日をまたいで当てる）。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  estimate,
  estimateEmpty,
  parseArgs,
  priorMigrations,
  renderReport,
  rowsOfWranglerCounts,
} from "./d1-writes.ts";

const main = (): number => {
  const opts = parseArgs(process.argv.slice(2));
  const schemaDir = opts.schemaDir ?? dirname(opts.file);
  const prior = priorMigrations(readdirSync(schemaDir), opts.file).map((f) =>
    readFileSync(join(schemaDir, f), "utf8"),
  );
  // --rows-file を先に読み、--rows で上書きする
  const given = new Map<string, number>();
  for (const f of opts.rowsFiles)
    for (const [k, v] of rowsOfWranglerCounts(readFileSync(f, "utf8"))) given.set(k, v);
  for (const [k, v] of opts.rows) given.set(k, v);
  const report = renderReport(
    opts.file,
    (opts.empty ? estimateEmpty : estimate)(readFileSync(opts.file, "utf8"), prior, given),
    opts.remaining,
  );
  (report.exitCode === 1 ? console.error : console.log)(report.text);
  return report.exitCode;
};

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
