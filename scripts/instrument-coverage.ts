/**
 * 配る前に、src の .ts を Istanbul の計数付きに書き換える（Fallow Cloud の実行時カバレッジ。docs/runbooks/fallow.md）。
 *
 *   node --experimental-strip-types scripts/instrument-coverage.ts
 *
 * 配りのジョブ（.github/workflows/deploy-worker.yml）の作業の木でだけ流す。書き換えた src は commit せず、配った後に戻す。
 * GitHub Actions の外では、手元の src を書き換えないよう止まる。
 * wrangler の束ね（esbuild）は Vite・Rollup の plugin を取れないので、beacon の plugin の変換を束ねる前の src に当てる。
 * 計数に入る道はリポジトリの根からの道（src/...）で、`fallow coverage upload-inventory` の一覧の道と同じになる。
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

import { fallowCoveragePlugin } from "@fallow-cli/beacon/coverage-plugin";

import { byCodeUnit } from "../src/flow/core/order.ts";

/**
 * 変換の source map はファイルの終わりに埋める。wrangler の source map が、計数を足す前の行を指すようにするため。
 * 埋めた map はファイルと同じ場所にあるので、元の道は名前だけにする（根からの道のままだと、esbuild が二重に重ねる）
 */
const withInlineMap = (code: string, map: string | null, path: string, source: string): string => {
  if (map === null) return code;
  const parsed = JSON.parse(map) as { sources?: string[]; sourcesContent?: string[] };
  parsed.sources = [basename(path)];
  parsed.sourcesContent = [source];
  const encoded = Buffer.from(JSON.stringify(parsed)).toString("base64");
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${encoded}\n`;
};

/** root の下の src を書き換え、書き換えたファイルの根からの道を名前の順で返す */
export async function instrumentTree(root: string): Promise<string[]> {
  const plugin = fallowCoveragePlugin({ root });
  const paths = readdirSync(join(root, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort(byCodeUnit);
  const done: string[] = [];
  for (const path of paths) {
    const source = readFileSync(path, "utf8");
    const out = await plugin.transform.handler(source, path);
    if (out === null) continue;
    writeFileSync(path, withInlineMap(out.code, out.map, path, source));
    done.push(relative(root, path));
  }
  return done;
}

const main = async (): Promise<void> => {
  if (process.env["GITHUB_ACTIONS"] !== "true") {
    console.error("src を書き換えるので、配りのジョブ（GitHub Actions）の中でだけ流す");
    process.exitCode = 1;
    return;
  }
  const done = await instrumentTree(process.cwd());
  console.log(`計数を付けたファイル: ${done.length}`);
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename)
  await main();
