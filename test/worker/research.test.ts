/**
 * 調査の回（仕事 research）を、起動から終わりまで流す。合図を見ないテストは、止まった調査の回を台帳に直に置き、
 * その続きとして始める。外は偽の /fire と偽の GitHub だけで、値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { handleDone } from "../../src/dispatch/routine.ts";
import { researchedNote } from "../../src/flow/core/interactive-note.ts";
import { Factory } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { HOUR, issueLabel, MIN } from "./support/inputs.ts";
import { failOnce, fires, label, poke } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 試す Issue */
type Target = { f: Factory; issue: number };

/** 取った回 */
type Turn = Target & { run: number; token: string };

/** 止まった調査の回 1 を台帳に置き、見直して、続きの回 2 を待ちに入れる */
async function queue({ f, issue }: Target): Promise<void> {
  await runInDurableObject(f.stub, (_instance: Director, state) => {
    state.storage.sql.exec(
      `INSERT INTO plan_runs (issue, run, job, requested_at, end, ended_at)
       VALUES (?, 1, 'research', ?, 'stopped', ?)`,
      issue,
      f.now,
      f.now,
    );
  });
  await label(f, issue, []);
  await f.settle();
}

async function claim({ f, issue }: Target, run: number): Promise<Turn> {
  const got = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(got).toMatchObject({ claimed: true, job: "research" });
  await f.settle();
  return { f, issue, run, token: got.token as string };
}

async function researching(target: Target): Promise<Turn> {
  await queue(target);
  const turn = await claim(target, 2);
  expect(await target.f.planOf(target.issue)).toMatchObject({ phase: "researching", turn: "ai" });
  return turn;
}

/** 人が、問いに答えるコメントを書く */
async function reply({ f, issue }: Target): Promise<void> {
  await f.advance(MIN);
  const at = new Date(f.now).toISOString();
  const user = { login: "someone", type: "User" };
  await f.webhook({
    event: "issue_comment",
    payload: {
      action: "created",
      issue: { number: issue, updated_at: at, user, assignees: [], labels: [] },
      comment: { id: 9, created_at: at, user, author_association: "OWNER", body: "答えです" },
      sender: user,
    },
  });
  await f.settle();
}

describe("調査の続き", () => {
  it("blocked で終えた調査に人が答えると、調査をもう一度始める", async () => {
    const f = await Factory.create("live");
    const turn = await researching({ f, issue: 20468 });
    expect(await f.done(20468, 2, "blocked", turn.token)).toBe(200);
    await f.settle();
    expect(await f.planOf(20468)).toMatchObject({ phase: "human-wait", wait: "answer" });
    await reply(turn);
    expect(f.github.labelsOf(20468)).not.toContain("state:needs-answer");
    expect(fires(f, 20468)).toHaveLength(2);
    await claim(turn, 3);
  });
});

const markOf = ({ run }: Pick<Turn, "run">) =>
  `<!-- routines-metrics:research run=${run} -->\n\n## 答え`;

/** 書き込みの権限がある dev-a が、答えを書く */
function answer(turn: Turn, body = markOf(turn)): void {
  turn.f.github.permissions.set("dev-a", "write");
  turn.f.github.addComment(turn.issue, body, Date.now(), "dev-a");
}

async function researched({ f, issue, run, token }: Turn): Promise<[number, unknown]> {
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
    const turn = await researching({ f, issue: 20480 });
    answer(turn);
    expect(await researched(turn)).toEqual([200, undefined]);
    await f.settle();
    expect(f.github.labelsOf(20480)).toEqual(["next:human"]);
    f.github.removeLabel(20480, "next:human");
    await poke(f, 20480);
    await f.settle();
    await poke(f, 20480);
    await f.settle();
    expect(f.github.labelsOf(20480)).toEqual([]);
    expect(f.github.comments.get(20480)).toEqual([markOf(turn), researchedNote(2)]);
    expect(f.github.closed.has(20480)).toBe(false);
    expect(await f.planOf(20480)).toMatchObject({ phase: "human-driven", turn: "human" });
    expect(fires(f, 20480)).toHaveLength(1);
  });

  it("人が next:refine を足すと、調査の回が付けた next:human を外して整え直す", async () => {
    const f = await Factory.create("live");
    const turn = await researching({ f, issue: 20481 });
    answer(turn);
    await researched(turn);
    await f.settle();
    f.github.addLabel(20481, "next:refine");
    await poke(f, 20481);
    await f.settle();
    expect(f.github.labelsOf(20481)).not.toContain("next:human");
    expect(await f.planOf(20481)).toMatchObject({ turn: "ai", run: 3, job: "refine" });
  });

  it("答えが無ければ断り、書いてから呼び直せば受ける。もう受けた終わりは確かめ直さない", async () => {
    const f = await Factory.create("live");
    const turn = await researching({ f, issue: 20482 });
    answer(turn, markOf({ run: 1 }));
    answer(turn, `答え\n${markOf(turn)}`);
    f.github.addComment(20482, markOf(turn), Date.now(), "outsider");
    expect(await researched(turn)).toEqual([400, "answer-missing"]);
    await f.settle();
    expect(await f.planOf(20482)).toMatchObject({ phase: "researching" });
    answer(turn);
    expect((await researched(turn))[0]).toBe(200);
    f.github.comments.delete(20482);
    expect((await researched(turn))[0]).toBe(200);
  });

  it("コメントが 100 件を超えても、答えを見つける", async () => {
    const f = await Factory.create("live");
    const turn = await researching({ f, issue: 20483 });
    for (let i = 0; i < 100; i++) f.github.addComment(20483, "話");
    answer(turn);
    expect((await researched(turn))[0]).toBe(200);
  });

  it("コメントか権限を読めなければ、無いとは言わず 502 で断る", async () => {
    const f = await Factory.create("live");
    const turn = await researching({ f, issue: 20484 });
    answer(turn);
    f.github.failNext = { count: 1, status: 500 };
    expect(await researched(turn)).toEqual([502, "answer-unreadable"]);
    f.github.permissionFailures.set("dev-a", 500);
    expect(await researched(turn)).toEqual([502, "answer-unreadable"]);
    f.github.permissionFailures.clear();
    expect((await researched(turn))[0]).toBe(200);
  });

  it("合言葉が違う・仕事が違う /done は、GitHub を読まずに断る", async () => {
    const f = await Factory.create("live");
    await label(f, 20486, ["next:refine"]);
    await f.settle();
    const token = (await f.claim(20486, 1, "session-20486")).token as string;
    const refine: Turn = { f, issue: 20486, run: 1, token };
    await f.settle();
    const before = f.github.calls.length;
    expect((await researched({ ...refine, token: "wrong" }))[0]).toBe(401);
    expect(await researched(refine)).toEqual([409, "mismatch"]);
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
    await queue({ f, issue: 20471 });
    expect(f.fireByUrl.get(refine)?.fired).toBe(1);
    expect(f.fireByUrl.get(implement)?.fired).toBe(0);
    expect(await rows("SELECT job, port FROM routine_fire_attempts WHERE issue = 20471")).toEqual([
      { job: "research", port: "login:dev-a/refine" },
    ]);
  });

  it("リファインメントの枠を使い、埋まっていれば調査も待つ。実装の枠は使わない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "1", WIP_LIMIT_PER_OWNER: "1" };
    await researching({ f, issue: 20472 });
    expect(await f.planOf(20472)).toMatchObject({ slot: "refine-priority" });
    await label(f, 20473, ["next:refine"]);
    await f.settle();
    await queue({ f, issue: 20474 });
    expect(await f.planOf(20473)).toMatchObject({ phase: "refine-wait", turn: "waiting" });
    expect(await f.planOf(20474)).toMatchObject({ phase: "research-wait", turn: "waiting" });
    await label(f, 20475, ["next:implement"]);
    await f.settle();
    expect(fires(f, 20475)).toHaveLength(1);
  });
});

/** 人が画面でラベルを 1 つ足した */
async function add({ f, issue }: Target, name: string): Promise<void> {
  f.github.addLabel(issue, name);
  await f.webhook(issueLabel(issue, name, f.now, { others: f.github.labelsOf(issue) }));
  await f.settle();
}

/** 合図から最初の調査の回を起動し、取る */
async function signal(target: Target, labels: string[]): Promise<Turn> {
  target.f.github.labels.set(target.issue, new Set(labels));
  await add(target, "next:research");
  return claim(target, 1);
}

async function answered(turn: Turn): Promise<void> {
  answer(turn);
  expect(await researched(turn)).toEqual([200, undefined]);
  await turn.f.settle();
  expect(turn.f.github.labelsOf(turn.issue)).toContain("next:human");
}

const removed = ({ f, issue }: Target) =>
  f.github.writes
    .filter((w) => w.method === "DELETE" && w.path.includes(`/issues/${issue}/labels/`))
    .map((w) => decodeURIComponent(w.path.split("/").at(-1) ?? ""));

const MIXED = ["next:implement", "next:refine"];

describe("合図 next:research", () => {
  it.each(["opened", "labeled"])(
    "%s の出来事で、リファインメントの口から調査を起動する",
    async (action) => {
      const f = await Factory.create("live");
      f.github.labels.set(20490, new Set(["next:research"]));
      const event = issueLabel(20490, "next:research", f.now);
      await f.webhook({ ...event, payload: { ...event.payload, action } });
      await f.settle();
      await claim({ f, issue: 20490 }, 1);
      expect(fires(f, 20490)).toHaveLength(1);
      expect((await f.planOf(20490))?.slot).toMatch(/^refine/u);
      expect(f.github.labelsOf(20490)).toEqual(["state:working"]);
    },
  );

  it("type:spike では、調査だけを起動する", async () => {
    const f = await Factory.create("live");
    await signal({ f, issue: 20492 }, ["type:spike"]);
    await label(f, 20493, ["type:spike", ...MIXED]);
    await f.settle();
    expect(fires(f, 20493)).toHaveLength(0);
  });

  it("自動のリファインメントに拾われず、Webhook を落としても毎時の突き合わせで起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = { PLAN_AUTO_REFINE: "true" };
    f.github.labels.set(20494, new Set(["next:research"]));
    await f.cron();
    await f.settle();
    expect(fires(f, 20494)).toHaveLength(1);
    await claim({ f, issue: 20494 }, 1);
  });

  it("並んだ合図より先に走り、next:research を最後に外す。終わった後は、next:human を外しても何も始まらない", async () => {
    const f = await Factory.create("live");
    const turn = await signal({ f, issue: 20495 }, MIXED);
    expect(f.github.labelsOf(20495)).toEqual(["state:working"]);
    expect(new Set(removed(turn))).toEqual(new Set([...MIXED, "next:research"]));
    expect(removed(turn).at(-1)).toBe("next:research");
    await answered(turn);
    f.github.removeLabel(20495, "next:human");
    await poke(f, 20495);
    await f.settle();
    expect(await f.planOf(20495)).toMatchObject({ phase: "human-driven" });
    expect(fires(f, 20495)).toHaveLength(1);
  });

  it("blocked で止まって人が答えたら、並んでいた合図でなく調査に戻る", async () => {
    const f = await Factory.create("live");
    const turn = await signal({ f, issue: 20496 }, MIXED);
    expect(await f.done(20496, 1, "blocked", turn.token)).toBe(200);
    await f.settle();
    await reply(turn);
    await claim(turn, 2);
  });

  it("調査中に人が付けた合図は残す", async () => {
    const f = await Factory.create("live");
    await signal({ f, issue: 20497 }, []);
    await add({ f, issue: 20497 }, "next:implement");
    expect(f.github.labelsOf(20497)).toEqual(["next:implement", "state:working"]);
  });

  it("調べ直し: 調査が付けた next:human を外して、もう一度調べる。調査中に付いた next:refine が残っていても同じ", async () => {
    const f = await Factory.create("live");
    const first = await signal({ f, issue: 20498 }, []);
    await answered(first);
    await add(first, "next:research");
    const second = await claim(first, 2);
    expect(f.github.labelsOf(20498)).toEqual(["state:working"]);
    await add(first, "next:refine");
    await answered(second);
    expect(f.github.labelsOf(20498)).toEqual(["next:human", "next:refine"]);
    await add(first, "next:research");
    await claim(first, 3);
    expect(f.github.labelsOf(20498)).toEqual(["state:working"]);
  });

  it.each(["終わった後", "途中"])(
    "リファインメントが next:human で終わった Issue を、%sに付けた next:research で調べる",
    async (when) => {
      const f = await Factory.create("live");
      await label(f, 20499, ["next:refine"]);
      await f.settle();
      const token = (await f.claim(20499, 1, "session-20499")).token as string;
      await f.settle();
      if (when === "途中") await add({ f, issue: 20499 }, "next:research");
      expect(await f.done(20499, 1, "refined-interactive", token)).toBe(200);
      await f.settle();
      if (when === "終わった後") await add({ f, issue: 20499 }, "next:research");
      await claim({ f, issue: 20499 }, 2);
      expect(f.github.labelsOf(20499)).not.toContain("next:human");
    },
  );

  it("整えの途中に付いたら、整えが実装に回しても調査が先に走り、next:implement を残さない", async () => {
    const f = await Factory.create("live");
    await label(f, 20500, ["next:refine"]);
    await f.settle();
    const token = (await f.claim(20500, 1, "session-20500")).token as string;
    await f.settle();
    await add({ f, issue: 20500 }, "next:research");
    expect(await f.done(20500, 1, "refined", token)).toBe(200);
    await f.settle();
    const research = await claim({ f, issue: 20500 }, 2);
    expect(f.github.labelsOf(20500)).not.toContain("next:implement");
    expect(await f.done(20500, 2, "blocked", research.token)).toBe(200);
    await f.settle();
    await reply(research);
    await claim(research, 3);
  });

  it("合図を外す途中で失敗しても、残りを外し直す", async () => {
    const f = await Factory.create("live");
    const failed = failOnce(f, {
      hits: (r) => r.method === "DELETE" && r.url.includes("/issues/20501/labels/"),
      reached: false,
      after: () => expect(f.github.labelsOf(20501)).toContain("next:research"),
    });
    await signal({ f, issue: 20501 }, MIXED);
    await f.advance(MIN);
    await f.settle();
    expect(failed()).toBe(true);
    expect(f.github.labelsOf(20501)).toEqual(["state:working"]);
  });

  it("送り直しを待つ間に人が合図を外して付け直したら、遅れて届いた写しで外さない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(20502, new Set(MIXED));
    await add({ f, issue: 20502 }, "next:research");
    const got = await f.claim(20502, 1, "session-20502-1");
    expect(got).toMatchObject({ claimed: true });
    const failed = failOnce(f, {
      hits: (r) => r.method === "DELETE" && r.url.includes("/issues/20502/labels/"),
      reached: false,
      after: () => f.github.labels.set(20502, new Set(["state:working"])),
    });
    while (!failed()) await f.settle(1);
    await poke(f, 20502);
    await f.settle(1);
    f.github.addLabel(20502, "next:implement");
    await f.advance(MIN);
    await f.settle();
    expect(f.github.labelsOf(20502)).toEqual(["next:implement", "state:working"]);
  });
});

describe("調査の始まりに合図を外し終えたか", () => {
  it("外し終えた後に人が付け直した合図は、調査中は残し、終わったら調べ直しの頼みと読む", async () => {
    const f = await Factory.create("live");
    const first = await signal({ f, issue: 20503 }, MIXED);
    await add(first, "next:research");
    await add(first, "next:implement");
    const readded = ["next:implement", "next:research", "state:working"];
    expect(f.github.labelsOf(20503)).toEqual(readded);
    await poke(f, 20503);
    await f.settle();
    expect(f.github.labelsOf(20503)).toEqual(readded);
    answer(first);
    expect(await researched(first)).toEqual([200, undefined]);
    await f.settle();
    await claim(first, 2);
    expect(f.github.labelsOf(20503)).toEqual(["state:working"]);
  });

  it.each(["blocked", "researched"] as const)(
    "外し終える前に %s で終わっても、並んでいた合図を外し切る",
    async (outcome) => {
      const f = await Factory.create("live");
      const real = f.github.fetch;
      const removing = (r: Request) =>
        r.method === "DELETE" && r.url.includes("/issues/20504/labels/");
      f.github.fetch = (input, init) =>
        removing(new Request(input, init))
          ? Promise.resolve(new Response(null, { status: 502 }))
          : real(input, init);
      const turn = await signal({ f, issue: 20504 }, MIXED);
      expect(f.github.labelsOf(20504)).toEqual(expect.arrayContaining([...MIXED, "next:research"]));
      if (outcome === "blocked") expect(await f.done(20504, 1, outcome, turn.token)).toBe(200);
      else await answered(turn);
      await f.settle();
      f.github.fetch = real;
      await f.advance(HOUR);
      await f.cron();
      await f.settle();
      const held = outcome === "blocked" ? "state:needs-answer" : "next:human";
      expect(f.github.labelsOf(20504)).toEqual([held]);
      if (outcome === "blocked") {
        await reply(turn);
        await claim(turn, 2);
      } else {
        f.github.removeLabel(20504, "next:human");
        await poke(f, 20504);
        await f.settle();
        expect(fires(f, 20504)).toHaveLength(1);
      }
    },
  );

  it("起動に失敗した調査は始まっていないので、合図を残す", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(20505, new Set(MIXED));
    f.fire.mode = "not-found";
    await add({ f, issue: 20505 }, "next:research");
    await f.advance(HOUR);
    await f.settle();
    expect(await f.planOf(20505)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(20505)).toEqual(expect.arrayContaining([...MIXED, "next:research"]));
  });
});
