/**
 * Fallow Cloud に実行時カバレッジを送るかの決め方。鍵と SHA はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  COVERAGE_PROJECT_ID,
  coverageConfigOf,
  loadedPackagesOf,
  shouldFlushRoutes,
} from "../../src/telemetry/core/coverage.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const KEY = "test-beacon-key";

describe("coverageConfigOf", () => {
  it("鍵・40 桁の SHA・計数がそろえば、このリポジトリのプロジェクトとして本番の計数を送る", () => {
    assert.deepEqual(coverageConfigOf({ BEACON_API_KEY: ` ${KEY} `, GIT_SHA: SHA }, true), {
      apiKey: KEY,
      endpoint: "https://api.fallow.cloud",
      projectId: COVERAGE_PROJECT_ID,
      commitSha: SHA,
      coverageOrigin: "production",
      runtimeSurface: "worker",
    });
  });

  it("計数を付けずに配った Worker では、鍵があっても送らない", () => {
    assert.equal(coverageConfigOf({ BEACON_API_KEY: KEY, GIT_SHA: SHA }, false), null);
  });

  it("鍵が無い・空白だけ・文字列でないときは送らない", () => {
    for (const key of [undefined, "", "  ", 1])
      assert.equal(
        coverageConfigOf({ BEACON_API_KEY: key, GIT_SHA: SHA }, true),
        null,
        String(key),
      );
  });

  it("SHA が 40 桁の小文字の 16 進でなければ送らない（一覧などと commit を揃えられない）", () => {
    for (const sha of [undefined, "", "0123456", SHA.toUpperCase(), `${SHA}0`])
      assert.equal(
        coverageConfigOf({ BEACON_API_KEY: KEY, GIT_SHA: sha }, true),
        null,
        String(sha),
      );
  });
});

describe("shouldFlushRoutes", () => {
  const at = 1_000_000;

  it("この isolate でまだ送っていなければ、すぐ送る", () => {
    assert.equal(shouldFlushRoutes(null, at), true);
  });

  it("前に送ってから 15 秒以内は送らない", () => {
    for (const elapsed of [0, 1, 14_999, 15_000])
      assert.equal(shouldFlushRoutes(at, at + elapsed), false, String(elapsed));
  });

  it("前に送ってから 15 秒より後は送る", () => {
    assert.equal(shouldFlushRoutes(at, at + 15_001), true);
  });
});

describe("loadedPackagesOf", () => {
  it("カンマで区切った名前を重ねずに、Fallow Cloud の依存の形（呼び出しの数は取れないので 0）にする", () => {
    assert.deepEqual(loadedPackagesOf("valibot,@octokit/core,valibot,"), [
      { name: "valibot", calls: 0, functionsCalled: 0 },
      { name: "@octokit/core", calls: 0, functionsCalled: 0 },
    ]);
  });

  it("パッケージの名前の形でないものは落とす", () => {
    assert.deepEqual(loadedPackagesOf("valibot,../etc,Has Space,@scope/"), [
      { name: "valibot", calls: 0, functionsCalled: 0 },
    ]);
  });

  it("名前が 1 つも無ければ null（空の一覧を送らない）", () => {
    for (const value of [undefined, "", " , ", "../x", 1, ["valibot"]])
      assert.equal(loadedPackagesOf(value), null, JSON.stringify(value));
  });
});
