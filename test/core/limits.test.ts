import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseLimitChange } from "../../src/console/core/limits.ts";
import { DEFAULT_FIRE_BUDGET } from "../../src/dispatch/core/fire-budget.ts";
import LIMITS from "../../src/flow/core/limits.json" with { type: "json" };
import { limitErrors } from "../../src/flow/core/limits.ts";
import * as rules from "../../src/flow/core/rules.ts";
import { NET_LIMIT } from "../../src/reconcile/core/reconcile.ts";
import { ENV_NAMES } from "../../src/repository/core/env-names.ts";

const ENV = ENV_NAMES.map((e) => e.name);
const MIN = 60_000;

type Row = Record<string, unknown>;
const errorsOf = (change: (rows: Row[]) => void): string => {
  const copy = structuredClone(LIMITS) as unknown as { limits: Row[] };
  change(copy.limits);
  return limitErrors(copy, ENV).join("\n");
};
const assertErrorAt = (errors: string, path: string): void =>
  assert.ok(errors.includes(`${path} `), `${path} の誤りが無い: ${errors}`);

describe("limits.json の形", () => {
  it("形・コードの一覧・環境の値の名前に合う", () => {
    assert.deepEqual(limitErrors(LIMITS, ENV), []);
  });

  it("どの項目も、消すか空にすると誤りになる", () => {
    LIMITS.limits.forEach((limit, i) => {
      for (const key of Object.keys(limit)) {
        assertErrorAt(
          errorsOf((rows) => delete rows[i]![key]),
          `limits.${i}.${key}`,
        );
        assert.notEqual(
          errorsOf((rows) => (rows[i]![key] = " ")),
          "",
          `${limit.id} の ${key}`,
        );
      }
    });
  });

  it("1 件を消す・重ねる・知らない名前にすると誤りになる", () => {
    assert.equal(
      errorsOf((rows) => rows.splice(0, 1)),
      "start-deadline が無い",
    );
    assert.equal(
      errorsOf((rows) => rows.push({ ...rows[0] })),
      "start-deadline が重なっている",
    );
    assert.equal(
      errorsOf((rows) => rows.push({ ...rows[0], id: "new-limit" })),
      "new-limit はコードに無い",
    );
  });

  it("知らない項目・知らない種類・1 より小さい値・小数・知らない環境の値を断る", () => {
    for (const bad of [
      { extra: 1 },
      { unit: "時間" },
      { scope: "pull" },
      { decidedBy: "someone" },
      { value: 0 },
      { value: 1.5 },
    ]) {
      const key = Object.keys(bad)[0]!;
      assertErrorAt(
        errorsOf((rows) => Object.assign(rows[0]!, bad)),
        `limits.0.${key}`,
      );
    }
    assert.equal(
      errorsOf((rows) => (rows[0]!["env"] = "NO_SUCH_NAME")),
      "start-deadline の env の NO_SUCH_NAME は env-names.ts に無い",
    );
  });
});

it("移した上限の値が、移す前と同じ", () => {
  assert.deepEqual(
    {
      START_DEADLINE_MS: rules.START_DEADLINE_MS,
      AI_DEADLINE_MS: rules.AI_DEADLINE_MS,
      OUTSIDE_DEADLINE_MS: rules.OUTSIDE_DEADLINE_MS,
      MAX_FIXES: rules.MAX_FIXES,
      CONFLICT_FIX_GAP_MS: rules.CONFLICT_FIX_GAP_MS,
      MAX_REASSESS: rules.MAX_REASSESS,
      WIP_LIMIT: rules.WIP_LIMIT,
      MAX_EXPIRED: rules.MAX_EXPIRED,
      MAX_BLOCKED: rules.MAX_BLOCKED,
      MAX_FIRE_WAIT_MS: rules.MAX_FIRE_WAIT_MS,
      REQUEUE_HOLD_MS: rules.REQUEUE_HOLD_MS,
    },
    {
      START_DEADLINE_MS: 15 * MIN,
      AI_DEADLINE_MS: 20 * MIN,
      OUTSIDE_DEADLINE_MS: 240 * MIN,
      MAX_FIXES: 3,
      CONFLICT_FIX_GAP_MS: 60 * MIN,
      MAX_REASSESS: 1,
      WIP_LIMIT: 3,
      MAX_EXPIRED: 2,
      MAX_BLOCKED: 3,
      MAX_FIRE_WAIT_MS: 60 * MIN,
      REQUEUE_HOLD_MS: 10 * MIN,
    },
  );
});

// 読みの残りの 40%・10% は、test/core/read-hold.test.ts が境目の残りの数で確かめる
it("起動の回数・突き合わせの網・管理画面で選べる数が、移す前と同じ", () => {
  assert.deepEqual(DEFAULT_FIRE_BUDGET, {
    limit: 30,
    windowMs: 60 * MIN,
    holdRefineAt: 10,
    holdImplementAt: 4,
    accountLimit: 100,
  });
  assert.equal(NET_LIMIT, 50);
  const asked = (limit: number) =>
    parseLimitChange({ repository: "acme/app", kind: "implement", limit, shown: 3 });
  assert.equal(asked(10)?.limit, 10);
  assert.equal(asked(11), null);
});
