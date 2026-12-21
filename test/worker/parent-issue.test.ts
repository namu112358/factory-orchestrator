/**
 * 子の Issue が閉じたら、子がすべて閉じた親を閉じる。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。
 * 値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_BACKOFF_SECONDS } from "../../src/dispatch/core/dispatch.ts";
import { clearRecords, Factory } from "./support/factory.ts";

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

const parentWrites = (f: Factory) =>
  f.github.writes.filter(
    (c) => c.path.endsWith(`/issues/${PARENT}`) || c.path.includes(`/issues/${PARENT}/`),
  );

describe("子の Issue が閉じたときの親", () => {
  it("issues の closed で頼みを積み、子がすべて閉じた親にコメントしてから閉じる", async () => {
    const f = await Factory.create();
    await closeLastChild(f);
    expect(f.statusQueue.map((m) => m.body)).toEqual([{ kind: "parent-issue", child: 9702 }]);

    await f.pump();
    expect(f.github.comments.get(PARENT)).toEqual([expect.stringContaining("#9702")]);
    expect(parentWrites(f)).toEqual([
      { method: "POST", path: `/repos/owner/repo/issues/${PARENT}/comments` },
      { method: "PATCH", path: `/repos/owner/repo/issues/${PARENT}` },
    ]);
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
    expect(f.statusQueue).toEqual([]);
  });

  it("parent_issue_url がある子の閉じでも積む", async () => {
    const f = await Factory.create();
    await f.webhook(
      closedIssue(9714, { parent_issue_url: "https://api.github.com/repos/owner/repo/issues/1" }),
    );
    expect(f.statusQueue.map((m) => m.body)).toEqual([{ kind: "parent-issue", child: 9714 }]);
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
    expect(f.statusQueue).toEqual([]);
  });

  it("5xx なら遅らせて受け直し、次に閉じる", async () => {
    const f = await Factory.create();
    await closeLastChild(f);
    f.github.failNext = { count: 1, status: 502 };
    await f.pump();
    expect(f.statusQueue).toHaveLength(1);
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
