import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { initialState, selectToStart } from "../../src/director/core/gate.ts";
import {
  limitFor,
  type OwnerLimit,
  ownerLimitOf,
  withPeople,
} from "../../src/dispatch/core/owner-limits.ts";
import type { Limits } from "../../src/dispatch/core/ports.ts";
import { queueStats } from "../../src/slack/core/slack.ts";

const base: Limits = { perOwner: 2, total: null, refinePerOwner: { priority: 1, scope: 2 } };
const own = (login: string, max: number, over: Partial<OwnerLimit> = {}): OwnerLimit => ({
  login,
  kind: "implement",
  max,
  registered: true,
  ...over,
});

const waiting = (issue: number) => ({
  ...initialState(issue),
  turn: "waiting" as const,
  waitingSince: issue,
});
const owners = new Map([
  ...[1, 2, 3, 4].map((n) => [n, "Dev-A"] as const),
  ...[11, 12, 13].map((n) => [n, "dev-b"] as const),
]);
const states = [...owners.keys()].map(waiting);

describe("人が自分で選んだ、同時に進める数", () => {
  it("選んだ人の、選んだ仕事だけに効く。ログイン名の大文字と小文字は区別しない", () => {
    const limits = withPeople(base, [own("dev-a", 3)]);
    assert.deepEqual(selectToStart(states, owners, limits), [1, 2, 3, 11, 12]);
    assert.equal(limitFor(limits, "dev-a", "refine-scope"), 2);
    const fewer = withPeople(base, [own("dev-b", 1)]);
    assert.deepEqual(selectToStart(states, owners, fewer), [1, 2, 11]);
  });

  it("全体の上限は、選んだ数より先に効く", () => {
    const limits = withPeople({ ...base, total: 3 }, [own("dev-a", 4)]);
    assert.equal(selectToStart(states, owners, limits).length, 3);
  });

  it("自分の口の無い人の数は、リポジトリの数を超えない", () => {
    const limits = withPeople(base, [
      own("dev-a", 9, { registered: false }),
      own("dev-b", 1, { registered: false }),
    ]);
    assert.equal(limitFor(limits, "dev-a", "implement"), 2);
    assert.equal(limitFor(limits, "dev-b", "implement"), 1);
  });

  it("状況の投稿も、選んだ数を上限に出す", () => {
    const running = [{ ...initialState(1), turn: "ai" as const }];
    const stats = queueStats(running, owners, withPeople(base, [own("dev-a", 5)]));
    assert.equal(stats.owners[0]?.limit, 5);
  });

  it("形の合わない行は使わない", () => {
    const row = { login: "dev-a", kind: "implement", max_issues: 4, registered: 1 };
    assert.deepEqual(ownerLimitOf(row), [own("dev-a", 4)]);
    assert.deepEqual(ownerLimitOf({ ...row, max_issues: 0 }), []);
    assert.deepEqual(ownerLimitOf({ ...row, kind: "other" }), []);
  });
});
