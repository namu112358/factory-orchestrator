/**
 * Issue #460: マージの列で落ちて外れたが頭の commit は合格の係の PR を、受け口から指揮・写しの受け手・偽の GitHub まで通して確かめる。
 * - 列のチェックが失敗で終わり、土台より遅れていれば、`PUT /pulls/{n}/update-branch` が expected_head_sha 付きで 1 回届く
 * - 取り込んだ後にまた落ちても、2 度目は呼ばず直しの回を起動する
 * - 影のときは呼ばない
 * 値はすべて作り物。
 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UpdateBranchRequest } from "../../src/dispatch/core/update-branch.ts";
import { GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/flow/core/rules.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";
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

/** 頭の commit のチェック: CI と Pullfrog が通り、マージの列のチェックが conclusion で終わっている（無ければ列のチェックは無い） */
function queueChecks(f: Factory, sha: string, conclusion?: string): void {
  f.github.checks.set(sha, [
    { name: "check", status: "completed", conclusion: "success" },
    {
      name: PULLFROG_CHECK_NAME,
      status: "completed",
      conclusion: "success",
      app: { slug: PULLFROG_APP_SLUG },
    },
    ...(conclusion === undefined
      ? []
      : [
          {
            name: DEFAULT_NAMING.queueCheck,
            status: "completed",
            conclusion,
            app: { slug: "trunk-io" },
          },
        ]),
  ]);
}

/** マージの列のチェックが終わった出来事 */
const queueCheckRun = (issue: number, pr: number, sha: string, conclusion: string) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      id: 760_000 + pr,
      name: DEFAULT_NAMING.queueCheck,
      head_sha: sha,
      status: "completed",
      conclusion,
      started_at: new Date(Date.now()).toISOString(),
      completed_at: new Date(Date.now()).toISOString(),
      app: { slug: "trunk-io" },
      pull_requests: [
        {
          number: pr,
          head: { ref: `claude/issue-${issue}`, sha, repo: { id: 1, name: "repo" } },
          base: { ref: "main", repo: { id: 1, name: "repo" } },
        },
      ],
    },
    repository: { id: 1, full_name: FAKE_REPOSITORY },
    sender: { login: "trunk-io[bot]" },
  },
});

const updateCalls = (f: Factory | FakeGithub, pr: number) =>
  ("github" in f ? f.github : f).writes.filter(
    (w) => w.method === "PUT" && w.path.endsWith(`/pulls/${pr}/update-branch`),
  );

describe("列で落ちて外れた係の PR に、土台を取り込む（Issue #460）", () => {
  it("列で落ち、土台より遅れている → update-branch が expected_head_sha 付きで 1 回届き、頭が替わると Approve 待ちに戻る", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9861);
    const sha = SHA(9861);
    const merged = SHA(0x9861_0001);
    const pull = pullOf(f, 9861);
    if (!pull) throw new Error("PR がありません");
    pull.behindBy = 1;
    pull.mergedSha = merged;
    queueChecks(f, sha, "failure");
    await f.webhook(queueCheckRun(9861, pull.number, sha, "failure"));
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

    // 新しい頭でも列で落ちた → 2 度目は呼ばず、直しの回を起動する
    pull.behindBy = 1;
    queueChecks(f, merged, "failure");
    await f.webhook(queueCheckRun(9861, pull.number, merged, "failure"));
    await f.settle();
    expect(updateCalls(f, pull.number)).toHaveLength(1);
    expect(fires(f, 9861)).toHaveLength(2);
    expect(await f.planOf(9861)).toMatchObject({ turn: "ai", job: "fix" });
  });

  it("遅れていない（取り込むものが無い）→ 呼ばずに直しの回を起動する", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9863);
    const sha = SHA(9863);
    const pr = pullOf(f, 9863)?.number ?? 0;
    queueChecks(f, sha, "failure");
    await f.webhook(queueCheckRun(9863, pr, sha, "failure"));
    await f.settle();
    expect(updateCalls(f, pr)).toHaveLength(0);
    expect(fires(f, 9863)).toHaveLength(2);
    expect(await f.planOf(9863)).toMatchObject({ turn: "ai", job: "fix" });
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
    queueChecks(f, sha, "failure");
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
