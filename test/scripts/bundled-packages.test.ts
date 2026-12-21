/**
 * 束ねの source map から、入った npm パッケージの名前を拾う道具。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { packagesOfMap, packagesOfSources } from "../../scripts/bundled-packages.ts";

describe("packagesOfSources", () => {
  it("node_modules の下の道からパッケージの名前を拾い、重ねずに並べる。src の道は数えない", () => {
    assert.deepEqual(
      packagesOfSources([
        "../../src/index.ts",
        "../../node_modules/.pnpm/valibot@1.0.0/node_modules/valibot/dist/index.js",
        "../../node_modules/.pnpm/valibot@1.0.0/node_modules/valibot/dist/other.js",
        "../../node_modules/.pnpm/@octokit+core@7.0.0/node_modules/@octokit/core/dist-src/index.js",
      ]),
      ["@octokit/core", "valibot"],
    );
  });

  it("入れ子の node_modules は、いちばん内側のパッケージにする", () => {
    assert.deepEqual(packagesOfSources(["../node_modules/outer/node_modules/inner/index.js"]), [
      "inner",
    ]);
  });

  it("npm パッケージが無ければ空", () => {
    assert.deepEqual(packagesOfSources(["../../src/index.ts"]), []);
  });
});

describe("packagesOfMap", () => {
  it("map の sources の字だけを読む。sources が無ければ空", () => {
    assert.deepEqual(
      packagesOfMap(JSON.stringify({ sources: ["../node_modules/valibot/dist/index.js", 1] })),
      ["valibot"],
    );
    assert.deepEqual(packagesOfMap("{}"), []);
  });
});
