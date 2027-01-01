/** AFK の間は、衝突のほかは合格で Approve を待つ PR に、直しを頼まず Approve 待ちに置く。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type Ledger, plan, type PlanOptions, type RunRow } from "../../src/director/core/plan.ts";
import { afkByLogin, afkEndsAt } from "../../src/flow/core/afk.ts";
import { MAX_EXPIRED } from "../../src/flow/core/rules.ts";
import { awaitsApprovalIn } from "../../src/github/core/draft-check.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";
import * as fix from "./support/plan-fixtures.ts";

const { check, FAIL, HOUR, PASS, T0 } = fix;
/** レビュー待ちの期限は、とうに過ぎている */
const NOW = T0 + 24 * HOUR;
const UNTIL = NOW + 8 * HOUR;

const ledger = (...more: RunRow[]): Ledger => fix.ledger([fix.implemented(), ...more]);

/** 衝突し、Approve を待つ PR のある Issue */
const conflicted = (more: Partial<ObservedPull> = {}): Observed => {
  const green = { ci: PASS(T0), review: PASS(T0), draft: false };
  const pull = fix.pull({ ...green, conflict: true, awaitsApproval: true, ...more });
  return fix.observed({ labels: fix.WORKING, pull });
};

const AFK: PlanOptions = { afk: { until: UNTIL } };
const decide = (l: Ledger, o: Observed, options: PlanOptions = AFK) => {
  const p = plan(l, o, NOW, options);
  const fired = p.actions.flatMap((a) => (a.type === "fire" ? [a.job] : []));
  return { phase: p.phase, wait: p.wait, nextAt: p.nextAt, fired };
};
const HELD = { phase: "approve-wait", wait: null, nextAt: UNTIL, fired: [] };

describe("AFK の間に衝突した PR", () => {
  it("衝突だけなら、直しも期限切れの見直しも起動せず、Approve 待ちに置き、AFK が切れる時刻に見直す", () => {
    assert.deepEqual(decide(ledger(), conflicted()), HELD);
    const open = decide(ledger(), conflicted(), { afk: { until: null } });
    assert.deepEqual(open, { ...HELD, nextAt: null }, "終わりの予定が無い");
  });

  it("衝突の直しが期限切れで終わっていても、出し直さず、人待ちにもしない", () => {
    for (let n = 1; n <= MAX_EXPIRED; n++) {
      const expired = Array.from({ length: n }, (_, i) =>
        fix.run({ run: i + 2, job: "fix", pr: 20, sha: "a1", end: "expired", conflictOnly: true }),
      );
      assert.deepEqual(decide(ledger(...expired), conflicted()), HELD, `${n} 回`);
    }
  });

  it("AFK でなければ、今までどおり直す", () => {
    for (const afk of [undefined, null]) {
      const { phase, fired } = decide(ledger(), conflicted(), afk === null ? { afk } : {});
      assert.deepEqual([phase, fired], ["fix-wait", ["fix"]]);
    }
  });

  const fixed: Record<string, Partial<ObservedPull>> = {
    "Approve が要らない": { awaitsApproval: false },
    検査も落ちている: { ci: FAIL(T0) },
    検査が流れていない: { ci: check("none") },
    レビューも落ちている: { review: FAIL(T0) },
    変更を求められている: { changesRequestedAt: T0 },
    列のテストでも落ちている: { queueFailed: true },
  };
  for (const [name, more] of Object.entries(fixed)) {
    it(`${name}なら、AFK の間も直す`, () => {
      assert.deepEqual(decide(ledger(), conflicted(more)).fired, ["fix"]);
    });
  }

  it("止めている間の draft の PR は Ready にせず、衝突が解けたらする", () => {
    const ready = (conflict: boolean) =>
      plan(ledger(), conflicted({ draft: true, conflict }), NOW, AFK).actions.some(
        (a) => a.type === "ready",
      );
    assert.deepEqual([ready(true), ready(false)], [false, true]);
  });
});

describe("Approve を待つかを、この App の merge-approval から読む", () => {
  const answer = (conclusion: string, over: Record<string, unknown> = {}) => ({
    name: "merge-approval",
    status: "completed",
    conclusion,
    app: { id: 12 },
    ...over,
  });

  it("この App が書いた neutral だけを、待っていると読む", () => {
    assert.equal(awaitsApprovalIn([answer("neutral")], "12"), true);
    assert.equal(awaitsApprovalIn([answer("success")], "12"), false);
    assert.equal(awaitsApprovalIn([answer("neutral", { app: { id: 13 } })], "12"), false);
    assert.equal(awaitsApprovalIn([answer("neutral", { name: "other" })], "12"), false);
    assert.equal(awaitsApprovalIn([answer("neutral")], undefined), false);
    assert.equal(awaitsApprovalIn([], "12"), false);
  });

  it("書き直していれば、新しいほうで決める", () => {
    const at = (hour: number) => ({ started_at: new Date(T0 + hour * HOUR).toISOString() });
    const runs = [answer("success", at(2)), answer("neutral", at(1))];
    assert.equal(awaitsApprovalIn(runs, "12"), false);
  });
});

it("担当者が何人かいれば、いちばん早い終わりの予定で切れる", () => {
  const row = (login: string, until: number | null) => ({ login, since: T0, until, endedAt: null });
  const known = afkByLogin([row("a", UNTIL), row("b", NOW), row("c", null)]);
  assert.equal(afkEndsAt(["A", "b", "c"], known), NOW);
  assert.equal(afkEndsAt(["c"], known), null);
  assert.equal(afkEndsAt(null, known), null);
});
