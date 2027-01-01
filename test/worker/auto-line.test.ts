/** 「レビューする対象」の段で、合図の無い Issue を拾ってから実装の起動まで、人に聞かずに進めるところ（Issue #2051） */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { wideNote } from "../../src/flow/core/wide-note.ts";
import { Factory } from "./support/factory.ts";
import { HOUR } from "./support/inputs.ts";
import { fires, label, poke, sweepOver } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const HEAVY = { risk: "risk:severe", effort: "effort:high", priority: "priority:p2" };
const AUTO = { risk: "risk:moderate", effort: "effort:medium" };
const WIDER = { risk: "risk:severe", effort: "effort:high" };
const MEMBER = { login: "member", association: "MEMBER" };
const STRANGER = { login: "stranger", association: "NONE" };

/** 台帳の行を重ねた後の環境変数。directorName は、行があることの印 */
const WIDE = { MERGE_MODE: "high-risk", AUTO_START_PER_DAY: "9", directorName: "main" };
const STANDARD = { ...WIDE, MERGE_MODE: "behavior" };

async function factory(vars: Record<string, string>): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = vars;
  return f;
}

async function opened(f: Factory, issue: number, author = MEMBER, labels: string[] = []) {
  f.github.authors.set(issue, author);
  await label(f, issue, labels);
  await f.settle();
}

/** 整えの回を取って refined で終える。/claim の答えの auto_scope を返す */
async function refined(f: Factory, issue: number, seen = HEAVY): Promise<unknown> {
  const claim: { token?: string; auto_scope?: unknown } = await f.claim(issue, 1);
  expect(claim).toMatchObject({ claimed: true, job: "refine" });
  await f.settle();
  // 整えの回は本文を書き換える
  f.github.bodies.set(issue, "整えた本文");
  expect(await f.done(issue, 1, "refined", claim.token ?? "", seen)).toBe(200);
  await f.settle();
  return claim.auto_scope;
}

describe("広い段階", () => {
  it.each(["false", "true"])(
    "PLAN_AUTO_REFINE が %s でも、合図の無い risk:severe・effort:high の Issue が実装の起動まで進み、進めた段階を 1 回だけ残す",
    async (auto) => {
      const f = await factory({ ...WIDE, PLAN_AUTO_REFINE: auto });
      await opened(f, 20511);
      expect(await refined(f, 20511)).toEqual(WIDER);
      expect(f.github.labelsOf(20511)).not.toContain("next:human");
      expect(fires(f, 20511)).toHaveLength(2);
      expect(await f.claim(20511, 2)).toMatchObject({ job: "implement", auto_scope: WIDER });
      await sweepOver(f, 20511);
      expect(f.github.comments.get(20511)).toEqual([wideNote(1)]);
    },
  );

  it.each([
    { name: "標準の上限に収まる", labels: [], seen: { ...AUTO, priority: "priority:p2" } },
    { name: "人が priority:p0 を付けた", labels: ["priority:p0"], seen: HEAVY },
  ])(
    "標準でも進む Issue（$name）には、進めた段階のコメントを書かない",
    async ({ labels, seen }) => {
      const f = await factory(WIDE);
      await opened(f, 20512, MEMBER, labels);
      await refined(f, 20512, seen);
      expect(fires(f, 20512)).toHaveLength(2);
      expect(f.github.comments.get(20512)).toBeUndefined();
    },
  );

  it.each([
    { ...HEAVY, risk: "risk:critical" },
    { ...HEAVY, effort: "effort:huge" },
  ])("$risk・$effort は、整えの後に人の番で止まる", async (seen) => {
    const f = await factory(WIDE);
    await opened(f, 20513);
    await refined(f, 20513, seen);
    expect(f.github.labelsOf(20513)).toContain("next:human");
    expect(fires(f, 20513)).toHaveLength(1);
  });

  it("外の人の Issue は拾わず、人が next:refine を付けても標準の上限で止まる", async () => {
    const f = await factory(WIDE);
    await opened(f, 20514, STRANGER);
    expect(fires(f, 20514)).toHaveLength(0);
    await label(f, 20514, ["next:refine"]);
    await f.settle();
    expect(await refined(f, 20514)).toEqual(AUTO);
    expect(f.github.labelsOf(20514)).toContain("next:human");
    expect(fires(f, 20514)).toHaveLength(1);
  });

  it("書き込みの権限を確かめられた人の Issue は、人が next:refine を付けても広い上限で進む", async () => {
    const f = await factory(WIDE);
    f.github.permissions.set("stranger", "write");
    await opened(f, 20515, STRANGER, ["next:refine"]);
    expect(await refined(f, 20515)).toEqual(WIDER);
    expect(fires(f, 20515)).toHaveLength(2);
  });

  it("書いた人の権限を確かめられない間は、人が next:refine を付けても標準の上限で止まる", async () => {
    const f = await factory(WIDE);
    f.github.permissionFailures.set("stranger", 503);
    await opened(f, 20516, STRANGER, ["next:refine"]);
    expect(await refined(f, 20516)).toEqual(AUTO);
    expect(f.github.labelsOf(20516)).toContain("next:human");
  });
});

describe("分割で作った子", () => {
  it.each([
    { name: "外の人", author: STRANGER, line: AUTO, started: 1 },
    { name: "信頼できる人", author: MEMBER, line: WIDER, started: 2 },
  ])(
    "元の Issue を書いたのが $name なら、その人の上限で進む",
    async ({ author, line, started }) => {
      const f = await factory(WIDE);
      await opened(f, 20531, author, ["next:refine"]);
      const { token = "" } = await f.claim(20531, 1);
      await f.settle();
      const work = { goal: "使える", tasks: ["足す"], acceptance: ["通る"], after: [], ...AUTO };
      const children = ["a", "b"].map((key) => ({ ...work, key, title: key }));
      const covers = [{ criterion: "使える", by: ["a", "b"] }];
      const split = { children, covers, whole: AUTO };
      expect(await f.done(20531, 1, "blocked", token, { split })).toBe(200);
      await f.settle();
      await f.advance(HOUR);
      await f.settle();
      const child = f.github.created[0]?.number ?? 0;
      await sweepOver(f, child);
      expect(await refined(f, child)).toEqual(line);
      expect(fires(f, child)).toHaveLength(started);
    },
  );
});

describe("標準に戻す・標準と読む", () => {
  it.each([
    { name: "1 日の上限が無い", vars: { MERGE_MODE: "high-risk", directorName: "main" } },
    { name: "振る舞いの変更", vars: STANDARD },
    { name: "台帳に行が無い", vars: { MERGE_MODE: "high-risk", AUTO_START_PER_DAY: "9" } },
  ])("$name なら、拾わず、標準の上限で止まる", async ({ vars }) => {
    const f = await factory(vars);
    await opened(f, 20521);
    expect(fires(f, 20521)).toHaveLength(0);
    await label(f, 20521, ["next:refine"]);
    await f.settle();
    expect(await refined(f, 20521)).toEqual(AUTO);
    expect(f.github.labelsOf(20521)).toContain("next:human");
  });

  it("整えの間に標準へ戻すと、標準の上限で人に渡し、人が進めた実装も標準の上限になる", async () => {
    const f = await factory(WIDE);
    await opened(f, 20522);
    const { token = "" } = await f.claim(20522, 1);
    await f.settle();
    f.extraVars = STANDARD;
    expect(await f.done(20522, 1, "refined", token, HEAVY)).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(20522)).toContain("next:human");
    f.github.removeLabel(20522, "next:human");
    f.github.addLabel(20522, "next:implement");
    await poke(f, 20522);
    await f.settle();
    expect(await f.claim(20522, 2)).toMatchObject({ job: "implement", auto_scope: AUTO });
  });

  it("実装の合図が付いた後に標準へ戻しても、進めたときの上限で実装する", async () => {
    const f = await factory({ ...WIDE, WIP_LIMIT_PER_OWNER: "1" });
    await label(f, 20524, ["next:implement"]);
    await f.settle();
    await opened(f, 20523);
    await refined(f, 20523);
    expect(f.github.labelsOf(20523)).toContain("next:implement");
    expect(fires(f, 20523), "実装は枠が空くのを待つ").toHaveLength(1);
    f.extraVars = STANDARD;
    await sweepOver(f, 20523);
    expect(f.github.labelsOf(20523)).not.toContain("next:human");
    expect(fires(f, 20523)).toHaveLength(2);
    expect(await f.claim(20523, 2)).toMatchObject({ job: "implement", auto_scope: WIDER });
  });
});
