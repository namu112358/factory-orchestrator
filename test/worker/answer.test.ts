/**
 * 答え待ちを、人の答えのコメントで解く（Issue #615）。受け口 → 指揮 → 見直し → ラベルの写し、を端から端まで流す
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRecords, Factory } from "./support/factory.ts";
import { GO, label, start } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const QUESTION = 500;

type Comment = {
  id: number;
  login?: string;
  type?: string;
  association?: string;
  body?: string;
};

/** Issue の作成者は someone（support/factory.ts の issueLabel と同じ） */
async function comment(f: Factory, issue: number, c: Comment): Promise<number> {
  const login = c.login ?? "someone";
  const at = new Date(f.now).toISOString();
  const r = await f.webhook({
    event: "issue_comment",
    payload: {
      action: "created",
      issue: {
        number: issue,
        updated_at: at,
        user: { login: "someone" },
        assignees: [],
        labels: f.github.labelsOf(issue).map((name) => ({ name })),
      },
      comment: {
        id: c.id,
        created_at: at,
        user: { login, type: c.type ?? "User" },
        author_association: c.association ?? "NONE",
        body: c.body ?? "答えです",
      },
      sender: { login },
    },
  });
  return r.status;
}

/** 回を取って blocked で終え、答え待ちにする（問いのコメントの番号を渡す） */
async function block(f: Factory, issue: number, run: number, token: string): Promise<void> {
  expect(await f.done(issue, run, "blocked", token, { comment_id: QUESTION + run })).toBe(200);
  await f.settle();
}

async function claimNext(f: Factory, issue: number, run: number): Promise<string> {
  const claim = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(claim).toMatchObject({ claimed: true, job: "implement" });
  await f.settle();
  return claim.token as string;
}

describe("答え待ちを人のコメントで解く", () => {
  it("問いより後の答えのコメントで、state:needs-answer を外し、同じ仕事の回を起こす", async () => {
    const f = await Factory.create("live");
    await block(f, 9701, 1, await start(f, 9701));
    expect(await f.planOf(9701)).toMatchObject({ phase: "human-wait", wait: "answer" });
    expect(f.github.labelsOf(9701)).toContain("state:needs-answer");

    expect(await comment(f, 9701, { id: QUESTION + 10 })).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(9701)).not.toContain("state:needs-answer");
    expect(await f.planOf(9701)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
    await claimNext(f, 9701, 2);
  });

  it("係の印・Bot・権限の無い人・問いより前のコメントでは、ラベルも回も変わらない", async () => {
    const f = await Factory.create("live");
    await block(f, 9702, 1, await start(f, 9702));
    const writes = f.github.writes.length;
    const ignored: Comment[] = [
      { id: QUESTION + 10, body: "<!-- routines-metrics:questions run=1 -->\n問い" },
      { id: QUESTION + 11, login: "helper-bot", type: "Bot", association: "OWNER" },
      { id: QUESTION + 12, login: "stranger", association: "CONTRIBUTOR" },
      { id: QUESTION - 1 },
    ];
    for (const c of ignored) {
      await comment(f, 9702, c);
      await f.settle();
    }
    expect(await f.planOf(9702)).toMatchObject({ phase: "human-wait", wait: "answer" });
    expect(f.github.labelsOf(9702)).toContain("state:needs-answer");
    expect(f.github.writes.length, "何も書かない").toBe(writes);
    expect(f.fire.fired).toBe(1);
  });

  it("人が state:needs-answer を外す非常口は、今までどおり効く", async () => {
    const f = await Factory.create("live");
    await block(f, 9703, 1, await start(f, 9703));
    await label(f, 9703, GO);
    await f.settle();
    expect(await f.planOf(9703)).toMatchObject({ turn: "ai", run: 2 });
  });
});

describe("同じ仕事が 3 回続けて blocked", () => {
  it("3 回めは state:needs-answer でなく state:needs-help にして、Slack の人の番に入る", async () => {
    const f = await Factory.create("live");
    await block(f, 9711, 1, await start(f, 9711));
    for (const run of [2, 3]) {
      await comment(f, 9711, { id: QUESTION + run * 10 });
      await f.settle();
      await block(f, 9711, run, await claimNext(f, 9711, run));
    }
    expect(await f.planOf(9711)).toMatchObject({ phase: "human-wait", wait: "answer-loop" });
    expect(f.github.labelsOf(9711)).toContain("state:needs-help");
    expect(f.github.labelsOf(9711)).not.toContain("state:needs-answer");
    expect(await f.stub.humanEntries()).toContainEqual(
      expect.objectContaining({ issue: 9711, reason: "help" }),
    );

    await comment(f, 9711, { id: QUESTION + 99 });
    await f.settle();
    expect(await f.planOf(9711), "助けの人待ちはコメントで解かない").toMatchObject({
      wait: "answer-loop",
    });
    expect(f.fire.fired).toBe(3);
  });

  it("間に blocked 以外の終わり方が挟まれば数え直す", async () => {
    const f = await Factory.create("live");
    await block(f, 9712, 1, await start(f, 9712));
    await comment(f, 9712, { id: QUESTION + 20 });
    await f.settle();
    expect(await f.done(9712, 2, "failed", await claimNext(f, 9712, 2))).toBe(200);
    await f.settle();
    expect(await f.planOf(9712)).toMatchObject({ wait: "routine-failed" });
    f.github.removeLabel(9712, "state:needs-help");
    await label(f, 9712, GO);
    await f.settle();
    await block(f, 9712, 3, await claimNext(f, 9712, 3));
    await comment(f, 9712, { id: QUESTION + 40 });
    await f.settle();
    await block(f, 9712, 4, await claimNext(f, 9712, 4));
    expect(await f.planOf(9712)).toMatchObject({ phase: "human-wait", wait: "answer" });
    expect(f.github.labelsOf(9712)).toContain("state:needs-answer");
    expect(f.github.labelsOf(9712)).not.toContain("state:needs-help");
  });
});
