/**
 * 調査の回（仕事 research）を、起動から終わりまで流す。始める合図がまだ無いので、止まった調査の回を台帳に直に置き、
 * その続きとして始める。外は偽の /fire と偽の GitHub だけで、値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { Factory } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { MIN } from "./support/inputs.ts";
import { fires, label } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 止まった調査の回 1 を台帳に置き、見直して、続きの回 2 を待ちに入れる */
async function queue(f: Factory, issue: number, labels: string[] = []): Promise<void> {
  await runInDurableObject(f.stub, (_instance: Director, state) => {
    state.storage.sql.exec(
      `INSERT INTO plan_runs (issue, run, job, requested_at, end, ended_at)
       VALUES (?, 1, 'research', ?, 'stopped', ?)`,
      issue,
      f.now,
      f.now,
    );
  });
  await label(f, issue, labels);
  await f.settle();
}

async function claim(f: Factory, issue: number, run: number): Promise<string> {
  const got = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(got).toMatchObject({ claimed: true, job: "research" });
  await f.settle();
  return got.token as string;
}

async function researching(f: Factory, issue: number, labels: string[] = []): Promise<string> {
  await queue(f, issue, labels);
  const token = await claim(f, issue, 2);
  expect(await f.planOf(issue)).toMatchObject({ phase: "researching", turn: "ai" });
  return token;
}

describe("調査の続き", () => {
  it("blocked で終えた調査に人が答えると、調査をもう一度始める", async () => {
    const f = await Factory.create("live");
    const token = await researching(f, 20468);
    expect(await f.done(20468, 2, "blocked", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(20468)).toMatchObject({ phase: "human-wait", wait: "answer" });
    await f.advance(MIN);
    const at = new Date(f.now).toISOString();
    const user = { login: "someone", type: "User" };
    await f.webhook({
      event: "issue_comment",
      payload: {
        action: "created",
        issue: { number: 20468, updated_at: at, user, assignees: [], labels: [] },
        comment: { id: 9, created_at: at, user, author_association: "OWNER", body: "答えです" },
        sender: user,
      },
    });
    await f.settle();
    expect(f.github.labelsOf(20468)).not.toContain("state:needs-answer");
    expect(fires(f, 20468)).toHaveLength(2);
    await claim(f, 20468, 3);
  });
});

describe("調査はリファインメントとして数える", () => {
  it("リファインメントの口で起動する", async () => {
    const f = await Factory.create("live");
    f.github.defaultAssignee = "dev-a";
    const [refine, implement] = ["https://fire-r.invalid/fire", "https://fire-i.invalid/fire"];
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify({
        refine: [{ url: refine, token: "test-token-r" }],
        implement: [{ url: implement, token: "test-token-i" }],
      }),
    };
    f.fireByUrl.set(refine, new FakeFire());
    f.fireByUrl.set(implement, new FakeFire());
    await queue(f, 20471);
    expect(f.fireByUrl.get(refine)?.fired).toBe(1);
    expect(f.fireByUrl.get(implement)?.fired).toBe(0);
    expect(await rows("SELECT job, port FROM routine_fire_attempts WHERE issue = 20471")).toEqual([
      { job: "research", port: "login:dev-a/refine" },
    ]);
  });

  it("リファインメントの枠を使い、埋まっていれば調査も待つ。実装の枠は使わない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "1", WIP_LIMIT_PER_OWNER: "1" };
    await researching(f, 20472);
    expect(await f.planOf(20472)).toMatchObject({ slot: "refine-priority" });
    await label(f, 20473, ["next:refine"]);
    await f.settle();
    await queue(f, 20474);
    expect(await f.planOf(20473)).toMatchObject({ phase: "refine-wait", turn: "waiting" });
    expect(await f.planOf(20474)).toMatchObject({ phase: "research-wait", turn: "waiting" });
    await label(f, 20475, ["next:implement"]);
    await f.settle();
    expect(fires(f, 20475)).toHaveLength(1);
  });
});
