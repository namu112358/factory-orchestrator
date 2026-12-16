import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isPermanentD1Error } from "../../src/core/retry.ts";

describe("isPermanentD1Error（Issue #249）", () => {
  it("何度書いても落ちる誤り（制約・表や列が無い・文の誤り・値の型や数）", () => {
    for (const message of [
      "D1_ERROR: no such table: no_such_table: SQLITE_ERROR",
      "D1_ERROR: no such column: nope: SQLITE_ERROR",
      "D1_ERROR: table session_signals has no column named nope: SQLITE_ERROR",
      "D1_ERROR: CHECK constraint failed: kind IN ('alive'): SQLITE_CONSTRAINT",
      "D1_ERROR: UNIQUE constraint failed: runs.id: SQLITE_CONSTRAINT_PRIMARYKEY",
      'D1_ERROR: near "INSERTT": syntax error at offset 0: SQLITE_ERROR',
      "D1_ERROR: datatype mismatch: SQLITE_MISMATCH",
      "D1_ERROR: too many SQL variables at offset 12: SQLITE_ERROR",
    ]) {
      assert.equal(isPermanentD1Error(message), true, message);
    }
  });

  it("待てば通る誤り・知らない言い回しは、落ち続けるとみなさない", () => {
    for (const message of [
      "D1_ERROR: Your account has exceeded D1's free tier daily row write limit",
      "D1_ERROR: Network connection lost.",
      "D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
      "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
      "D1_ERROR: internal error",
      "RPC connection to the D1 service was interrupted",
      "D1_ERROR: something nobody has seen before",
    ]) {
      assert.equal(isPermanentD1Error(message), false, message);
    }
  });
});
