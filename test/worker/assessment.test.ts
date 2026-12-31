/**
 * リファインメントの見立ての確定。`/claim`・`/done` からオーケストレーター・キュー・偽の GitHub まで通す。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { interactiveNote } from "../../src/flow/core/interactive-note.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { queueRank } from "../../src/flow/core/triage.ts";
import { Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { label, poke } from "./support/plan-flow.ts";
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

  it("確定の後に人が替えたラベルは戻さず、自動で拾った整えの別の見立ても 200 で受けて捨てる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { PLAN_AUTO_REFINE: "true" };
    const token = await claimRefine(f, 61104, 1, []);
    expect(await f.done(61104, 1, "refined-interactive", token, SEEN)).toBe(200);
    await f.settle();
    const { assessed_at: assessedAt } = await ledgerOf(f, 61104);
    f.github.removeLabel(61104, SEEN.effort);
    f.github.addLabel(61104, "effort:low");
    await poke(f, 61104);
    await f.settle();
    const kept = ["effort:low", "priority:p2", "risk:moderate"];
    expect(labelsOf(f, 61104)).toEqual([
      "effort:low",
      "next:human",
      "priority:p2",
      "risk:moderate",
    ]);

    // 閉じて開き直した Issue を、人の札なしでオーケストレーターが拾う
    f.github.closed.add(61104);
    await poke(f, 61104);
    await f.settle();
    f.github.closed.delete(61104);
    await label(f, 61104, kept);
    await f.settle();
    const claim = await f.claim(61104, 2, "session-61104-2");
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    expect(await f.done(61104, 2, "refined-interactive", claim.token as string, OTHER)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61104)).toEqual([
      "effort:low",
      "next:human",
      "priority:p2",
      "risk:moderate",
    ]);
    expect(await ledgerOf(f, 61104)).toEqual({ assessed_at: assessedAt, assess_labels: null });
  });

  it("人が next:refine を付けて整え直したら、確定を解き、新しい見立てで確定し直す", async () => {
    const f = await Factory.create("live");
    const token = await claimRefine(f, 61108, 1, []);
    expect(await f.done(61108, 1, "refined-interactive", token, SEEN)).toBe(200);
    await f.settle();

    const again = await claimRefine(f, 61108, 2, Object.values(SEEN));
    expect(await ledgerOf(f, 61108)).toEqual({ assessed_at: null, assess_labels: null });
    expect(await f.done(61108, 2, "refined-interactive", again, OTHER)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61108)).toEqual(
      ["next:human", ...Object.values(OTHER)].toSorted(byCodeUnit),
    );
    expect(await ledgerOf(f, 61108)).toEqual({
      assessed_at: expect.any(Number),
      assess_labels: null,
    });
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

describe("見立てが自動の範囲の外の整え（Issue #614）", () => {
  it("見立てが自動の範囲の外なら、refined でも人に渡してコメントを書く。人が next:implement を付けて next:human を外せば従う", async () => {
    const f = await Factory.create("live");
    const token = await claimRefine(f, 61401, 1, []);
    const heavy = { ...SEEN, risk: "risk:severe" };
    expect(await f.done(61401, 1, "refined", token, heavy)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61401)).toEqual(
      ["next:human", ...Object.values(heavy)].toSorted(byCodeUnit),
    );
    expect(f.github.comments.get(61401)).toEqual([interactiveNote(1)]);
    expect(await f.planOf(61401)).toMatchObject({ phase: "human-driven" });

    f.github.removeLabel(61401, "next:human");
    f.github.addLabel(61401, "next:implement");
    await poke(f, 61401);
    await f.settle();
    expect(await f.claim(61401, 2, "session-61401-2")).toMatchObject({
      claimed: true,
      job: "implement",
    });
  });

  it("範囲の外でも、priority:p0 が付いていれば実装に進む", async () => {
    const f = await Factory.create("live");
    const token = await claimRefine(f, 61402, 1, ["priority:p0"]);
    expect(await f.done(61402, 1, "refined", token, { ...SEEN, risk: "risk:severe" })).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61402)).toEqual(expect.arrayContaining(["next:implement", "risk:severe"]));
    expect(await f.claim(61402, 2, "session-61402-2")).toMatchObject({ job: "implement" });
  });

  it("確定が範囲の外なら、後の整えの回が軽い見立てを返しても人に渡す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { PLAN_AUTO_REFINE: "true" };
    const heavy = { ...SEEN, effort: "effort:high" };
    const token = await claimRefine(f, 61403, 1, []);
    expect(await f.done(61403, 1, "refined-interactive", token, heavy)).toBe(200);
    await f.settle();
    f.github.closed.add(61403);
    await poke(f, 61403);
    await f.settle();
    f.github.closed.delete(61403);
    await label(f, 61403, Object.values(heavy));
    await f.settle();
    const again = await f.claim(61403, 2, "session-61403-2");
    expect(again).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    expect(await f.done(61403, 2, "refined", again.token as string, SEEN)).toBe(200);
    await f.settle();
    expect(labelsOf(f, 61403)).toEqual(
      ["next:human", ...Object.values(heavy)].toSorted(byCodeUnit),
    );
  });
});
