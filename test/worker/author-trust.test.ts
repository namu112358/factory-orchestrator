/**
 * 外の人が書いた Issue を、自動のリファインメントで拾わない（Issue #783）。書いた人が内の人に見えなければ、書き込みの権限を
 * 偽の GitHub に聞き（`collaborators/{username}/permission`。答えはオーケストレーターが人ごとに覚える）、確かめられたときだけ拾う。
 * ログイン名はどれも作り物
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PERMISSION_CACHE_MS } from "../../src/flow/core/rules.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const PRIORITY = ["priority:p2"];

/** 自動のリファインメントで拾う設定のオーケストレーター */
async function factory(): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = { PLAN_AUTO_REFINE: "true" };
  return f;
}

/** 書いた人を置き、優先度のラベルを付けた新しい Issue を見直させる */
async function opened(
  f: Factory,
  issue: number,
  author: { login: string; association: string; type?: string },
  labels = PRIORITY,
): Promise<void> {
  f.github.authors.set(issue, author);
  await label(f, issue, labels);
  await f.settle();
}

/** 偽の GitHub に、書き手の権限を聞いた回数 */
const asked = (f: Factory, login: string) =>
  f.github.calls.filter(
    (c) =>
      c.method === "GET" && c.path.toLowerCase().endsWith(`/collaborators/${login}/permission`),
  ).length;

const view = async (f: Factory, issue: number) =>
  (await f.stub.planSnapshot()).find((v) => v.issue === issue);

/** 整えの回を起動した */
async function expectPicked(f: Factory, issue: number): Promise<void> {
  expect(await f.planOf(issue)).toMatchObject({ job: "refine" });
  expect(f.fire.fired).toBe(1);
  expect((await view(f, issue))?.autoSkip).toBeNull();
}

/** 拾わず、理由を /state（planSnapshot）に出した */
async function expectSkipped(f: Factory, issue: number, why: string): Promise<void> {
  expect(await f.planOf(issue)).toMatchObject({ phase: "human-driven", job: null });
  expect(f.fire.fired).toBe(0);
  expect((await view(f, issue))?.autoSkip).toBe(why);
}

describe("自動のリファインメントで拾う Issue を書いた人（Issue #783）", () => {
  it("内の人（OWNER・MEMBER・COLLABORATOR）と GitHub App の bot が書いた Issue は、GitHub に聞かずに拾う", async () => {
    for (const author of [
      { login: "member", association: "MEMBER" },
      { login: "factory-app[bot]", association: "NONE", type: "Bot" },
    ]) {
      const f = await factory();
      await opened(f, 8301, author);
      await expectPicked(f, 8301);
      expect(f.github.calls.some((c) => c.path.includes("/collaborators/"))).toBe(false);
    }
  });

  for (const association of ["CONTRIBUTOR", "NONE"]) {
    it(`${association} に見えても、書き込みの権限のある人の Issue は拾う`, async () => {
      const f = await factory();
      f.github.permissions.set("hidden-member", "write");
      await opened(f, 8302, { login: "Hidden-Member", association });
      await expectPicked(f, 8302);
      expect(asked(f, "hidden-member")).toBe(1);
    });
  }

  it("書き込みの権限の無い人の Issue は拾わず、外の人として /state に出す", async () => {
    const f = await factory();
    f.github.permissions.set("triager", "triage");
    await opened(f, 8303, { login: "stranger", association: "NONE" });
    await opened(f, 8304, { login: "triager", association: "CONTRIBUTOR" });
    await expectSkipped(f, 8303, "outside");
    await expectSkipped(f, 8304, "outside");
    expect(f.github.labelsOf(8303), "ラベルは書かない").toEqual(PRIORITY);
  });

  it("人が next:refine を付けたら、書いた人に関係なく整えを起動する（GitHub に聞かない）", async () => {
    const f = await factory();
    await opened(f, 8305, { login: "stranger", association: "NONE" }, [...PRIORITY, "next:refine"]);
    await expectPicked(f, 8305);
    expect(asked(f, "stranger")).toBe(0);
  });

  it("同じ人について、決めた時間のうちは毎時の見直しでも GitHub に 1 回しか聞かない（過ぎたら聞き直す）", async () => {
    const f = await factory();
    await opened(f, 8306, { login: "stranger", association: "NONE" });
    await expectSkipped(f, 8306, "outside");
    expect(asked(f, "stranger")).toBe(1);

    f.github.permissions.set("stranger", "write");
    await f.advance(PERMISSION_CACHE_MS - 10 * MIN);
    await f.cron();
    await f.settle();
    expect(asked(f, "stranger")).toBe(1);
    await expectSkipped(f, 8306, "outside");

    await f.advance(20 * MIN);
    await f.cron();
    await f.settle();
    expect(asked(f, "stranger")).toBe(2);
    await expectPicked(f, 8306);
  });

  for (const [name, fail] of [
    ["上限の 403", (f: Factory) => f.github.permissionFailures.set("hidden-member", 403)],
    ["時間切れ", (f: Factory) => f.github.permissionTimeouts.add("hidden-member")],
  ] as const) {
    it(`聞けない（${name}）ときは、その回は拾わず確かめられなかったと出し、毎時の見回りで聞き直す`, async () => {
      const f = await factory();
      f.github.permissions.set("hidden-member", "write");
      fail(f);
      await opened(f, 8307, { login: "hidden-member", association: "CONTRIBUTOR" });
      await expectSkipped(f, 8307, "unverified");

      f.github.permissionFailures.delete("hidden-member");
      f.github.permissionTimeouts.delete("hidden-member");
      await f.advance(60 * MIN);
      await f.cron();
      await f.settle();
      await expectPicked(f, 8307);
    });
  }

  it("動いている Issue（AI の回がある）の見直しでは、書いた人を聞かない", async () => {
    const f = await factory();
    await opened(f, 8308, { login: "stranger", association: "NONE" }, ["next:implement"]);
    expect(await f.planOf(8308)).toMatchObject({ job: "implement" });
    await label(f, 8308, PRIORITY);
    await f.settle();
    expect(asked(f, "stranger")).toBe(0);
  });
});
