/**
 * 担当者でない人が着手の札を付けたら、Issue の担当者をその人に替える。受け口からオーケストレーター・写しの受け手まで流す。
 * ログイン名はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sendActions } from "../../src/dispatch/dispatch.ts";
import { clearRecords, Factory, MIN, type Mode } from "./support/factory.ts";

const ISSUE = 74201;
const ASSIGNEES = `/repos/owner/repo/issues/${ISSUE}/assignees`;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const event = (f: Factory, action: string, sender: string, label?: string) => ({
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
  await f.webhook(event(f, "labeled", sender, label));
}

const assigneesOf = (f: Factory) => f.github.issueAssignees.get(ISSUE);
const assignWrites = (f: Factory) =>
  f.github.writes.filter((w) => w.path === ASSIGNEES).map((w) => w.method);

describe("着手の札を付けた人に担当者を替える", () => {
  it("担当者でない人が付けたら、前の担当者を外してその人にする。戻ってきた出来事では書かない", async () => {
    const f = await open(["dev-d", "dev-e"]);
    await mark(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(assignWrites(f), "付けてから外す").toEqual(["POST", "DELETE"]);
    // 頼みは D1 に残す文を持たないので、D1 に書けなかったことにしない
    expect(await f.stub.d1Status()).toMatchObject({ failing: false, pending: 0 });

    await f.webhook(event(f, "assigned", "dev-token"));
    await f.webhook(event(f, "unassigned", "dev-token"));
    await f.settle();
    expect(assignWrites(f)).toHaveLength(2);
  });

  it("担当者がいなければ、付けた人を担当者にする。整えの札でも同じ", async () => {
    const f = await open([]);
    await mark(f, "dev-a", "next:refine");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(assignWrites(f)).toEqual(["POST"]);
  });

  it("担当者の人・bot が付けた札と、札でないラベルでは替えない", async () => {
    const f = await open(["dev-d", "dev-e"]);
    await mark(f, "dev-e");
    await mark(f, "helper[bot]");
    await mark(f, "dev-a", "priority:p2");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-d", "dev-e"]);
    expect(assignWrites(f)).toEqual([]);
  });

  it("担当者にできない人なら、前の担当者を残し、受け直さない", async () => {
    const f = await open(["dev-d"]);
    f.github.unassignable.add("dev-a");
    await mark(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-d"]);
    expect(assignWrites(f)).toEqual(["POST"]);
    expect(f.statusQueue).toEqual([]);
  });

  it("付けた後に外せなければ、受け直して外す", async () => {
    const f = await open(["dev-d"]);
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
    const f = await open(["dev-d"]);
    await mark(f, "dev-a");
    await mark(f, "dev-b", "next:refine");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-b"]);
  });

  it("書き終える前に元の担当者が札を付け直したら、元の担当者のままにする", async () => {
    const f = await open(["dev-d"]);
    f.github.failAssignees = 1;
    await mark(f, "dev-a");
    await f.pump();
    expect(await f.stub.issueOwners(ISSUE)).toMatchObject({ marker: "dev-a" });
    await mark(f, "dev-d", "next:refine");
    expect(await f.stub.issueOwners(ISSUE)).toMatchObject({ marker: "dev-d" });
    await f.advance(MIN);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-d"]);
    expect(assignWrites(f), "失敗した 1 回だけ").toEqual(["POST"]);
  });

  it("書く前に人が担当者を替えていたら、書かない", async () => {
    const f = await open(["dev-d"]);
    await mark(f, "dev-a");
    f.github.issueAssignees.set(ISSUE, ["dev-x"]);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-x"]);
  });

  it("shadow モード・止めるのときは書かない。動かしている間に積んだ頼みも、書く前に捨てる", async () => {
    for (const mode of ["shadow", "paused"] as const) {
      const f = await open(["dev-d"], mode);
      await mark(f, "dev-a");
      expect(f.statusQueue).toEqual([]);

      f.mode = "live";
      await mark(f, "dev-a", "next:refine");
      expect(f.statusQueue).toHaveLength(1);
      f.mode = mode;
      await f.pump();
      expect(assigneesOf(f)).toEqual(["dev-d"]);
    }
  });

  it("オーケストレーターが人のアカウントで付けた札では替えない。後で人が付け直した札では替える", async () => {
    const f = await open(["dev-d"]);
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
    const action = { type: "assign", issue: ISSUE, login: "dev-a", from: ["dev-d"] } as const;
    await sendActions({ GITHUB_SYNC_QUEUE: queue } as unknown as Env, [
      { ...action, from: [...action.from] },
    ]);
    expect(sent).toEqual([{ kind: "assign", issue: ISSUE, login: "dev-a", from: ["dev-d"] }]);
  });
});
