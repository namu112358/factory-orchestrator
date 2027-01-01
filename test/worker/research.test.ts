/**
 * 調査の回（仕事 research）を、起動から終わりまで流す。始める合図がまだ無いので、止まった調査の回を台帳に直に置き、
 * その続きとして始める。外は偽の /fire と偽の GitHub だけで、値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { handleDone } from "../../src/dispatch/routine.ts";
import { researchedNote } from "../../src/flow/core/interactive-note.ts";
import { Factory } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { MIN } from "./support/inputs.ts";
import { fires, label, poke } from "./support/plan-flow.ts";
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

const markOf = (run: number) => `<!-- routines-metrics:research run=${run} -->\n\n## 答え`;

/** 書き込みの権限がある dev-a が、答えを書く */
function answer(f: Factory, issue: number, body = markOf(2)): void {
  f.github.permissions.set("dev-a", "write");
  f.github.addComment(issue, body, Date.now(), "dev-a");
}

async function researched(
  f: Factory,
  issue: number,
  token: string,
  run = 2,
): Promise<[number, unknown]> {
  const request = new Request("https://worker.example/done", {
    method: "POST",
    headers: { "x-factory-done-token": token },
    body: JSON.stringify({ issue, run, outcome: "researched" }),
  });
  const deps = { fetch: f.github.fetch, now: () => Date.now() };
  const response = await handleDone(request, f.workerEnv(), deps);
  const { reason } = await response.json<{ reason?: string }>();
  return [response.status, reason];
}

describe("researched（答えが出た）", () => {
  it("next:human と決まった文を 1 回だけ書き、Issue は開いたままで、実装も整えも起動しない", async () => {
    const f = await Factory.create("live");
    const token = await researching(f, 20480);
    answer(f, 20480);
    expect(await researched(f, 20480, token)).toEqual([200, undefined]);
    await f.settle();
    expect(f.github.labelsOf(20480)).toEqual(["next:human"]);
    f.github.removeLabel(20480, "next:human");
    await poke(f, 20480);
    await f.settle();
    await poke(f, 20480);
    await f.settle();
    expect(f.github.labelsOf(20480)).toEqual([]);
    expect(f.github.comments.get(20480)).toEqual([markOf(2), researchedNote(2)]);
    expect(f.github.closed.has(20480)).toBe(false);
    expect(await f.planOf(20480)).toMatchObject({ phase: "human-driven", turn: "human" });
    expect(fires(f, 20480)).toHaveLength(1);
  });

  it("人が next:refine を足すと、調査の回が付けた next:human を外して整え直す", async () => {
    const f = await Factory.create("live");
    const token = await researching(f, 20481);
    answer(f, 20481);
    await researched(f, 20481, token);
    await f.settle();
    f.github.addLabel(20481, "next:refine");
    await poke(f, 20481);
    await f.settle();
    expect(f.github.labelsOf(20481)).not.toContain("next:human");
    expect(await f.planOf(20481)).toMatchObject({ turn: "ai", run: 3, job: "refine" });
  });

  it("答えが無ければ断り、書いてから呼び直せば受ける。もう受けた終わりは確かめ直さない", async () => {
    const f = await Factory.create("live");
    const token = await researching(f, 20482);
    answer(f, 20482, markOf(1));
    answer(f, 20482, `答え\n${markOf(2)}`);
    f.github.addComment(20482, markOf(2), Date.now(), "outsider");
    expect(await researched(f, 20482, token)).toEqual([400, "answer-missing"]);
    await f.settle();
    expect(await f.planOf(20482)).toMatchObject({ phase: "researching" });
    answer(f, 20482);
    expect((await researched(f, 20482, token))[0]).toBe(200);
    f.github.comments.delete(20482);
    expect((await researched(f, 20482, token))[0]).toBe(200);
  });

  it("コメントが 100 件を超えても、答えを見つける", async () => {
    const f = await Factory.create("live");
    const token = await researching(f, 20483);
    for (let i = 0; i < 100; i++) f.github.addComment(20483, "話");
    answer(f, 20483);
    expect((await researched(f, 20483, token))[0]).toBe(200);
  });

  it("コメントか権限を読めなければ、無いとは言わず 502 で断る", async () => {
    const f = await Factory.create("live");
    const token = await researching(f, 20484);
    answer(f, 20484);
    f.github.failNext = { count: 1, status: 500 };
    expect(await researched(f, 20484, token)).toEqual([502, "answer-unreadable"]);
    f.github.permissionFailures.set("dev-a", 500);
    expect(await researched(f, 20484, token)).toEqual([502, "answer-unreadable"]);
    f.github.permissionFailures.clear();
    expect((await researched(f, 20484, token))[0]).toBe(200);
  });

  it("合言葉が違う・仕事が違う /done は、GitHub を読まずに断る", async () => {
    const f = await Factory.create("live");
    await label(f, 20486, ["next:refine"]);
    await f.settle();
    const refine = (await f.claim(20486, 1, "session-20486")).token as string;
    await f.settle();
    const before = f.github.calls.length;
    expect((await researched(f, 20486, "wrong", 1))[0]).toBe(401);
    expect(await researched(f, 20486, refine, 1)).toEqual([409, "mismatch"]);
    expect(f.github.calls).toHaveLength(before);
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
