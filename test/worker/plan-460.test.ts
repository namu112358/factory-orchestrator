/**
 * Issue #460: マージの列から外れたが頭の commit は合格の AI が作った PR を、受け口からオーケストレーター・写しの受け手・偽の GitHub まで通して確かめる。
 * - 列のチェックの題が時間切れで外れ、土台より遅れていれば、`PUT /pulls/{n}/update-branch` が expected_head_sha 付きで 1 回届く
 * - 取り込んだ後にまた外れても、2 度目は呼ばず人待ち（reopened）にする
 * - 影のときは呼ばない
 * 値はすべて作り物。
 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UpdateBranchRequest } from "../../src/dispatch/core/update-branch.ts";
import { GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/flow/core/rules.ts";
import { MERGIFY } from "../../src/repository/core/merge-queue.ts";
import { clearRecords, Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY, FakeGithub } from "./support/fake-github.ts";
import { approvable, fires, implemented, poke, pullOf, SHA } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const TIMEOUT = "Dequeued — checks timeout";

/** 頭の commit のチェック: CI と Pullfrog が通り、マージの列のチェックが title の題（title が無ければ列のチェックは無い） */
function queueChecks(f: Factory, sha: string, title?: string): void {
  f.github.checks.set(sha, [
    { name: "check", status: "completed", conclusion: "success" },
    { name: "pr-title", status: "completed", conclusion: "success" },
    {
      name: PULLFROG_CHECK_NAME,
      status: "completed",
      conclusion: "success",
      app: { slug: PULLFROG_APP_SLUG },
    },
    ...(title === undefined
      ? []
      : [
          {
            name: MERGIFY.check,
            status: "completed",
            conclusion: "neutral",
            app: { slug: "mergify" },
            output: { title },
          },
        ]),
  ]);
}

/** マージの列のチェックが終わった出来事（Mergify が題を変えた） */
const queueCheckRun = (issue: number, pr: number, sha: string, title: string) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      id: 760_000 + pr,
      name: MERGIFY.check,
      head_sha: sha,
      status: "completed",
      conclusion: "neutral",
      started_at: new Date(Date.now()).toISOString(),
      completed_at: new Date(Date.now()).toISOString(),
      app: { slug: "mergify" },
      output: { title },
      pull_requests: [
        {
          number: pr,
          head: { ref: `claude/issue-${issue}`, sha, repo: { id: 1, name: "repo" } },
          base: { ref: "main", repo: { id: 1, name: "repo" } },
        },
      ],
    },
    repository: { id: 1, full_name: FAKE_REPOSITORY },
    sender: { login: "mergify[bot]" },
  },
});

const updateCalls = (f: Factory | FakeGithub, pr: number) =>
  ("github" in f ? f.github : f).writes.filter(
    (w) => w.method === "PUT" && w.path.endsWith(`/pulls/${pr}/update-branch`),
  );

describe("列から外れた AI が作った PR に、土台を取り込む（Issue #460）", () => {
  it("時間切れで外れ、土台より遅れている → update-branch が expected_head_sha 付きで 1 回届き、頭が替わると Approve 待ちに戻る", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9861);
    const sha = SHA(9861);
    const merged = SHA(0x9861_0001);
    const pull = pullOf(f, 9861);
    if (!pull) throw new Error("PR がありません");
    pull.behindBy = 1;
    pull.mergedSha = merged;
    queueChecks(f, sha, TIMEOUT);
    await f.webhook(queueCheckRun(9861, pull.number, sha, TIMEOUT));
    await f.settle();
    expect(updateCalls(f, pull.number)).toHaveLength(1);
    expect(f.github.branchUpdates).toEqual([{ pr: pull.number, expectedHeadSha: sha }]);
    expect(pull.sha, "頭が替わった").toBe(merged);
    expect(fires(f, 9861), "直しの回は起動しない").toHaveLength(1);
    // 新しい頭で通った（列のチェックはまだ無い）→ Approve 待ち
    queueChecks(f, merged);
    await poke(f, 9861);
    await f.settle();
    expect(await f.planOf(9861)).toMatchObject({ phase: "approve-wait" });

    // 新しい頭でも時間切れで外れた → 2 度目は呼ばず、人待ち（reopened）
    pull.behindBy = 1;
    queueChecks(f, merged, TIMEOUT);
    await f.webhook(queueCheckRun(9861, pull.number, merged, TIMEOUT));
    await f.settle();
    expect(await f.planOf(9861)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(updateCalls(f, pull.number)).toHaveLength(1);
    expect(f.github.labelsOf(9861)).toContain("state:needs-help");
  });

  it("列のテストで落ちた（queueFailed）・遅れている → 直しの回より先に取り込む", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9862);
    const sha = SHA(9862);
    const pull = pullOf(f, 9862);
    if (!pull) throw new Error("PR がありません");
    pull.behindBy = 2;
    pull.mergedSha = SHA(0x9862_0001);
    queueChecks(f, sha, "Dequeued — checks failed");
    await f.webhook(queueCheckRun(9862, pull.number, sha, "Dequeued — checks failed"));
    await f.settle();
    expect(updateCalls(f, pull.number)).toHaveLength(1);
    expect(fires(f, 9862), "直しの回は起動しない").toHaveLength(1);
  });

  it("遅れていない（取り込むものが無い）→ 呼ばずに人待ち（reopened）", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9863);
    const sha = SHA(9863);
    const pr = pullOf(f, 9863)?.number ?? 0;
    queueChecks(f, sha, TIMEOUT);
    await f.webhook(queueCheckRun(9863, pr, sha, TIMEOUT));
    await f.settle();
    expect(updateCalls(f, pr)).toHaveLength(0);
    expect(await f.planOf(9863)).toMatchObject({ phase: "human-wait", wait: "reopened" });
  });

  it("影のときは、見直しでも受け手でも update-branch を呼ばない", async () => {
    const f = await Factory.create("shadow");
    await implemented(f, 9864);
    const sha = SHA(9864);
    const pull = pullOf(f, 9864);
    if (!pull) throw new Error("PR がありません");
    pull.draft = false;
    pull.behindBy = 1;
    pull.mergedSha = SHA(0x9864_0001);
    queueChecks(f, sha, TIMEOUT);
    await poke(f, 9864);
    await f.settle();
    expect(f.statusQueue, "頼みを出さない").toEqual([]);
    expect(updateCalls(f, pull.number)).toHaveLength(0);

    const github = new FakeGithub();
    const request: UpdateBranchRequest = {
      kind: "update-branch",
      issue: 9864,
      pr: pull.number,
      sha,
    };
    const batch = createMessageBatch(GITHUB_SYNC_QUEUE_NAME, [
      { id: "m-9864", timestamp: new Date(), body: request, attempts: 1 },
    ]);
    await handleGithubSyncBatch(batch, f.workerEnv(), { fetch: github.fetch, director: f.stub });
    const result = await getQueueResult(batch, createExecutionContext());
    expect(result.explicitAcks).toEqual(["m-9864"]);
    expect(github.calls).toEqual([]);
  });
});
