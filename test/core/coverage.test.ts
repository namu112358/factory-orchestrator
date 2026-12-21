/**
 * Fallow Cloud に実行時カバレッジを送るかの決め方。鍵と SHA はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  COVERAGE_PROJECT_ID,
  coverageConfigOf,
  routeFlushDue,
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

describe("routeFlushDue", () => {
  it("isolate の最初はすぐ送り、後は前に送ってから 15 秒より空ける", () => {
    assert.equal(routeFlushDue(1_000, null), true);
    assert.equal(routeFlushDue(15_999, 1_000), false);
    assert.equal(routeFlushDue(16_000, 1_000), true);
  });
});
