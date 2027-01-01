/**
 * 子の Issue が閉じたら、子がすべて閉じた親を閉じる。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。
 * 値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_BACKOFF_SECONDS } from "../../src/dispatch/core/dispatch.ts";
import { parentCloseComment, parentReopenComment } from "../../src/github/core/parent-issue.ts";
import { Factory } from "./support/factory.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const PARENT = 9700;

const closedIssue = (issue: number, extra: Record<string, unknown> = {}, action = "closed") => ({
  event: "issues",
  payload: {
    action,
    issue: {
      number: issue,
      state: action === "closed" ? "closed" : "open",
      labels: [],
      ...extra,
    },
    sender: { login: "someone" },
  },
});

/** 親と子（子はすべて閉じる）を置き、最後の子が閉じた Webhook を届ける */
async function closeLastChild(
  f: Factory,
  o: { labels?: string[]; body?: string; open?: number[] } = {},
): Promise<void> {
  f.github.labels.set(PARENT, new Set(o.labels ?? ["type:feat"]));
  f.github.bodies.set(PARENT, o.body ?? "- [x] 配る");
  for (const child of [9701, 9702]) {
    f.github.parents.set(child, PARENT);
    f.github.close(child);
  }
  for (const child of o.open ?? []) {
    f.github.parents.set(child, PARENT);
    f.github.labels.set(child, new Set());
  }
  const response = await f.webhook(closedIssue(9702));
  expect(response.status).toBe(200);
}

/** 同じ閉じた出来事が積む、前提を待っていた Issue の頼み（dependents.test.ts）は除く */
const asked = (f: Factory) => f.statusQueue.filter((m) => m.body.kind !== "dependents");

const parentWrites = (f: Factory) =>
  f.github.writes.filter(
    (c) => c.path.endsWith(`/issues/${PARENT}`) || c.path.includes(`/issues/${PARENT}/`),
  );

describe("子の Issue が閉じたときの親", () => {
  it("issues の closed で頼みを積み、子がすべて閉じた親にコメントしてから閉じる", async () => {
    const f = await Factory.create();
    await closeLastChild(f);
    expect(asked(f).map((m) => m.body)).toEqual([{ kind: "parent-issue", child: 9702 }]);

    await f.pump();
    expect(f.github.comments.get(PARENT)).toEqual([expect.stringContaining("#9702")]);
    expect(parentWrites(f)).toEqual([
      { method: "POST", path: `/repos/owner/repo/issues/${PARENT}/comments` },
      { method: "PATCH", path: `/repos/owner/repo/issues/${PARENT}` },
    ]);
    expect(f.github.closed.has(PARENT)).toBe(true);
  });

  it("分割で作っていない子が見送りで閉じても、今までどおり親を閉じる", async () => {
    const f = await Factory.create();
    f.github.closeInfo.set(9701, { reason: "not_planned", at: f.now });
    await closeLastChild(f);
    await f.pump();
    expect(f.github.closed.has(PARENT)).toBe(true);
  });

  it("同じ頼みを 2 回受けても、2 回めは親が閉じているので書かない", async () => {
    const f = await Factory.create();
    await closeLastChild(f);
    await f.webhook(closedIssue(9702));
    await f.pump();
    expect(f.github.comments.get(PARENT)).toHaveLength(1);
    expect(parentWrites(f)).toHaveLength(2);
  });

  it("parent_issue_url が null なら積まない。ほかの issues の動きでも積まない", async () => {
    const f = await Factory.create();
    await f.webhook(closedIssue(9711, { parent_issue_url: null }));
    await f.webhook(closedIssue(9712, {}, "opened"));
    await f.webhook({
      ...closedIssue(9713, {}, "labeled"),
      payload: {
        ...closedIssue(9713, {}, "labeled").payload,
        label: { name: "type:feat" },
      },
    });
    // 開いた Issue の空の担当者を確かめる頼みは、親の有無に関わらず積む
    expect(asked(f).map((m) => m.body)).toEqual([{ kind: "working-assignee", issue: 9712 }]);
  });

  it("parent_issue_url がある子の閉じでも積む", async () => {
    const f = await Factory.create();
    await f.webhook(
      closedIssue(9714, { parent_issue_url: "https://api.github.com/repos/owner/repo/issues/1" }),
    );
    expect(asked(f).map((m) => m.body)).toEqual([{ kind: "parent-issue", child: 9714 }]);
  });

  it("開いた子が残る・流れのラベルを持つ・未チェックの項目が残る親は閉じない", async () => {
    for (const o of [{ open: [9703] }, { labels: ["next:human"] }, { body: "  * [ ] 残り" }]) {
      await clearRecords();
      const f = await Factory.create();
      await closeLastChild(f, o);
      await f.pump();
      expect(parentWrites(f), JSON.stringify(o)).toEqual([]);
      expect(f.github.closed.has(PARENT)).toBe(false);
    }
  });

  it("親が無い（404）なら書かずに受け取る", async () => {
    const f = await Factory.create();
    f.github.close(9720);
    await f.webhook(closedIssue(9720));
    await f.pump();
    expect(f.github.calls.filter((c) => c.path.endsWith("/issues/9720/parent"))).toHaveLength(1);
    expect(f.github.writes).toEqual([]);
    expect(asked(f)).toEqual([]);
  });

  it("5xx なら遅らせて受け直し、次に閉じる", async () => {
    const f = await Factory.create();
    await closeLastChild(f);
    f.github.failNext = { count: 1, status: 502 };
    await f.pump();
    expect(asked(f)).toHaveLength(1);
    expect(f.github.closed.has(PARENT)).toBe(false);
    await f.advance(MAX_BACKOFF_SECONDS * 1000);
    await f.pump();
    expect(f.github.closed.has(PARENT)).toBe(true);
    expect(f.github.comments.get(PARENT)).toHaveLength(1);
  });

  it("影のときは書かない", async () => {
    const f = await Factory.create("shadow");
    await closeLastChild(f);
    await f.pump();
    expect(f.github.calls.filter((c) => c.path.endsWith("/issues/9702/parent"))).toHaveLength(1);
    expect(parentWrites(f)).toEqual([]);
    expect(f.github.closed.has(PARENT)).toBe(false);
  });

  it("キューに積めなくても、受け口は落とさない", async () => {
    const f = await Factory.create();
    f.queueDown = true;
    const response = await f.webhook(closedIssue(9730));
    expect(response.status).toBe(200);
    expect(f.statusQueue).toEqual([]);
  });
});

const NEW_CHILD = 9705;

/** 自動で completed で閉じた親（子 9701・9702 は閉じている）に、開いた子 NEW_CHILD を足す（Webhook は送らない） */
function closedByFactory(
  f: Factory,
  o: { reason?: string; labels?: string[]; comment?: boolean } = {},
): void {
  f.github.labels.set(PARENT, new Set(o.labels ?? ["type:feat"]));
  f.github.close(PARENT);
  f.github.closeInfo.set(PARENT, { reason: o.reason ?? "completed", at: Date.now() });
  if (o.comment ?? true) f.github.addComment(PARENT, parentCloseComment(9702), Date.now() - 1000);
  for (const child of [9701, 9702]) {
    f.github.parents.set(child, PARENT);
    f.github.close(child);
  }
  f.github.parents.set(NEW_CHILD, PARENT);
  f.github.labels.set(NEW_CHILD, new Set());
}

const subIssueAdded = (parentState = "closed") => ({
  event: "sub_issues",
  payload: {
    action: "sub_issue_added",
    sub_issue_id: 1,
    sub_issue: { number: NEW_CHILD, state: "open" },
    parent_issue_id: 2,
    parent_issue: { number: PARENT, state: parentState },
    sender: { login: "someone" },
  },
});

const reopenedChild = (child: number) => ({
  event: "issues",
  payload: {
    action: "reopened",
    issue: {
      number: child,
      state: "open",
      labels: [],
      parent_issue_url: `https://api.github.com/repos/owner/repo/issues/${PARENT}`,
    },
    sender: { login: "someone" },
  },
});

describe("閉じた親に開いた子ができたとき", () => {
  it("sub_issues の sub_issue_added で頼みを積み、自動で閉じた親にコメントしてから開け直す", async () => {
    const f = await Factory.create();
    closedByFactory(f);
    const response = await f.webhook(subIssueAdded());
    expect(response.status).toBe(200);
    expect(f.statusQueue.map((m) => m.body)).toEqual([
      { kind: "parent-issue-reopen", child: NEW_CHILD },
    ]);

    await f.pump();
    expect(f.github.comments.get(PARENT)?.at(-1)).toBe(parentReopenComment(NEW_CHILD));
    expect(parentWrites(f)).toEqual([
      { method: "POST", path: `/repos/owner/repo/issues/${PARENT}/comments` },
      { method: "PATCH", path: `/repos/owner/repo/issues/${PARENT}` },
    ]);
    expect(f.github.closed.has(PARENT)).toBe(false);
  });

  it("issues の reopened で頼みを積み、開け直す。同じ頼みの 2 回めは、親が開いているので書かない", async () => {
    const f = await Factory.create();
    closedByFactory(f);
    f.github.closed.delete(9702);
    await f.webhook(reopenedChild(9702));
    await f.webhook(reopenedChild(9702));
    expect(f.statusQueue.map((m) => m.body)).toEqual([
      { kind: "parent-issue-reopen", child: 9702 },
      { kind: "working-assignee", issue: 9702 },
      { kind: "parent-issue-reopen", child: 9702 },
      { kind: "working-assignee", issue: 9702 },
    ]);
    await f.pump();
    expect(f.github.closed.has(PARENT)).toBe(false);
    expect(f.github.comments.get(PARENT)?.at(-1)).toBe(parentReopenComment(9702));
    expect(parentWrites(f)).toHaveLength(2);
  });

  it("親が開いていると載っている sub_issue_added・ほかの sub_issues の動きでは積まない", async () => {
    const f = await Factory.create();
    await f.webhook(subIssueAdded("open"));
    const removed = subIssueAdded();
    await f.webhook({ ...removed, payload: { ...removed.payload, action: "sub_issue_removed" } });
    await f.webhook({ ...removed, payload: { ...removed.payload, action: "parent_issue_added" } });
    expect(f.statusQueue).toEqual([]);
  });

  it("人が手で閉じた・not_planned で閉じた・流れのラベルを持つ親は開け直さない", async () => {
    for (const o of [
      { comment: false },
      { reason: "not_planned" },
      { labels: ["state:working"] },
    ]) {
      await clearRecords();
      const f = await Factory.create();
      closedByFactory(f, o);
      await f.webhook(subIssueAdded());
      await f.pump();
      expect(parentWrites(f), JSON.stringify(o)).toEqual([]);
      expect(f.github.closed.has(PARENT)).toBe(true);
    }
  });

  it("親のコメントは、自動で閉じたかを確かめるときだけ、閉じた時刻の 10 分前から読む", async () => {
    const f = await Factory.create();
    closedByFactory(f, { labels: ["next:human"] });
    await f.webhook(subIssueAdded());
    await f.pump();
    expect(f.github.calls.filter((c) => c.path.endsWith(`/issues/${PARENT}/comments`))).toEqual([]);
  });

  it("開いている親には書かない", async () => {
    const f = await Factory.create();
    f.github.labels.set(PARENT, new Set(["type:feat"]));
    f.github.parents.set(NEW_CHILD, PARENT);
    f.github.labels.set(NEW_CHILD, new Set());
    await f.webhook(subIssueAdded());
    await f.pump();
    expect(parentWrites(f)).toEqual([]);
  });

  it("影のときは書かない", async () => {
    const f = await Factory.create("shadow");
    closedByFactory(f);
    await f.webhook(subIssueAdded());
    await f.pump();
    expect(
      f.github.calls.filter((c) => c.path.endsWith(`/issues/${PARENT}/comments`)),
    ).toHaveLength(1);
    expect(parentWrites(f)).toEqual([]);
    expect(f.github.closed.has(PARENT)).toBe(true);
  });

  it("5xx なら遅らせて受け直し、次に開け直す", async () => {
    const f = await Factory.create();
    closedByFactory(f);
    await f.webhook(subIssueAdded());
    f.github.failNext = { count: 1, status: 502 };
    await f.pump();
    expect(f.statusQueue).toHaveLength(1);
    expect(f.github.closed.has(PARENT)).toBe(true);
    await f.advance(MAX_BACKOFF_SECONDS * 1000);
    await f.pump();
    expect(f.github.closed.has(PARENT)).toBe(false);
  });

  it("キューに積めなくても、受け口は落とさない", async () => {
    const f = await Factory.create();
    f.queueDown = true;
    const response = await f.webhook(subIssueAdded());
    expect(response.status).toBe(200);
    expect(f.statusQueue).toEqual([]);
  });
});
