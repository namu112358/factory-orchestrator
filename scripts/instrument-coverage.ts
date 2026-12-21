/**
 * 配る前に、src の .ts を Istanbul の計数付きに書き換える（Fallow Cloud の実行時カバレッジ。docs/runbooks/fallow.md）。
 *
 *   node --experimental-strip-types scripts/instrument-coverage.ts
 *
 * 配りのジョブ（.github/workflows/deploy-worker.yml）の作業の木でだけ流す。書き換えた src は commit せず、配った後に戻す。
 * GitHub Actions の外では、手元の src を書き換えないよう止まる。
 * wrangler の束ね（esbuild）は Vite・Rollup の plugin を取れないので、束ねる前の src を書き換える。
 * beacon の plugin（`fallowCoveragePlugin`）は関数ごとの時間（wallTime）を付けられないので、plugin と同じ引数に
 * wallTime を足して計数の道具を直に呼ぶ。付けるファイルの選び方は plugin の `instrumentsPath` を使う。
 * 計数に入る道はリポジトリの根からの道（src/...）で、`fallow coverage upload-inventory` の一覧の道と同じになる。
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

import { instrumentsPath } from "@fallow-cli/beacon/coverage-plugin";
import { instrument, type InstrumentOptions } from "oxc-coverage-instrument";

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

/**
 * plugin の引数に wallTime を足したもの。関数の名前の付け方と枝の数え方を plugin と変えると、
 * Fallow Cloud で関数の一覧と突き合わなくなる。割合は道具の既定（100 回に 1 回）だが、既定が変わっても動かないよう書いておく
 */
export const INSTRUMENT_OPTIONS = {
  sourceMap: true,
  nameCallbackArguments: true,
  trackOptionalChainBranches: false,
  wallTime: { sampleRate: 0.01 },
} as const satisfies InstrumentOptions;

/** root の下の src を書き換え、書き換えたファイルの根からの道を名前の順で返す。計数を付けられないファイルがあれば投げる */
export function instrumentTree(root: string): string[] {
  const paths = readdirSync(join(root, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort(byCodeUnit);
  const done: string[] = [];
  for (const path of paths) {
    const inRoot = relative(root, path).replaceAll("\\", "/");
    if (!instrumentsPath(inRoot, {})) continue;
    const source = readFileSync(path, "utf8");
    const out = instrument(source, inRoot, INSTRUMENT_OPTIONS);
    writeFileSync(path, withInlineMap(out.code, out.sourceMap ?? null, path, source));
    done.push(inRoot);
  }
  return done;
}

const main = (): void => {
  if (process.env["GITHUB_ACTIONS"] !== "true") {
    console.error("src を書き換えるので、配りのジョブ（GitHub Actions）の中でだけ流す");
    process.exitCode = 1;
    return;
  }
  const done = instrumentTree(process.cwd());
  console.log(`計数を付けたファイル: ${done.length}`);
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) main();
