/** 配った後の見張りの Issue を作る頼みの受け手。値はすべて作り物 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import {
  DEPLOY_ISSUE_LABEL,
  DEPLOY_ISSUE_MARKER,
  type DeployIssueRequest,
} from "../../src/github/core/deploy-issue-request.ts";
import { Factory } from "./support/factory.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const REQUEST: DeployIssueRequest = {
  kind: "deploy-issue",
  title: "fix: 配った後に失敗が増えている",
  body: `${DEPLOY_ISSUE_MARKER}\n\n本文`,
};

let seq = 0;
async function deliver(f: Factory, fetcher = f.github.fetch, attempts = 1) {
  const batch = createMessageBatch(GITHUB_SYNC_QUEUE_NAME, [
    { id: `deploy-${++seq}`, timestamp: new Date(), body: REQUEST, attempts },
  ]);
  const ctx = createExecutionContext();
  await handleGithubSyncBatch(batch, f.workerEnv(), { fetch: fetcher, director: f.stub });
  return getQueueResult(batch, ctx);
}

function place(f: Factory, number: number, labels: string[], body: string) {
  f.github.labels.set(number, new Set(labels));
  f.github.bodies.set(number, body);
}

describe("配った後の見張りの Issue を作る", () => {
  it("頼みを 2 回受けても 1 つだけ作る", async () => {
    const f = await Factory.create("live");
    await deliver(f);
    const second = await deliver(f);
    expect(second.explicitAcks).toHaveLength(1);
    expect(f.github.created).toEqual([
      expect.objectContaining({
        title: REQUEST.title,
        body: REQUEST.body,
        labels: [DEPLOY_ISSUE_LABEL],
      }),
    ]);
  });

  it("優先度を付け替えられ、後ろのページにある見張りの Issue も見つけて、重ねて作らない", async () => {
    const f = await Factory.create("live");
    place(f, 100, ["priority:p2"], REQUEST.body);
    // 一覧は番号の大きい順なので、100 件を足すと 2 ページめに移る
    for (let n = 1; n <= 100; n++) place(f, 100 + n, ["priority:p1"], "ほかの Issue");
    await deliver(f);
    expect(f.github.created).toEqual([]);
  });

  it("閉じた見張りの Issue だけなら、新しく作る", async () => {
    const f = await Factory.create("live");
    place(f, 100, [DEPLOY_ISSUE_LABEL], REQUEST.body);
    f.github.close(100);
    await deliver(f);
    expect(f.github.created).toHaveLength(1);
  });

  it.each(["shadow", "paused"] as const)("%s では、書かずに受け取る", async (mode) => {
    const f = await Factory.create(mode);
    const result = await deliver(f);
    expect(result.explicitAcks).toHaveLength(1);
    expect(f.github.writes).toEqual([]);
  });

  it("開いている Issue を読めなければ作らない。5xx は受け直し、403 はあきらめて受け取る", async () => {
    const f = await Factory.create("live");
    const failing = (status: number): typeof fetch =>
      ((input: RequestInfo | URL, init?: RequestInit) =>
        (init?.method ?? "GET") === "GET"
          ? Promise.resolve(Response.json({ message: "failed" }, { status }))
          : f.github.fetch(input, init)) as typeof fetch;
    expect((await deliver(f, failing(502))).retryMessages).toHaveLength(1);
    const refused = await deliver(f, failing(403));
    expect(refused.retryMessages).toEqual([]);
    expect(refused.explicitAcks).toHaveLength(1);
    expect(f.github.created).toEqual([]);
  });
});
