/**
 * 担当者が決まるまで、AI の回を起動しない。受け口・毎時の突き合わせからオーケストレーター・写しの受け手・偽の /fire まで流す。
 * ログイン名はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { type People, peopleOf } from "../../src/flow/core/person.ts";
import { AI_DEADLINE_MS, OUTSIDE_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import { clearRecords, Factory, MIN, type Mode, rows } from "./support/factory.ts";
import { checks, fires, implemented, SHA, start } from "./support/plan-flow.ts";

const ISSUE = 78101;
const OTHER = 78102;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const event = (f: Factory, issue: number, action: string, more: Record<string, unknown> = {}) => ({
  event: "issues",
  payload: {
    action,
    issue: {
      number: issue,
      state: "open",
      updated_at: new Date(f.now).toISOString(),
      labels: f.github.labelsOf(issue).map((name) => ({ name })),
      assignees: f.github.assigneesOf(issue).map((login) => ({ login })),
      user: { login: "dev-z" },
    },
    sender: { login: "dev-a" },
    ...more,
  },
});

/** 担当者が空の Issue。空を埋める頼みは、外したばかりなので 5 分は書かない */
async function open(labels: string[], mode: Mode = "live", issue = ISSUE): Promise<Factory> {
  const f = await Factory.create(mode);
  empty(f, issue, labels);
  return f;
}

function empty(f: Factory, issue: number, labels: string[]): void {
  f.github.labels.set(issue, new Set(labels));
  f.github.authors.set(issue, { login: "dev-z", type: "User", association: "MEMBER" });
  unassign(f, issue);
}

function unassign(f: Factory, issue: number): void {
  f.github.issueAssignees.set(issue, []);
  f.github.events.set(issue, [{ event: "unassigned", created_at: new Date(f.now).toISOString() }]);
}

/** 人が担当者を入れた */
async function assign(f: Factory, login: string, issue = ISSUE): Promise<void> {
  f.github.issueAssignees.set(issue, [login]);
  await f.webhook(event(f, issue, "assigned", { assignee: { login } }));
}

/** 見直しが Issue を読んだ答えを受ける前に、after ミリ秒進めて、割り込む */
async function duringRead(
  f: Factory,
  after: number,
  interrupt: (director: Director) => Promise<void>,
): Promise<{ done: boolean }> {
  const late = { done: false };
  await runInDurableObject(f.stub, (director: Director) => {
    const target = director as unknown as { githubFetch: typeof fetch };
    const read = f.github.fetch;
    target.githubFetch = async (input, init) => {
      const answer = await read(input, init);
      const url = input instanceof Request ? input.url : String(input);
      if (!late.done && url.endsWith(`/issues/${ISSUE}`)) {
        late.done = true;
        vi.setSystemTime(f.now + after);
        await interrupt(director);
      }
      return answer;
    };
  });
  return late;
}

/** 担当者を付けた・外した出来事を、受け口を通さずに届ける。GitHub の時刻は秒まで */
async function deliver(f: Factory, director: Director, action: string): Promise<People> {
  const { event: name, payload } = event(f, ISSUE, action);
  const people = peopleOf(name, payload) as People;
  const at = f.now - (f.now % 1_000);
  await director.receive({
    deliveryId: "late",
    issue: ISSUE,
    event: null,
    people: { ...people, at },
  });
  return people;
}

const runs = (issue = ISSUE) =>
  rows("SELECT run, job, owner FROM runs WHERE issue = ? ORDER BY run", issue);

const held = { turn: "waiting", ownerHold: "unassigned", run: null };

describe("担当者が空の Issue", () => {
  it("起動せず、担当者が入ると、すぐにその人の回で起動する", async () => {
    const f = await open(["next:refine"]);
    await f.webhook(event(f, ISSUE, "labeled", { label: { name: "next:refine" } }));
    await f.settle(3);
    expect(await f.planOf(ISSUE)).toMatchObject({ ...held, job: "refine" });
    expect(await runs()).toEqual([]);

    await assign(f, "dev-b");
    await f.settle(3);
    expect(await runs()).toEqual([{ run: 1, job: "refine", owner: "dev-b" }]);
    expect(await f.planOf(ISSUE)).toMatchObject({ turn: "ai", ownerHold: null });
  });

  it("毎時の突き合わせが拾ったときも、担当者が入ってから起動する。入れた出来事を取りこぼしても進む", async () => {
    const f = await open(["next:implement"]);
    await f.stub.planSweep([ISSUE]);
    await f.settle(3);
    expect(await f.planOf(ISSUE)).toMatchObject(held);

    // 空を埋める受け手が作った人を入れる。Webhook は届けない
    await f.advance(6 * MIN);
    await f.webhook(event(f, ISSUE, "labeled", { label: { name: "next:implement" } }));
    await f.settle();
    expect(f.github.assigneesOf(ISSUE)).toHaveLength(1);
    expect(await runs()).toEqual([
      { run: 1, job: "implement", owner: f.github.assigneesOf(ISSUE)[0] },
    ]);
  });

  it("bot だけが担当者なら、待たせず、札を付けた人・作った人の順で始める", async () => {
    const f = await open(["next:implement"]);
    f.github.issueAssignees.set(ISSUE, ["helper[bot]"]);
    await f.webhook(event(f, ISSUE, "labeled", { label: { name: "next:implement" } }));
    await f.settle();
    expect(await runs()).toEqual([{ run: 1, job: "implement", owner: "dev-a" }]);
  });

  it("見直しが空と読んだ後に担当者の出来事が届いたら、古い読みで消さずに起動する", async () => {
    const f = await open(["next:implement"]);
    const late = await duringRead(f, 1_000, async (director) => {
      f.github.issueAssignees.set(ISSUE, ["dev-b"]);
      const people = await deliver(f, director, "assigned");
      expect(people).toMatchObject({ assignee: "dev-b" });
    });
    await f.stub.planSweep([ISSUE]);
    await f.settle(3);
    expect(late.done).toBe(true);
    expect(await runs()).toEqual([{ run: 1, job: "implement", owner: "dev-b" }]);
    const reviews = await rows(
      "SELECT cause, actions FROM plan_shadow WHERE issue = ? ORDER BY at",
      ISSUE,
    );
    expect(reviews[0], "読み直す前の見直しで始める").toMatchObject({
      cause: "reconcile",
      actions: expect.stringContaining('"fire"'),
    });
  });

  it.each([
    { name: "同じ秒に", was: "dev-b", after: 300 },
    { name: "bot だけの担当者が", was: "helper[bot]", after: 1_000 },
    { name: "同じ秒に bot だけの担当者が", was: "helper[bot]", after: 300 },
  ])("見直しが GitHub を読む間に、$name 外れたら、起動せずに待つ", async ({ was, after }) => {
    const f = await open(["next:implement"]);
    f.github.issueAssignees.set(ISSUE, [was]);
    vi.setSystemTime(f.now - (f.now % 1_000) + 1_100);
    const late = await duringRead(f, after, async (director) => {
      unassign(f, ISSUE);
      await deliver(f, director, "unassigned");
    });
    await f.stub.planSweep([ISSUE]);
    await f.settle(3);
    expect(late.done).toBe(true);
    expect(await f.planOf(ISSUE)).toMatchObject(held);
    expect(await runs()).toEqual([]);
  });

  it("影では、担当者が空でも止めない", async () => {
    const f = await open(["next:implement"], "shadow");
    await f.stub.planSweep([ISSUE]);
    await f.settle(3);
    expect(await f.planOf(ISSUE)).toMatchObject({ turn: "ai", ownerHold: null });
  });

  it("だれも担当者にできなければ、起動に失敗した行を残さず、next:human で止まる", async () => {
    const f = await open(["next:implement"]);
    f.github.events.delete(ISSUE);
    f.github.authors.set(ISSUE, { login: "helper[bot]", type: "Bot", association: "NONE" });
    f.github.unassignable.add("dev-a");
    const w = event(f, ISSUE, "labeled", { label: { name: "next:implement" } });
    w.payload.issue.user.login = "helper[bot]";
    await f.webhook(w);
    await f.settle();
    expect(f.github.labelsOf(ISSUE)).toContain("next:human");
    await f.stub.planSweep([ISSUE]);
    await f.settle();
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "human-driven", ownerHold: null });
    expect(await runs()).toEqual([]);
    expect(await rows("SELECT detail FROM routine_fire_attempts WHERE issue = ?", ISSUE)).toEqual(
      [],
    );
  });

  it("見立ての付いていない Issue に担当者が入っただけでは、見直しも始まらない", async () => {
    const f = await open([]);
    f.extraVars = { PLAN_AUTO_REFINE: "true" };
    await assign(f, "dev-b");
    await f.settle();
    expect(await f.planOf(ISSUE)).toBeUndefined();
    expect(await runs()).toEqual([]);
  });
});

describe("もう始めた仕事の続き", () => {
  it("直しも、担当者が空なら待ち、入った人の回で始める", async () => {
    const f = await Factory.create("live");
    await implemented(f, ISSUE);
    unassign(f, ISSUE);
    checks(f, SHA(ISSUE), "failure");
    await f.stub.planSweep([ISSUE]);
    await f.settle(3);
    expect(await f.planOf(ISSUE)).toMatchObject({ ...held, job: "fix" });

    await assign(f, "dev-b");
    await f.settle(3);
    expect(await runs()).toMatchObject([{ run: 1 }, { run: 2, job: "fix", owner: "dev-b" }]);
  });
});

/** 実装の回が、取ったまま知らせを絶って期限切れになる。その間に担当者が外れている */
async function expiredUnassigned(f: Factory): Promise<void> {
  await start(f, ISSUE);
  unassign(f, ISSUE);
  await f.advance(AI_DEADLINE_MS + MIN);
  await f.settle(3);
}

/** PR のレビューが付かないまま、外の番の期限を過ぎる。その間に担当者が外れている */
async function staleReviewUnassigned(f: Factory): Promise<void> {
  await implemented(f, ISSUE);
  unassign(f, ISSUE);
  await f.advance(OUTSIDE_DEADLINE_MS + MIN);
  await f.settle(3);
}

describe("出し直しと、レビューの起こし直し", () => {
  const cases = [
    { name: "期限切れの出し直し", job: "implement", until: expiredUnassigned },
    { name: "レビューの起こし直し", job: "rereview", until: staleReviewUnassigned },
  ];

  it.each(cases)("$name も、担当者が空なら待ち、入った人の回で始める", async ({ job, until }) => {
    const f = await Factory.create("live");
    await until(f);
    expect(await f.planOf(ISSUE)).toMatchObject({ ...held, job, slot: "implement" });
    expect(await runs()).toHaveLength(1);

    await assign(f, "dev-b");
    await f.settle(3);
    expect(await runs()).toMatchObject([{ run: 1 }, { run: 2, job, owner: "dev-b" }]);
  });

  it.each(cases)(
    "$name は、待つ間に枠をほかの Issue に譲り、担当者が入っても、枠が空くまで順番を待つ",
    async ({ job, until }) => {
      const f = await Factory.create("live");
      f.extraVars = { WIP_LIMIT_TOTAL: "1" };
      await until(f);
      const token = await start(f, OTHER);

      await assign(f, "dev-b");
      await f.settle(3);
      expect(await f.planOf(ISSUE)).toMatchObject({ turn: "waiting", job, ownerHold: null });
      expect(await runs()).toHaveLength(1);

      f.github.closed.add(OTHER);
      expect(await f.done(OTHER, 1, "failed", token)).toBe(200);
      await f.settle();
      expect(await runs()).toMatchObject([{ run: 1 }, { run: 2, job, owner: "dev-b" }]);
    },
  );

  it("担当者がいれば、枠が埋まっていても、今までどおりすぐに出し直す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_TOTAL: "1" };
    f.github.issueAssignees.set(ISSUE, ["dev-b"]);
    await start(f, ISSUE);
    await f.advance(AI_DEADLINE_MS + MIN);
    await f.settle(3);
    expect(await runs()).toMatchObject([{ run: 1 }, { run: 2, job: "implement", owner: "dev-b" }]);
  });

  it("待つ間は着手の待ちにし、作業中の印を外す", async () => {
    const f = await Factory.create("live");
    await expiredUnassigned(f);
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "implement-wait" });
    expect(f.github.labelsOf(ISSUE)).not.toContain("state:working");
  });
});

describe("担当者を待つ Issue と、ほかの Issue", () => {
  it("先に待っていても、枠を取らない", async () => {
    const f = await open(["next:implement"]);
    f.extraVars = { WIP_LIMIT_TOTAL: "1" };
    await f.stub.planSweep([ISSUE]);
    await f.settle(3);
    f.github.labels.set(OTHER, new Set(["next:implement"]));
    await f.stub.planSweep([OTHER]);
    await f.settle(3);
    expect(await f.planOf(ISSUE)).toMatchObject(held);
    expect(await f.planOf(OTHER)).toMatchObject({ turn: "ai" });
    expect(fires(f, OTHER)).toHaveLength(1);
  });
});
