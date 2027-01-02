/** 合図の無い調べものの Issue を、整えの回が調査に回すところ（Issue #2054） */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { interactiveNote, researchedNote } from "../../src/flow/core/interactive-note.ts";
import { factory, MEMBER, opened, STANDARD, STRANGER, WIDE } from "./support/auto-stage.ts";
import type { Factory } from "./support/factory.ts";
import { fires, label, poke, sweepOver } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 整えの回を取る */
async function refining(f: Factory, issue: number, run = 1) {
  const claim: { token?: string; job?: string; can_research?: boolean } = await f.claim(issue, run);
  expect(claim).toMatchObject({ claimed: true, job: "refine" });
  await f.settle();
  return { token: claim.token ?? "", can: claim.can_research };
}

/** 整えの回を、調査に回す頼みで終える。見立ては、見立ての無い Issue と同じ枠を使う重さにする */
async function ask(f: Factory, issue: number, token: string, run = 1): Promise<void> {
  expect(
    await f.done(issue, run, "refined-interactive", token, {
      research: true,
      risk: "risk:severe",
    }),
  ).toBe(200);
  await f.settle();
}

/** 調査の回を取り、答えを書いて終える */
async function research(f: Factory, issue: number, run = 2): Promise<string> {
  const { token = "", ...claim } = await f.claim(issue, run);
  expect(claim).toMatchObject({ claimed: true, job: "research", can_research: false });
  await f.settle();
  const answer = `<!-- routines-metrics:research run=${run} -->\n\n## 答え`;
  f.github.permissions.set("dev-a", "write");
  f.github.addComment(issue, answer, Date.now(), "dev-a");
  expect(await f.done(issue, run, "researched", token)).toBe(200);
  await f.settle();
  return answer;
}

/** 人の番で止まり、調査を起動していない */
async function expectHuman(f: Factory, issue: number): Promise<void> {
  expect(f.github.labelsOf(issue)).toContain("next:human");
  expect(f.github.comments.get(issue)).toEqual([interactiveNote(1)]);
  expect(fires(f, issue)).toHaveLength(1);
  expect(await f.planOf(issue)).toMatchObject({ phase: "human-driven", turn: "human" });
}

describe("広い段階", () => {
  it("信頼できる人の Issue は、合図なしで調査まで進み、答えを残して人の番で終わる", async () => {
    const f = await factory(WIDE);
    await opened(f, 20541);
    const { token, can } = await refining(f, 20541);
    expect(can).toBe(true);
    await ask(f, 20541, token);
    expect(f.github.labelsOf(20541)).not.toContain("next:human");
    expect(f.github.comments.get(20541)).toBeUndefined();
    const answer = await research(f, 20541);
    await sweepOver(f, 20541);
    expect(f.github.labelsOf(20541)).toContain("next:human");
    expect(f.github.labelsOf(20541)).not.toContain("next:research");
    expect(f.github.comments.get(20541)).toEqual([answer, researchedNote(2)]);
    expect(fires(f, 20541)).toHaveLength(2);
  });

  it("2 度めは、整え直した回が頼んでも調査に回らず、人の番になる", async () => {
    const f = await factory(WIDE);
    await opened(f, 20542);
    await ask(f, 20542, (await refining(f, 20542)).token);
    await research(f, 20542);
    f.github.addLabel(20542, "next:refine");
    await poke(f, 20542);
    await f.settle();
    const { token, can } = await refining(f, 20542, 3);
    expect(can).toBe(false);
    await ask(f, 20542, token, 3);
    await sweepOver(f, 20542);
    expect(f.github.labelsOf(20542)).toContain("next:human");
    expect(fires(f, 20542)).toHaveLength(3);
  });

  it("人が next:research で頼んだ調査の後でも、自動で 1 度は回る", async () => {
    const f = await factory(WIDE);
    await opened(f, 20548, MEMBER, ["next:research"]);
    await research(f, 20548, 1);
    f.github.addLabel(20548, "next:refine");
    await poke(f, 20548);
    await f.settle();
    const { token, can } = await refining(f, 20548, 2);
    expect(can).toBe(true);
    await ask(f, 20548, token, 2);
    await research(f, 20548, 3);
  });

  it("調査の起動の後に Issue を読めないまま調査が終わっても、2 度めは回らない", async () => {
    const f = await factory(WIDE);
    await opened(f, 20549);
    await ask(f, 20549, (await refining(f, 20549)).token);
    f.github.unreadable.set(20549, { status: 502 });
    await research(f, 20549);
    f.github.unreadable.delete(20549);
    await sweepOver(f, 20549);
    f.github.addLabel(20549, "next:refine");
    await poke(f, 20549);
    await f.settle();
    expect((await refining(f, 20549, 3)).can).toBe(false);
  });

  it.each([
    { name: "枠が空けば、調査を始める", vars: WIDE, started: 2 },
    { name: "標準へ戻せば、調査を始めずに人に渡す", vars: STANDARD, started: 1 },
  ])("調査が枠を待つ間に、$name", async ({ vars, started }) => {
    const slots = (n: string) => ({ WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: n });
    const f = await factory({ ...WIDE, ...slots("2") });
    await opened(f, 20543);
    await opened(f, 20544);
    const { token } = await refining(f, 20543);
    await refining(f, 20544);
    f.extraVars = { ...WIDE, ...slots("1") };
    await ask(f, 20543, token);
    expect(await f.planOf(20543)).toMatchObject({ phase: "research-wait", turn: "waiting" });
    expect(f.github.labelsOf(20543)).not.toContain("next:human");
    f.extraVars = { ...vars, ...slots("2") };
    await sweepOver(f, 20543);
    expect(fires(f, 20543)).toHaveLength(started);
    expect(f.github.labelsOf(20543).includes("next:human")).toBe(started === 1);
  });

  it("回の途中で標準へ戻しても、人に渡す", async () => {
    const f = await factory(WIDE);
    await opened(f, 20547);
    const { token } = await refining(f, 20547);
    f.extraVars = STANDARD;
    await ask(f, 20547, token);
    await expectHuman(f, 20547);
  });
});

describe("自動で調査に回さない", () => {
  it.each([
    { name: "標準の段階", vars: STANDARD, author: MEMBER },
    { name: "外の人の Issue", vars: WIDE, author: STRANGER },
  ])("$name では、整えの回が頼んでも人の番になる", async ({ vars, author }) => {
    const f = await factory(vars);
    await opened(f, 20545, author, ["next:refine"]);
    const { token, can } = await refining(f, 20545);
    expect(can).toBe(false);
    await ask(f, 20545, token);
    await sweepOver(f, 20545);
    await expectHuman(f, 20545);
  });

  it("整えの間に人が next:implement を付けたら、調査に回さない", async () => {
    const f = await factory(WIDE);
    await opened(f, 20546);
    const { token } = await refining(f, 20546);
    await label(f, 20546, ["next:implement"]);
    await ask(f, 20546, token);
    await expectHuman(f, 20546);
  });
});
