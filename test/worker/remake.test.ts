/** 人の名義の PR を作り直す途中の行（src/director/remake-store.ts）。行を書く受け手はまだ無いので、オーケストレーターの口を直に呼ぶ */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RemakeMove, RemakeSource } from "../../src/director/contract.ts";
import type { Director } from "../../src/director/director.ts";
import { Factory } from "./support/factory.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const ISSUE = 22621;
const OTHER = 22622;
const SOURCE = 900;
const MADE = 901;

const source = (...issues: number[]) => ({
  pr: SOURCE,
  branch: "someone/work",
  base: "main",
  sha: "h900",
  issues,
});

/** オーケストレーターの口。Worker の側には、まだ呼ぶ所が無い */
const director = (f: Factory) => {
  const on = <T>(call: (d: Director) => Promise<T>) => runInDurableObject(f.stub, call);
  return {
    beginRemake: (given: RemakeSource) => on((d: Director) => d.beginRemake(given)),
    moveRemake: (pr: number, to: RemakeMove) => on((d: Director) => d.moveRemake(pr, to)),
    remakesUnderway: () => on((d: Director) => d.remakesUnderway()),
  };
};

const reviews = () => rows("SELECT issue, cause FROM plan_shadow ORDER BY issue");

describe("作り直しの行", () => {
  it("同じ元の PR では 2 行めを作らず、進めない段階には進めない", async () => {
    const f = await Factory.create("live");
    const first = await director(f).beginRemake(source(ISSUE, ISSUE));
    expect(first).toMatchObject({ stage: "closing", newPr: null, issues: [ISSUE] });
    expect(await director(f).beginRemake(source(OTHER))).toEqual(first);
    expect(await director(f).remakesUnderway()).toEqual([first]);
    expect(await director(f).moveRemake(SOURCE, { stage: "made" }), "進めない段階").toBeNull();
    expect(await director(f).moveRemake(MADE, { stage: "reopening" }), "行が無い").toBeNull();
    await director(f).moveRemake(SOURCE, { stage: "copying", newPr: MADE });
    expect(await director(f).moveRemake(SOURCE, { stage: "made" })).toMatchObject({ rev: 3 });
    expect(await director(f).remakesUnderway()).toEqual([]);
    expect(await director(f).beginRemake(source(ISSUE)), "終えた後も作らない").toMatchObject({
      stage: "made",
      newPr: MADE,
    });
  });

  it("更新の番号は、元の PR が違っても 1 つの通しで進む", async () => {
    const f = await Factory.create("live");
    await director(f).beginRemake(source(ISSUE));
    const second = await director(f).beginRemake({ ...source(OTHER), pr: SOURCE + 10 });
    expect(second.rev).toBe(2);
    expect(await director(f).moveRemake(SOURCE, { stage: "reopening" })).toMatchObject({ rev: 3 });
  });
});

describe("作り直しを終えたとき", () => {
  it("指す Issue を、どれもすぐ見直す。段階を進めただけでは見直さない", async () => {
    const f = await Factory.create("live");
    await director(f).beginRemake(source(ISSUE, OTHER));
    await director(f).moveRemake(SOURCE, { stage: "reopening" });
    await f.settle();
    expect(await reviews()).toEqual([]);
    await director(f).moveRemake(SOURCE, { stage: "reopened" });
    await f.settle();
    expect(await reviews()).toEqual([
      { issue: ISSUE, cause: "remade" },
      { issue: OTHER, cause: "remade" },
    ]);
  });
});
