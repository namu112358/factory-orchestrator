/**
 * 束ねた Worker の source map から、入った npm パッケージの名前を拾う（Fallow Cloud に送る依存。docs/runbooks/fallow.md）。
 *
 *   node --experimental-strip-types scripts/bundled-packages.ts < index.js.map
 *
 * 配りのジョブ（.github/workflows/deploy-worker.yml）が、配らない束ね（wrangler deploy --dry-run）の map を標準入力に渡し、
 * 出た一覧（カンマ区切り）を `--var BUNDLED_PACKAGES:...` で Worker に入れる。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { byCodeUnit } from "../src/flow/core/order.ts";

/** 最後の node_modules の直後がパッケージの名前（pnpm は `.pnpm/<名前>@<版>/node_modules/<名前>/` の形で置く） */
const PACKAGE_IN_PATH = /^.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//u;

/** source map の元の道から、npm パッケージの名前を重ねずに名前の順で返す。src などの道は拾わない */
export function packagesOfSources(sources: readonly string[]): string[] {
  const names = new Set<string>();
  for (const source of sources) {
    const name = PACKAGE_IN_PATH.exec(`/${source.replaceAll("\\", "/")}`)?.[1];
    if (name !== undefined) names.add(name);
  }
  return [...names].sort(byCodeUnit);
}

/** source map の文から拾う。map の形でなければ空 */
export function packagesOfMap(text: string): string[] {
  const map = JSON.parse(text) as { sources?: unknown };
  if (!Array.isArray(map.sources)) return [];
  return packagesOfSources(map.sources.filter((source) => typeof source === "string"));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename)
  console.log(packagesOfMap(readFileSync(process.stdin.fd, "utf8")).join(","));
