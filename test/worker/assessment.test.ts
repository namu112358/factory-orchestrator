/**
 * リファインメントの見立ての確定。`/claim`・`/done` から指揮・キュー・偽の GitHub まで通す。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { byCodeUnit } from "../../src/flow/core/order.ts";
import { queueRank } from "../../src/flow/core/triage.ts";
import { clearRecords, Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { label, poke } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SEEN = { risk: "risk:moderate", effort: "effort:medium", priority: "priority:p2" };

async function claimRefine(f: Factory, issue: number, run: number, labels: string[]) {
  await label(f, issue, [...labels, "next:refine"]);
  await f.settle();
  const claim = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(claim).toMatchObject({ claimed: true, job: "refine" });
  await f.settle();
  return claim.token as string;
}

const labelsOf = (f: Factory, issue: number) => f.github.labelsOf(issue).toSorted(byCodeUnit);

const ledgerOf = (f: Factory, issue: number) =>
  runInDurableObject(f.stub, (_instance, state) =>
    state.storage.sql
      .exec("SELECT assessed_at, assess_labels FROM plan_issues WHERE issue = ?", issue)
      .one(),
  );

describe("リファインメントの見立ての確定（Issue #611）", () => {
  it("見立ての無い refined は 400 で、回は終わらない。足して呼び直せば受ける", async () => {
    const f = await Factory.create("live");
    const token = await claimRefine(f, 61101, 1, []);
    for (const extra of [
      { risk: undefined },
      { effort: "effort:unknown" },
      { priority: "priority:p0" },
    ]) {
      expect(await f.done(61101, 1, "refined-interactive", token, { ...SEEN, ...extra })).toBe(400);
    }
    expect(await f.planOf(61101)).toMatchObject({ phase: "refining" });
    expect(await f.done(61101, 1, "refined-interactive", token, SEEN)).toBe(200);
  });

  it("3 つのラベルを書き、同じ種類の別のラベルを外す（2 つ付いていても 1 つにそろう）", async () => {
    const f = await Factory.create("live");
    const before = ["bug", "risk:minor", "risk:severe", "effort:medium", "priority:p1"];
    const token = await claimRefine(f, 61102, 1, before);
    expect(await f.done(61102, 1, "refined-interactive", token, SEEN)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61102)).toEqual(
      ["bug", "next:human", ...Object.values(SEEN)].toSorted(byCodeUnit),
    );
    expect(await ledgerOf(f, 61102)).toEqual({
      assessed_at: expect.any(Number),
      assess_labels: null,
    });
  });

  it("priority:p0 が付いていれば優先度に触らず、危険度と手間は書く", async () => {
    const f = await Factory.create("live");
    const token = await claimRefine(f, 61103, 1, ["priority:p0"]);
    expect(await f.done(61103, 1, "refined-interactive", token, SEEN)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61103)).toEqual(
      ["next:human", "priority:p0", SEEN.effort, SEEN.risk].toSorted(byCodeUnit),
    );
  });

  it("確定の後に人が替えたラベルは戻さず、新しい回の別の見立ても 200 で受けて捨てる", async () => {
    const f = await Factory.create("live");
    const token = await claimRefine(f, 61104, 1, []);
    expect(await f.done(61104, 1, "refined-interactive", token, SEEN)).toBe(200);
    await f.settle();
    const { assessed_at: assessedAt } = await ledgerOf(f, 61104);
    f.github.removeLabel(61104, SEEN.risk);
    f.github.addLabel(61104, "risk:severe");
    await poke(f, 61104);
    await f.settle();
    const kept = ["effort:medium", "priority:p2", "risk:severe"];
    expect(labelsOf(f, 61104)).toEqual([
      "effort:medium",
      "next:human",
      "priority:p2",
      "risk:severe",
    ]);

    const again = await claimRefine(f, 61104, 2, kept);
    const other = { risk: "risk:minor", effort: "effort:low", priority: "priority:p3" };
    expect(await f.done(61104, 2, "refined-interactive", again, other)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61104)).toEqual([
      "effort:medium",
      "next:human",
      "priority:p2",
      "risk:severe",
    ]);
    expect(await ledgerOf(f, 61104)).toEqual({ assessed_at: assessedAt, assess_labels: null });
  });

  it("書き終える前に Issue が閉じたら確定を取り消し、開き直して整え直した見立てを書く", async () => {
    const f = await Factory.create("live");
    const token = await claimRefine(f, 61106, 1, []);
    f.github.closed.add(61106);
    expect(await f.done(61106, 1, "refined-interactive", token, SEEN)).toBe(200);
    await f.settle();
    expect(await ledgerOf(f, 61106)).toEqual({ assessed_at: null, assess_labels: null });
    expect(labelsOf(f, 61106)).toEqual([]);

    f.github.closed.delete(61106);
    const again = await claimRefine(f, 61106, 2, []);
    expect(await f.done(61106, 2, "refined-interactive", again, SEEN)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61106)).toEqual(["next:human", ...Object.values(SEEN)].toSorted(byCodeUnit));
  });

  it("ラベルを書き終える前の見直しも、確定した見立てで待ちの並びを決める", async () => {
    const f = await Factory.create("live");
    const guess = ["risk:minor", "effort:high", "priority:p3"];
    const token = await claimRefine(f, 61107, 1, guess);
    expect(await f.done(61107, 1, "refined", token, SEEN)).toBe(200);
    // 見直しだけを動かし、キューの写しは流さない
    await f.advance(PLAN_COALESCE_MS);
    expect(f.github.labelsOf(61107)).toEqual(expect.arrayContaining(guess));
    const rank = await runInDurableObject(
      f.stub,
      (_instance, state) =>
        state.storage.sql.exec("SELECT queue_rank FROM plan_issues WHERE issue = 61107").one()
          .queue_rank,
    );
    expect(rank).toBe(queueRank(Object.values(SEEN), false));
    expect(rank).not.toBe(queueRank(guess, false));
  });

  it("blocked は見立てが無くても受け、確定しない", async () => {
    const f = await Factory.create("live");
    const token = await claimRefine(f, 61105, 1, ["risk:minor"]);
    expect(await f.done(61105, 1, "blocked", token)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61105)).toEqual(["risk:minor", "state:needs-answer"]);
    expect(await ledgerOf(f, 61105)).toEqual({ assessed_at: null, assess_labels: null });
  });
});
