/**
 * 担当者が決まるまで、AI の回を起動しない。受け口・毎時の突き合わせからオーケストレーター・写しの受け手・偽の /fire まで流す。
 * ログイン名はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { type People, peopleOf } from "../../src/flow/core/person.ts";
import { clearRecords, Factory, MIN, type Mode, rows } from "./support/factory.ts";
import { checks, fires, implemented, SHA } from "./support/plan-flow.ts";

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
    let late = true;
    await runInDurableObject(f.stub, (director: Director) => {
      const target = director as unknown as { githubFetch: typeof fetch };
      const read = f.github.fetch;
      target.githubFetch = async (input, init) => {
        const answer = await read(input, init);
        const url = input instanceof Request ? input.url : String(input);
        if (late && url.endsWith(`/issues/${ISSUE}`)) {
          late = false;
          vi.setSystemTime(f.now + 1_000);
          f.github.issueAssignees.set(ISSUE, ["dev-b"]);
          const { event: name, payload } = event(f, ISSUE, "assigned");
          const people = peopleOf(name, payload);
          expect(people).toMatchObject({ assignee: "dev-b" });
          await director.receive({
            deliveryId: "late",
            issue: ISSUE,
            event: null,
            people: { ...(people as People), at: f.now },
          });
        }
        return answer;
      };
    });
    await f.stub.planSweep([ISSUE]);
    await f.settle(3);
    expect(late).toBe(false);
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
