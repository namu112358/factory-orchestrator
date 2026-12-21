/**
 * 配る前に src に計数を付ける道具。作り物の木と、今の src の写しで確かめる（本物の src は書き換えない）。
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { INSTRUMENT_OPTIONS, instrumentTree } from "../../scripts/instrument-coverage.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";

const repository = new URL("../../", import.meta.url).pathname;

const inlineMap = (code: string): { sources: string[]; sourcesContent: string[] } => {
  const encoded = /\/\/# sourceMappingURL=data:application\/json;base64,(\S+)\n$/u.exec(code)?.[1];
  assert.ok(encoded !== undefined, "map が埋まっていない");
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as {
    sources: string[];
    sourcesContent: string[];
  };
};

describe("instrumentTree", () => {
  it("計数の道具の引数は、beacon の plugin と同じものに、100 回に 1 回の時間の計数を足したもの", () => {
    assert.deepEqual(INSTRUMENT_OPTIONS, {
      sourceMap: true,
      nameCallbackArguments: true,
      trackOptionalChainBranches: false,
      wallTime: { sampleRate: 0.01 },
    });
  });

  it("src の .ts に、根からの道で計数を付け、元の文を指す map を埋める。型の宣言・JSON は変えない", () => {
    const root = mkdtempSync(join(tmpdir(), "instrument-"));
    mkdirSync(join(root, "src", "sub"), { recursive: true });
    const source = "export function twice(n: number): number {\n  return n * 2;\n}\n";
    writeFileSync(join(root, "src", "sub", "twice.ts"), source);
    writeFileSync(join(root, "src", "index.ts"), 'export { twice } from "./sub/twice.ts";\n');
    writeFileSync(join(root, "src", "globals.d.ts"), "declare const x: number;\n");
    writeFileSync(join(root, "src", "flow.json"), "{}\n");

    assert.deepEqual(instrumentTree(root), ["src/index.ts", "src/sub/twice.ts"]);

    const code = readFileSync(join(root, "src", "sub", "twice.ts"), "utf8");
    assert.match(code, /__coverage__/u);
    assert.match(code, /__fallow_wall_time__/u, "関数ごとの時間の計数も付ける");
    assert.match(code, /var path = "src\/sub\/twice\.ts"/u);
    assert.match(
      code,
      /function twice\(n: number\): number/u,
      "TypeScript のまま（束ねは wrangler）",
    );
    const map = inlineMap(code);
    assert.deepEqual(map.sources, ["twice.ts"], "埋めた map の元の道は、同じ場所のファイルの名前");
    assert.deepEqual(map.sourcesContent, [source]);
    assert.equal(
      readFileSync(join(root, "src", "globals.d.ts"), "utf8"),
      "declare const x: number;\n",
    );
    assert.equal(readFileSync(join(root, "src", "flow.json"), "utf8"), "{}\n");
  });

  it("今の src は、型の宣言を除く .ts がすべて計数を付けられる（付けられないファイルがあると配りが止まる）", () => {
    const root = mkdtempSync(join(tmpdir(), "instrument-src-"));
    cpSync(join(repository, "src"), join(root, "src"), { recursive: true });
    const sources = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts") && !path.endsWith(".d.ts"))
      .map((path) => `src/${path}`)
      .sort(byCodeUnit);
    assert.deepEqual(instrumentTree(root), sources);
  });
});
