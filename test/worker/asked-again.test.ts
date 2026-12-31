/**
 * 整えの回が付けた next:human が残ったまま、人が next:refine を足したときの整え直し。人が付けた next:human では動かない
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { byCodeUnit } from "../../src/flow/core/order.ts";
import { Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SEEN = { risk: "risk:moderate", effort: "effort:medium", priority: "priority:p2" };
const OTHER = { risk: "risk:minor", effort: "effort:low", priority: "priority:p3" };
const KEPT = Object.values(SEEN);

const labelsOf = (f: Factory, issue: number) => f.github.labelsOf(issue).toSorted(byCodeUnit);
const sorted = (labels: string[]) => labels.toSorted(byCodeUnit);

async function change(f: Factory, issue: number, labels: string[]) {
  await label(f, issue, labels);
  await f.settle();
}

async function claim(f: Factory, issue: number, run: number) {
  const got = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(got).toMatchObject({ claimed: true, job: "refine" });
  await f.settle();
  return got.token as string;
}

/** 整えの回が refined-interactive で終わり、next:human が付いたところまで */
async function handedBack(issue: number) {
  const f = await Factory.create("live");
  await change(f, issue, ["next:refine"]);
  const token = await claim(f, issue, 1);
  expect(await f.done(issue, 1, "refined-interactive", token, SEEN)).toBe(200);
  await f.settle();
  expect(labelsOf(f, issue)).toEqual(sorted(["next:human", ...KEPT]));
  return f;
}

describe("整えの回の後の整え直し", () => {
  it("next:refine を足すだけで 1 回だけ整え直し、見立てを決め直す。次の頼みも受ける", async () => {
    const f = await handedBack(97701);
    await change(f, 97701, ["next:human", "next:refine", ...KEPT]);
    expect(f.fire.fired).toBe(2);
    const token = await claim(f, 97701, 2);
    expect(labelsOf(f, 97701)).toEqual(sorted(["state:working", ...KEPT]));
    expect(await f.done(97701, 2, "refined-interactive", token, OTHER)).toBe(200);
    await f.settle();
    await f.settle();
    const after = ["next:human", ...Object.values(OTHER)];
    expect(labelsOf(f, 97701)).toEqual(sorted(after));
    expect(f.fire.fired, "整えをくり返さない").toBe(2);

    await change(f, 97701, [...after, "next:refine"]);
    expect(f.fire.fired).toBe(3);
  });

  it("人が next:human で止めた Issue は、next:refine が並んでいても動かさない", async () => {
    const f = await Factory.create("live");
    await change(f, 97702, ["next:human", "next:refine"]);
    expect(f.fire.fired).toBe(0);
    expect(labelsOf(f, 97702)).toEqual(["next:human", "next:refine"]);
  });

  it("整えの回の後でも、外れた後に人が付けた next:human では動かさない", async () => {
    const f = await handedBack(97703);
    await change(f, 97703, KEPT);
    await change(f, 97703, ["next:human", ...KEPT]);
    const stopped = ["next:human", "next:refine", ...KEPT];
    await change(f, 97703, stopped);
    expect(f.fire.fired).toBe(1);
    expect(labelsOf(f, 97703)).toEqual(sorted(stopped));
  });

  it("整え直しが着手を待っている間に人が next:human を付けると、待ちが解けても動かさない", async () => {
    const f = await handedBack(97705);
    f.github.blockedBy.set(97705, 1);
    await change(f, 97705, ["next:human", "next:refine", ...KEPT]);
    expect(labelsOf(f, 97705)).toEqual(sorted(["next:refine", ...KEPT]));
    expect(f.fire.fired).toBe(1);

    const stopped = ["next:human", "next:refine", ...KEPT];
    await change(f, 97705, stopped);
    f.github.blockedBy.delete(97705);
    await change(f, 97705, stopped);
    expect(f.fire.fired).toBe(1);
    expect(labelsOf(f, 97705)).toEqual(sorted(stopped));
  });

  it("next:human を外す書き込みが遅れても、その間に人が付け直した next:human は外さない", async () => {
    const f = await handedBack(97706);
    f.github.blockedBy.set(97706, 1);
    const both = ["next:human", "next:refine", ...KEPT];
    await label(f, 97706, both);
    await f.advance(PLAN_COALESCE_MS);
    f.github.failNext = { count: 1, status: 503 };
    await f.pump();
    expect(labelsOf(f, 97706), "書き込みは失敗して受け直しを待つ").toEqual(sorted(both));

    await label(f, 97706, ["next:refine", ...KEPT]);
    await f.advance(PLAN_COALESCE_MS);
    await label(f, 97706, both);
    await f.advance(PLAN_COALESCE_MS);
    await f.advance(20 * 60_000);
    await f.settle();
    expect(labelsOf(f, 97706)).toEqual(sorted(both));
    expect(f.fire.fired).toBe(1);
  });

  it("頼み直した回が動いている間に人が next:human を付けると、回を降ろして止める", async () => {
    const f = await handedBack(97704);
    await change(f, 97704, ["next:human", "next:refine", ...KEPT]);
    await claim(f, 97704, 2);
    await change(f, 97704, ["next:human", "next:refine", ...KEPT]);
    expect(await f.planOf(97704)).toMatchObject({ phase: "human-driven" });
    expect(labelsOf(f, 97704)).toContain("next:human");
    expect(f.fire.fired).toBe(2);
  });
});
