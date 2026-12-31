/**
 * 担当者でない人が実装の札を付けたら、Issue の担当者をその人に替える。受け口からオーケストレーター・写しの受け手まで流す。
 * ログイン名はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GITHUB_SYNC_MAX_ATTEMPTS } from "../../src/dispatch/core/dispatch.ts";
import { sendActions } from "../../src/dispatch/dispatch.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { start } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

const ISSUE = 74201;
const OTHER = 74202;
const ASSIGNEES = `/repos/owner/repo/issues/${ISSUE}/assignees`;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const event = (
  f: Factory,
  action: string,
  sender: string,
  { label, assignee }: { label?: string; assignee?: string } = {},
) => ({
  event: "issues",
  payload: {
    action,
    issue: {
      number: ISSUE,
      updated_at: new Date(f.now).toISOString(),
      labels: f.github.labelsOf(ISSUE).map((name) => ({ name })),
      assignees: (f.github.issueAssignees.get(ISSUE) ?? []).map((login) => ({ login })),
      user: { login: "dev-z" },
    },
    ...(label === undefined ? {} : { label: { name: label } }),
    ...(assignee === undefined ? {} : { assignee: { login: assignee } }),
    sender: { login: sender },
  },
});

async function open(assignees: string[], mode: Mode = "live"): Promise<Factory> {
  const f = await Factory.create(mode);
  f.github.labels.set(ISSUE, new Set());
  f.github.issueAssignees.set(ISSUE, assignees);
  return f;
}

async function mark(f: Factory, sender: string, label = "next:implement"): Promise<void> {
  f.github.addLabel(ISSUE, label);
  await f.webhook(event(f, "labeled", sender, { label }));
}

/** 仕組みが担当者に入れた Issue */
async function openPlaced(assignees: string[], mode: Mode = "live"): Promise<Factory> {
  const f = await open(assignees, mode);
  for (const name of assignees) await f.stub.placeAssignee(ISSUE, name);
  return f;
}

/** 担当者を付けた・外した出来事だけを届ける */
const changed = (
  f: Factory,
  { action, who, by }: { action: "assigned" | "unassigned"; who: string; by: string },
) => f.webhook(event(f, action, by, { assignee: who }));

const runOwners = () => rows("SELECT run, owner FROM runs WHERE issue = ? ORDER BY run", ISSUE);

const assigneesOf = (f: Factory) => f.github.issueAssignees.get(ISSUE);
const assignWrites = (f: Factory) =>
  f.github.writes.filter((w) => w.path === ASSIGNEES).map((w) => w.method);

/** 担当者を書かず、その担当者の回で起動した */
async function keptAs(f: Factory, owner: string): Promise<void> {
  expect(assigneesOf(f)).toEqual([owner]);
  expect(assignWrites(f)).toEqual([]);
  expect(await runOwners()).toEqual([{ run: 1, owner }]);
}

describe("着手の札を付けた人に担当者を替える", () => {
  it("仕組みが入れた担当者は、外して付けた人にする。戻ってきた出来事では書かない", async () => {
    const f = await openPlaced(["dev-d", "dev-e"]);
    await mark(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(assignWrites(f), "付けてから外す").toEqual(["POST", "DELETE"]);
    // 頼みは D1 に残す文を持たないので、D1 に書けなかったことにしない
    expect(await f.stub.d1Status()).toMatchObject({ failing: false, pending: 0 });

    await changed(f, { action: "assigned", who: "dev-a", by: "dev-token" });
    await changed(f, { action: "unassigned", who: "dev-d", by: "dev-token" });
    await f.settle();
    expect(assignWrites(f)).toHaveLength(2);
  });

  it("担当者がいなければ、付けた人を担当者にする。整えの札では入れない", async () => {
    const f = await open([]);
    await mark(f, "dev-b", "next:refine");
    await f.pump();
    expect(assignWrites(f)).toEqual([]);
    await mark(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(assignWrites(f)).toEqual(["POST"]);
  });

  it("整えの札を付けただけでは、仕組みが入れた担当者も替えない", async () => {
    const f = await openPlaced(["dev-d"]);
    await mark(f, "dev-a", "next:refine");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-d"]);
    expect(assignWrites(f)).toEqual([]);
  });

  it("人が入れた担当者がいれば、別の人が付けても替えず、その担当者の回で起動する", async () => {
    const f = await open(["dev-d"]);
    await mark(f, "dev-a");
    await f.settle();
    await keptAs(f, "dev-d");
  });

  it("替わった後の起動は、付けた人の回で始まる", async () => {
    const f = await openPlaced(["dev-z"]);
    await mark(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    // 付けた・外したの順が入れ替わって届いても、付けた人を持ち主にする
    const both = event(f, "assigned", "dev-token", { assignee: "dev-a" });
    both.payload.issue.assignees = [{ login: "dev-z" }, { login: "dev-a" }];
    await changed(f, { action: "unassigned", who: "dev-z", by: "dev-token" });
    await f.webhook(both);
    await f.settle();
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-a" }]);
  });
});

describe("付け替えの書き込みを待つ", () => {
  /** 札の見直しが、付け替えの書き込みより先に走る（写しのキューは、見直しより長くためてから届くことがある） */
  async function reviewedFirst(ready: (f: Factory) => void = () => {}): Promise<Factory> {
    const f = await openPlaced(["dev-z"]);
    ready(f);
    await mark(f, "dev-a");
    await f.advance(3_500);
    expect(await f.planOf(ISSUE), "見直しは済んでいる").toMatchObject({
      turn: "waiting",
      ownerHold: "handoff",
    });
    expect(await runOwners(), "書き終えるまで始めない").toEqual([]);
    return f;
  }

  it("見直しが先に走っても、最初の回は付けた人のもので始まる", async () => {
    const f = await reviewedFirst();
    await f.settle();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-a" }]);
  });

  it("書き込みの出来事が、書き終えた知らせより先に届いても、期限を待たずに始まる", async () => {
    const f = await reviewedFirst();
    f.github.issueAssignees.set(ISSUE, ["dev-z", "dev-a"]);
    await f.stub.placeAssignee(ISSUE, "dev-a");
    await changed(f, { action: "assigned", who: "dev-a", by: "dev-token" });
    await f.settle(5);
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-a" }]);
  });

  it("担当者にできない人なら、分かったところで、前の担当者の回で始まる", async () => {
    const f = await reviewedFirst((x) => x.github.unassignable.add("dev-a"));
    await f.settle(5);
    expect(assigneesOf(f)).toEqual(["dev-z"]);
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-z" }]);
  });

  it("前の人の頼みが終わっても、後の人への付け替えは待ち続ける", async () => {
    const f = await reviewedFirst();
    await mark(f, "dev-b");
    await f.stub.assignSettled(ISSUE, { login: "dev-a", live: null });
    await f.advance(3_500);
    expect(await runOwners()).toEqual([]);
    expect((await f.planOf(ISSUE))?.turn).toBe("waiting");
    await f.settle();
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-b" }]);
  });

  it("書き終えた知らせが届かなければ、受け直して知らせる。担当者は書き直さない", async () => {
    const f = await reviewedFirst();
    f.failAssignSettled = 1;
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(f.statusQueue).toHaveLength(1);
    await f.advance(MIN);
    await f.settle();
    expect(assignWrites(f)).toEqual(["POST", "DELETE"]);
    expect(f.statusQueue).toEqual([]);
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-a" }]);
  });

  it("書けないままなら、5 分で今の担当者の回で始める", async () => {
    const f = await reviewedFirst();
    await f.advance(4 * MIN);
    expect((await f.planOf(ISSUE))?.turn).toBe("waiting");
    await f.advance(MIN);
    expect((await f.planOf(ISSUE))?.turn).toBe("ai");
    expect(await f.stub.issueOwners(ISSUE)).toMatchObject({ runOwner: "dev-z" });
  });
});

describe("付け替えの頼みが、5 分を過ぎて届く", () => {
  it("回がもう動いていれば、書かずに捨て、回の持ち主と担当者をそろえたままにする", async () => {
    const f = await openPlaced(["dev-z"]);
    await mark(f, "dev-a");
    await f.advance(5 * MIN);
    expect(await f.planOf(ISSUE)).toMatchObject({ turn: "ai" });
    await f.settle();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
    expect(assignWrites(f)).toEqual([]);
    expect(f.statusQueue).toEqual([]);
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-z" }]);
  });

  it("付けた後に外せないまま、付けた人の回が動いていれば、前の担当者を外し終える", async () => {
    const f = await openPlaced(["dev-z"]);
    f.github.failUnassign = 4;
    await mark(f, "dev-a");
    await f.pump();
    await changed(f, { action: "assigned", who: "dev-a", by: "dev-token" });
    for (let i = 0; i < 10; i++) await f.advance(MIN).then(() => f.pump());
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-a" }]);
    expect(f.github.failUnassign).toBe(0);
    expect(assigneesOf(f)).toEqual(["dev-a"]);
  });

  it("枠が無くて回が動いていなければ、今までどおり付け替える", async () => {
    const f = await openPlaced(["dev-z"]);
    f.extraVars = { WIP_LIMIT_TOTAL: "1" };
    await start(f, OTHER);
    await mark(f, "dev-a");
    await f.advance(5 * MIN);
    expect(await f.planOf(ISSUE)).toMatchObject({ turn: "waiting" });
    await f.settle();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(assignWrites(f)).toEqual(["POST", "DELETE"]);
  });
});

describe("人が明示的に入れた担当者", () => {
  it("担当者の出来事は台帳に覚えるだけで、見直しを始めない", async () => {
    const f = await open(["dev-d"]);
    expect((await changed(f, { action: "assigned", who: "dev-d", by: "dev-x" })).status).toBe(200);
    expect(await f.stub.issueOwners(ISSUE)).toMatchObject({ runOwner: "dev-d" });
    await f.settle();
    expect(await f.planOf(ISSUE)).toBeUndefined();
  });

  it("仕組みが人のアカウントで入れた担当者は、明示的と読まない。人が外して入れ直すと、明示的になる", async () => {
    const f = await openPlaced(["dev-d"]);
    await changed(f, { action: "assigned", who: "dev-d", by: "dev-token" });
    expect((await f.stub.issueOwners(ISSUE)).placed).toMatchObject([{ login: "dev-d" }]);

    await f.advance(MIN);
    f.github.issueAssignees.set(ISSUE, []);
    await changed(f, { action: "unassigned", who: "dev-d", by: "dev-x" });
    f.github.issueAssignees.set(ISSUE, ["dev-d"]);
    await changed(f, { action: "assigned", who: "dev-d", by: "dev-x" });
    await mark(f, "dev-a");
    await f.settle();
    await keptAs(f, "dev-d");
  });

  it("頼んだ後に人が同じ担当者を入れ直していたら、書かない", async () => {
    const f = await openPlaced(["dev-d"]);
    await mark(f, "dev-a");
    await f.advance(4 * MIN);
    await changed(f, { action: "assigned", who: "dev-d", by: "dev-x" });
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-d"]);
    expect(assignWrites(f)).toEqual([]);
  });
});

describe("担当者を替えない・書き直すとき", () => {
  it("担当者の人・bot が付けた札と、札でないラベルでは替えない", async () => {
    const f = await open(["dev-d", "dev-e"]);
    await mark(f, "dev-e");
    await mark(f, "helper[bot]");
    await mark(f, "dev-a", "priority:p2");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-d", "dev-e"]);
    expect(assignWrites(f)).toEqual([]);
  });

  it("担当者にできない人なら、前の担当者を残し、受け直さない。回の持ち主も前の担当者にする", async () => {
    const f = await openPlaced(["dev-d"]);
    f.github.unassignable.add("dev-a");
    await mark(f, "dev-a");
    await f.settle();
    expect(assigneesOf(f)).toEqual(["dev-d"]);
    expect(assignWrites(f)).toEqual(["POST"]);
    expect(f.statusQueue).toEqual([]);
    expect(await runOwners()).toEqual([{ run: 1, owner: "dev-d" }]);
    // できなかった人の控えは残さない
    expect((await f.stub.issueOwners(ISSUE)).placed).toMatchObject([{ login: "dev-d" }]);
  });

  it("付けた後に外せなければ、受け直して外す", async () => {
    const f = await openPlaced(["dev-d"]);
    f.github.failUnassign = 1;
    await mark(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-d", "dev-a"]);
    await f.advance(MIN);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(assignWrites(f)).toEqual(["POST", "DELETE", "DELETE"]);
  });

  it("続けて別の人が付けたら、後の人にする", async () => {
    const f = await openPlaced(["dev-d"]);
    await mark(f, "dev-a");
    await mark(f, "dev-b");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-b"]);
  });

  it("書き終える前に元の担当者が札を付け直したら、元の担当者のままにする", async () => {
    const f = await openPlaced(["dev-d"]);
    f.github.failAssignees = 1;
    await mark(f, "dev-a");
    await f.pump();
    expect(await f.stub.issueOwners(ISSUE)).toMatchObject({ marker: "dev-a" });
    await mark(f, "dev-d");
    expect(await f.stub.issueOwners(ISSUE)).toMatchObject({ marker: "dev-d" });
    await f.advance(MIN);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-d"]);
    expect(assignWrites(f), "失敗した 1 回だけ").toEqual(["POST"]);
  });

  it("書く前に人が担当者を替えていたら書かず、その出来事が届く前でも、人が入れた担当者の回で始める", async () => {
    const f = await openPlaced(["dev-d"]);
    await mark(f, "dev-a");
    f.github.issueAssignees.set(ISSUE, ["dev-x"]);
    await f.settle();
    await keptAs(f, "dev-x");
  });

  it.each([
    ["503", false],
    ["答えの無い時間切れ", true],
  ])(
    "%s のままあきらめたら、控えを消す。すぐ後に人が同じ人を入れると、明示的と読む",
    async (_name, timeOut) => {
      const f = await openPlaced(["dev-d"]);
      f.github.assigneesTimeOut = timeOut;
      f.github.failAssignees = GITHUB_SYNC_MAX_ATTEMPTS;
      await mark(f, "dev-a");
      await f.pump();
      expect((await f.stub.issueOwners(ISSUE)).placed, "受け直す間は残す").toHaveLength(2);
      while (f.statusQueue.length > 0) {
        await f.advance(MIN);
        await f.pump();
      }
      expect(f.statusQueue).toEqual([]);
      expect((await f.stub.issueOwners(ISSUE)).placed).toMatchObject([{ login: "dev-d" }]);

      await f.advance(1_000);
      f.github.issueAssignees.set(ISSUE, ["dev-a"]);
      await changed(f, { action: "assigned", who: "dev-a", by: "dev-x" });
      await mark(f, "dev-b");
      await f.pump();
      expect(assigneesOf(f)).toEqual(["dev-a"]);
    },
  );

  it("書けなかった後に人が替えていて書かずに終えても、入らなかった人の控えを消す", async () => {
    const f = await openPlaced(["dev-d"]);
    f.github.failAssignees = 1;
    await mark(f, "dev-a");
    await f.pump();
    f.github.issueAssignees.set(ISSUE, ["dev-x"]);
    await f.advance(MIN);
    await f.pump();
    expect(assignWrites(f)).toEqual(["POST"]);
    expect((await f.stub.issueOwners(ISSUE)).placed).toMatchObject([{ login: "dev-d" }]);
  });

  it("shadow・stop のときは書かない。動かしている間に積んだ頼みも、書く前に捨てる", async () => {
    for (const mode of ["shadow", "paused"] as const) {
      const f = await openPlaced(["dev-d"], mode);
      await mark(f, "dev-a");
      expect(f.statusQueue).toEqual([]);

      f.mode = "live";
      await mark(f, "dev-a");
      expect(f.statusQueue).toHaveLength(1);
      f.mode = mode;
      await f.pump();
      expect(assigneesOf(f)).toEqual(["dev-d"]);
    }
  });

  it("オーケストレーターが人のアカウントで付けた札では替えない。後で人が付け直した札では替える", async () => {
    const f = await openPlaced(["dev-d"]);
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec("INSERT INTO labels (issue, seq) VALUES (?, 1)", ISSUE);
    });
    const sync = { issue: ISSUE, add: ["next:implement" as const], remove: [], seq: 1 };
    expect(await f.stub.beginLabel(sync)).toEqual({ go: true });
    await mark(f, "dev-token");
    await f.pump();
    expect(assignWrites(f)).toEqual([]);

    await f.advance(4 * MIN);
    await mark(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
  });

  it("オーケストレーターは、頼みを写しのキューに送る", async () => {
    const sent: unknown[] = [];
    const queue = {
      sendBatch: (batch: Iterable<{ body: unknown }>) => {
        for (const m of batch) sent.push(m.body);
        return Promise.resolve();
      },
    };
    const action = { type: "assign", issue: ISSUE, login: "dev-a", at: 1_000 } as const;
    await sendActions({ GITHUB_SYNC_QUEUE: queue } as unknown as Env, [action]);
    expect(sent).toEqual([{ kind: "assign", issue: ISSUE, login: "dev-a", at: 1_000 }]);
  });
});
