/**
 * 枝の形に合わない人の PR が、本文の閉じる言葉で Issue を指すときは、その Issue の実装の回を起動しない（Issue #868）。
 * PR は引き取らず（Ready・ラベルの書き換えはしない）、止めた PR の番号を /state（planSnapshot）の linkedHold に出す
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRecords, Factory } from "./support/factory.ts";
import { GO, label, poke } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const ISSUE = 8681;

const humanPull = (
  o: { number?: number; body?: string; fork?: boolean; state?: "open" | "closed" } = {},
) => ({
  number: o.number ?? 900,
  ref: "someone/own-branch",
  sha: "h900",
  state: o.state ?? "open",
  draft: false,
  mergedAt: null,
  author: "someone",
  body: o.body ?? `作りました。\n\nCloses #${ISSUE}`,
  ...(o.fork === undefined ? {} : { fork: o.fork }),
});

const view = async (f: Factory, issue: number) =>
  (await f.stub.planSnapshot()).find((v) => v.issue === issue);

/** 開いた PR の一覧（head で絞らない）を読んだ回数 */
const listed = (f: Factory) =>
  f.github.queries.filter((c) => c.path.endsWith("/pulls") && c.query.includes("state=open"))
    .length;

describe("閉じる言葉で Issue を指す人の PR（Issue #868）", () => {
  it("同じリポジトリの枝の PR が指していれば、実装の回を起動せず、PR の番号を /state に出す", async () => {
    const f = await Factory.create("live");
    f.github.pulls.push(humanPull());
    await label(f, ISSUE, GO);
    await f.settle();
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "human-driven", job: null });
    expect(f.fire.fired).toBe(0);
    expect((await view(f, ISSUE))?.linkedHold).toBe(900);
  });

  it("fork から出た PR が指していても、今までどおり起動する", async () => {
    const f = await Factory.create("live");
    f.github.pulls.push(humanPull({ fork: true }));
    await label(f, ISSUE, GO);
    await f.settle();
    expect(await f.planOf(ISSUE)).toMatchObject({ job: "implement" });
    expect(f.fire.fired).toBe(1);
    expect((await view(f, ISSUE))?.linkedHold).toBeNull();
  });

  it("閉じる言葉の無い参照だけなら、今までどおり起動する", async () => {
    const f = await Factory.create("live");
    f.github.pulls.push(humanPull({ body: `Refs #${ISSUE}` }));
    await label(f, ISSUE, GO);
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("人の PR が閉じたら、次の見直しで起動する", async () => {
    const f = await Factory.create("live");
    const pull = humanPull();
    f.github.pulls.push(pull);
    await label(f, ISSUE, GO);
    await f.settle();
    expect(f.fire.fired).toBe(0);
    pull.state = "closed";
    await label(f, ISSUE, GO);
    await f.settle();
    expect(f.fire.fired).toBe(1);
    expect((await view(f, ISSUE))?.linkedHold).toBeNull();
  });

  it("合図のある Issue だけ、開いた PR の一覧を読む", async () => {
    const f = await Factory.create("live");
    f.github.pulls.push(humanPull());
    await label(f, ISSUE, ["priority:p2"]);
    await f.settle();
    expect(listed(f)).toBe(0);
    await label(f, ISSUE, GO);
    await f.settle();
    expect(listed(f)).toBeGreaterThan(0);
  });

  it("整えの回が refined で終わった直後の実装も、合図のラベルが GitHub に無いまま止める", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, ["next:refine"]);
    await f.settle();
    const claim = await f.claim(ISSUE, 1, "session-refine");
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    f.github.pulls.push(humanPull());
    expect(await f.done(ISSUE, 1, "refined", claim.token as string)).toBe(200);
    await f.settle();
    expect(f.fire.fired, "実装の回を起動しない").toBe(1);
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "human-driven", job: null });
    expect((await view(f, ISSUE))?.linkedHold).toBe(900);
    expect(f.github.labelsOf(ISSUE), "整えが決めた進め方は書く").toContain("next:implement");
  });

  it("答えの後の整えの出し直しも止める", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, ["next:refine"]);
    await f.settle();
    const claim = await f.claim(ISSUE, 1, "session-refine");
    await f.settle();
    expect(await f.done(ISSUE, 1, "blocked", claim.token as string)).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(ISSUE)).toContain("state:needs-answer");
    f.github.pulls.push(humanPull());
    f.github.removeLabel(ISSUE, "state:needs-answer");
    await poke(f, ISSUE);
    await f.settle();
    expect(f.fire.fired, "整えを出し直さない").toBe(1);
    expect((await view(f, ISSUE))?.linkedHold).toBe(900);
  });
});
