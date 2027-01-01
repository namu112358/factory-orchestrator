import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { parseLimitChange } from "../../src/console/core/limits.ts";
import { DEFAULT_ACCOUNT_REST_MINUTES } from "../../src/dispatch/core/account-rest.ts";
import { keyTrouble } from "../../src/dispatch/core/claude-keys.ts";
import { GITHUB_SYNC_MAX_ATTEMPTS, MAX_FIRE_FAILURES } from "../../src/dispatch/core/dispatch.ts";
import { DEFAULT_FIRE_BUDGET } from "../../src/dispatch/core/fire-budget.ts";
import { ISSUE_LABEL_MAX_ATTEMPTS } from "../../src/dispatch/core/issue-label.ts";
import { MAX_SETUP_ATTEMPTS } from "../../src/dispatch/core/label-setup.ts";
import { DEFAULT_REFINE_LIMITS } from "../../src/dispatch/core/ports.ts";
import { ASK_DEADLINE_MS, MAX_ASK_FIRES } from "../../src/dispatch/core/routine-ask.ts";
import { parseDoneInput } from "../../src/dispatch/core/run.ts";
import LIMITS from "../../src/flow/core/limits.json" with { type: "json" };
import { limitErrors, limitOf } from "../../src/flow/core/limits.ts";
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

// 休みまでの回数は account-rest、口の数は ports、担当者の付け替えの待ちは assign の各 test/core、
// 呼び直しの数と口の記録を残す長さは test/worker の routine・account-rest が、境目の動きで確かめる
describe("起動・受け付け・やり直しの上限が、移す前と同じ", () => {
  it("定数の値", () => {
    assert.deepEqual(
      {
        MAX_FIRE_FAILURES,
        GITHUB_SYNC_MAX_ATTEMPTS,
        ISSUE_LABEL_MAX_ATTEMPTS,
        MAX_SETUP_ATTEMPTS,
        DEFAULT_ACCOUNT_REST_MINUTES,
        DEFAULT_REFINE_LIMITS,
        ASK_DEADLINE_MS,
        MAX_ASK_FIRES,
      },
      {
        MAX_FIRE_FAILURES: 5,
        GITHUB_SYNC_MAX_ATTEMPTS: 10,
        ISSUE_LABEL_MAX_ATTEMPTS: 10,
        MAX_SETUP_ATTEMPTS: 5,
        DEFAULT_ACCOUNT_REST_MINUTES: 60,
        DEFAULT_REFINE_LIMITS: { priority: 1, scope: 2 },
        ASK_DEADLINE_MS: 20 * MIN,
        MAX_ASK_FIRES: 3,
      },
    );
  });

  it("起動のキューの max_retries は 100 で、定義と同じ", () => {
    const wrangler = readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8");
    const match = /"queue": "routines-metrics-fire", "max_retries": (\d+)/u.exec(wrangler);
    assert.equal(match?.[1], "100");
    assert.equal(limitOf("fire-queue-retries"), 100);
  });

  it("断られた Claude API のキーは 60 分、Retry-After の無い 429 は 1 分、後ろに回す", () => {
    const rest = (status: number) => keyTrouble({ status, code: null, retryAfter: null })?.restMs;
    assert.equal(rest(401), 60 * MIN);
    assert.equal(rest(429), MIN);
  });

  it("分けた PR の残りは、JSON で 65,536 文字まで持ち、超えたら捨てる", () => {
    const sent = (length: number) => {
      const remaining = { criteria: ["A"], next: "", files: [], human: false };
      remaining.next = "x".repeat(length - JSON.stringify(remaining).length);
      return parseDoneInput({ issue: 1, run: 1, outcome: "pr-created", remaining })?.remaining;
    };
    assert.equal(JSON.stringify(sent(65_536)).length, 65_536);
    assert.equal(sent(65_537), null);
  });
});
