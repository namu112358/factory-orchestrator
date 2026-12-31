/**
 * 答え待ちを、人の答えのコメントで解く（Issue #615）。受け口 → オーケストレーター → 見直し → ラベルの写し、を端から端まで流す。
 * 籍を非公開にした内の人の答えは、書き込みの権限を偽の GitHub に聞いて数える（Issue #782）。ログイン名はどれも作り物
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { policyComment } from "../../src/dispatch/core/policy-comment.ts";
import { PERMISSION_CACHE_MS } from "../../src/flow/core/rules.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { GO, label, start } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const QUESTION = 500;

const APPROVAL = {
  id: "7b0f1f0a-6c1d-4a53-9d0a-0a4b5c6d7e8f",
  issue: 9702,
  text: "### 変えてよいこと\n\n案",
  approved_by: "someone",
  approved_at: 0,
  expires_at: 1,
};

type Comment = {
  id: number;
  login?: string;
  type?: string;
  association?: string;
  body?: string;
};

/** Issue の作成者は someone（support/inputs.ts の issueLabel と同じ）。配送の ID を返す */
async function comment(f: Factory, issue: number, c: Comment): Promise<string> {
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
  expect(r.status).toBe(200);
  return r.delivery;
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

    await comment(f, 9701, { id: QUESTION + 10 });
    await f.settle();
    expect(f.github.labelsOf(9701)).not.toContain("state:needs-answer");
    expect(await f.planOf(9701)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
    await claimNext(f, 9701, 2);
  });

  it("自動コメントの印・Bot・権限の無い人・問いより前のコメントでは、ラベルも回も変わらない", async () => {
    const f = await Factory.create("live");
    await block(f, 9702, 1, await start(f, 9702));
    const writes = f.github.writes.length;
    const ignored: Comment[] = [
      { id: QUESTION + 10, body: "<!-- routines-metrics:questions run=1 -->\n問い" },
      { id: QUESTION + 11, login: "helper-bot", type: "Bot", association: "OWNER" },
      { id: QUESTION + 12, login: "stranger", association: "CONTRIBUTOR" },
      { id: QUESTION + 13, body: "<!-- routines-metrics:policy-proposal issue=9702 -->\n案" },
      { id: QUESTION + 14, body: policyComment(APPROVAL) },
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

/** 偽の GitHub に、書き手の権限を聞いた回数 */
const asked = (f: Factory, login: string) =>
  f.github.calls.filter(
    (c) =>
      c.method === "GET" && c.path.toLowerCase().endsWith(`/collaborators/${login}/permission`),
  ).length;

/** 答えのコメントの出来事の行の、捨てた理由と、権限を聞いた結果 */
async function recorded(f: Factory, issue: number, c: Comment) {
  const delivery = await comment(f, issue, c);
  const [row] = await rows<{ ignored: string | null; permission_check: string | null }>(
    "SELECT ignored, permission_check FROM github_events WHERE delivery_id = ?",
    delivery,
  );
  return row ?? null;
}

/** 答え待ちが解け、同じ仕事の回 2 を起こした */
async function expectAnswered(f: Factory, issue: number): Promise<void> {
  await f.settle();
  expect(f.github.labelsOf(issue)).not.toContain("state:needs-answer");
  expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 2 });
  expect(f.fire.fired).toBe(2);
}

/** 答え待ちのまま */
async function expectWaiting(f: Factory, issue: number): Promise<void> {
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "human-wait", wait: "answer" });
  expect(f.github.labelsOf(issue)).toContain("state:needs-answer");
  expect(f.fire.fired).toBe(1);
}

describe("author_association で数えなかった答えの書き手に、書き込みの権限を聞く（Issue #782）", () => {
  for (const association of ["CONTRIBUTOR", "NONE"]) {
    it(`${association} でも、書き込みの権限のある人の答えは数え、答え待ちを解く`, async () => {
      const f = await Factory.create("live");
      const issue = association === "NONE" ? 9721 : 9722;
      await block(f, issue, 1, await start(f, issue));
      f.github.permissions.set("hidden-member", "write");

      const row = await recorded(f, issue, {
        id: QUESTION + 10,
        login: "Hidden-Member",
        association,
      });

      expect(row).toEqual({ ignored: null, permission_check: "write" });
      await expectAnswered(f, issue);
      expect(asked(f, "hidden-member"), "見直しは覚えを使い、聞き直さない").toBe(1);
    });
  }

  it("書き込みの権限の無い人の答えは数えず、no-permission が D1 に残る", async () => {
    const f = await Factory.create("live");
    await block(f, 9723, 1, await start(f, 9723));
    f.github.permissions.set("triager", "triage");

    const stranger = await recorded(f, 9723, { id: QUESTION + 10, login: "stranger" });
    const triager = await recorded(f, 9723, {
      id: QUESTION + 11,
      login: "triager",
      association: "CONTRIBUTOR",
    });

    for (const row of [stranger, triager]) {
      expect(row).toEqual({ ignored: "no-permission", permission_check: "denied" });
    }
    await expectWaiting(f, 9723);
  });

  it("作成者・内の人に見える人、答え待ちでない Issue へのコメントには聞かない", async () => {
    const f = await Factory.create("live");
    await block(f, 9724, 1, await start(f, 9724));
    await recorded(f, 9724, { id: QUESTION + 10, login: "member", association: "MEMBER" });
    expect(asked(f, "member")).toBe(0);
    await expectAnswered(f, 9724);

    const quiet = await Factory.create("live");
    await start(quiet, 9725);
    const row = await recorded(quiet, 9725, { id: QUESTION + 10, login: "stranger" });
    expect(row, "読まれない出来事は D1 に書かない").toBeNull();
    expect(asked(quiet, "stranger")).toBe(0);
  });

  it("同じ人について、決めた時間のうちは GitHub に 1 回しか聞かない（過ぎたら聞き直す）", async () => {
    const f = await Factory.create("live");
    await block(f, 9726, 1, await start(f, 9726));

    for (let i = 0; i < 3; i++) {
      const row = await recorded(f, 9726, { id: QUESTION + 10 + i, login: "stranger" });
      expect(row).toEqual({ ignored: "no-permission", permission_check: "denied" });
    }
    expect(asked(f, "stranger")).toBe(1);

    f.github.permissions.set("stranger", "write");
    await f.advance(PERMISSION_CACHE_MS - 2 * MIN);
    await recorded(f, 9726, { id: QUESTION + 20, login: "stranger" });
    expect(asked(f, "stranger")).toBe(1);
    await expectWaiting(f, 9726);

    await f.advance(2 * MIN);
    const late = await recorded(f, 9726, { id: QUESTION + 30, login: "stranger" });
    expect(asked(f, "stranger")).toBe(2);
    expect(late).toEqual({ ignored: null, permission_check: "write" });
    await expectAnswered(f, 9726);
  });

  for (const status of [403, 502]) {
    it(`聞けなかった（${status}）答えは数えず、聞けなかった印を残し、オーケストレーターが見直しで聞き直す`, async () => {
      const f = await Factory.create("live");
      await block(f, 9727, 1, await start(f, 9727));
      f.github.permissions.set("hidden-member", "write");
      f.github.failNext = { count: 1, status };

      const row = await recorded(f, 9727, { id: QUESTION + 10, login: "hidden-member" });

      expect(row).toEqual({ ignored: "no-permission", permission_check: "unverified" });
      await expectAnswered(f, 9727);
      expect(asked(f, "hidden-member")).toBe(2);
    });
  }

  it("聞けないままなら答え待ちのままにし、毎時の突き合わせの見直しで聞き直す", async () => {
    const f = await Factory.create("live");
    await block(f, 9728, 1, await start(f, 9728));
    f.github.permissions.set("hidden-member", "write");
    f.github.permissionFailures.set("hidden-member", 403);

    const row = await recorded(f, 9728, { id: QUESTION + 10, login: "hidden-member" });

    expect(row).toEqual({ ignored: "no-permission", permission_check: "unverified" });
    await expectWaiting(f, 9728);
    const tries = asked(f, "hidden-member");
    expect(tries, "受け口とオーケストレーターの見直しが聞いた").toBe(2);

    f.github.permissionFailures.delete("hidden-member");
    await f.advance(60 * MIN);
    await f.cron();
    await expectAnswered(f, 9728);
    expect(asked(f, "hidden-member")).toBe(tries + 1);
  });

  it("権限の無い人と分かった答えは、聞き直さずに捨てる", async () => {
    const f = await Factory.create("live");
    await block(f, 9729, 1, await start(f, 9729));
    f.github.failNext = { count: 1, status: 403 };

    await recorded(f, 9729, { id: QUESTION + 10, login: "stranger" });
    await expectWaiting(f, 9729);
    expect(asked(f, "stranger")).toBe(2);

    await f.advance(PERMISSION_CACHE_MS + MIN);
    await f.cron();
    await expectWaiting(f, 9729);
    expect(asked(f, "stranger")).toBe(2);
  });

  it("GitHub が答えを返さないときは、時間切れで聞けなかったとして残し、オーケストレーターが見直しで聞き直す", async () => {
    const f = await Factory.create("live");
    await block(f, 9730, 1, await start(f, 9730));
    f.github.permissions.set("hidden-member", "write");
    f.permissionTimeoutMs = 50;
    f.github.hangNext = 1;

    const row = await recorded(f, 9730, { id: QUESTION + 10, login: "hidden-member" });

    expect(row).toEqual({ ignored: "no-permission", permission_check: "unverified" });
    await expectAnswered(f, 9730);
  });
});
