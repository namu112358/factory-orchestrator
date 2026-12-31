/**
 * Issue #460: マージの列から外れたが頭の commit は合格の AI が作った PR を、受け口からオーケストレーター・写しの受け手・偽の GitHub まで通して確かめる。
 * - 列のチェックの題が時間切れで外れ、土台より遅れていれば、`PUT /pulls/{n}/update-branch` が expected_head_sha 付きで 1 回届く
 * - 取り込んだ後にまた外れても、2 度目は呼ばず人待ち（reopened）にする
 * - 影のときは呼ばない
 * - 列のテストで落ちて、その頭に頼む直しも無ければ、すぐ人待ちにして 1 回だけ知らせる（Issue #1521）
 * 値はすべて作り物。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import type { UpdateBranchRequest } from "../../src/dispatch/core/update-branch.ts";
import { GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import {
  GATE_CHECKS,
  GATE_MISSING_MS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
} from "../../src/flow/core/rules.ts";
import { MERGIFY } from "../../src/repository/core/merge-queue.ts";
import type { DmNotice } from "../../src/slack/core/slack.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY, FakeGithub } from "./support/fake-github.ts";
import { MIN } from "./support/inputs.ts";
import { approvable, checks, fires, implemented, poke, pullOf, SHA } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const TIMEOUT = "Dequeued — checks timeout";
const FAILED = "Dequeued — checks failed";

type Head = { f: Factory; sha: string };
type Work = { f: Factory; issue: number };
type QueueEvent = { issue: number; pr: number; sha: string; title: string };

/** 頭の commit のチェック: CI と Pullfrog が今通り、マージの列のチェックが title の題（title が無ければ列のチェックは無い） */
function queueChecks({ f, sha }: Head, title?: string): void {
  const completed_at = new Date(Date.now()).toISOString();
  f.github.checks.set(sha, [
    { name: "check", status: "completed", conclusion: "success", completed_at },
    { name: "pr-title", status: "completed", conclusion: "success", completed_at },
    {
      name: PULLFROG_CHECK_NAME,
      status: "completed",
      conclusion: "success",
      completed_at,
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
const queueCheckRun = ({ issue, pr, sha, title }: QueueEvent) => ({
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

const updateCalls = (f: Factory, pull: { number: number }) =>
  f.github.writes.filter(
    (w) => w.method === "PUT" && w.path.endsWith(`/pulls/${pull.number}/update-branch`),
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
    queueChecks({ f, sha }, TIMEOUT);
    await f.webhook(queueCheckRun({ issue: 9861, pr: pull.number, sha, title: TIMEOUT }));
    await f.settle();
    expect(updateCalls(f, pull)).toHaveLength(1);
    expect(f.github.branchUpdates).toEqual([{ pr: pull.number, expectedHeadSha: sha }]);
    expect(pull.sha, "頭が替わった").toBe(merged);
    expect(fires(f, 9861), "直しの回は起動しない").toHaveLength(1);
    // 新しい頭で通った（列のチェックはまだ無い）→ Approve 待ち
    queueChecks({ f, sha: merged });
    await poke(f, 9861);
    await f.settle();
    expect(await f.planOf(9861)).toMatchObject({ phase: "approve-wait" });

    // 新しい頭でも時間切れで外れた → 2 度目は呼ばず、人待ち（reopened）
    pull.behindBy = 1;
    queueChecks({ f, sha: merged }, TIMEOUT);
    await f.webhook(queueCheckRun({ issue: 9861, pr: pull.number, sha: merged, title: TIMEOUT }));
    await f.settle();
    expect(await f.planOf(9861)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(updateCalls(f, pull)).toHaveLength(1);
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
    queueChecks({ f, sha }, "Dequeued — checks failed");
    await f.webhook(
      queueCheckRun({ issue: 9862, pr: pull.number, sha, title: "Dequeued — checks failed" }),
    );
    await f.settle();
    expect(updateCalls(f, pull)).toHaveLength(1);
    expect(fires(f, 9862), "直しの回は起動しない").toHaveLength(1);
  });

  it("遅れていない（取り込むものが無い）→ 呼ばずに人待ち（reopened）", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9863);
    const sha = SHA(9863);
    const pr = pullOf(f, 9863)?.number ?? 0;
    queueChecks({ f, sha }, TIMEOUT);
    await f.webhook(queueCheckRun({ issue: 9863, pr, sha, title: TIMEOUT }));
    await f.settle();
    expect(updateCalls(f, { number: pr })).toHaveLength(0);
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
    queueChecks({ f, sha }, TIMEOUT);
    await poke(f, 9864);
    await f.settle();
    expect(f.statusQueue, "頼みを出さない").toEqual([]);
    expect(updateCalls(f, pull)).toHaveLength(0);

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

describe("列のテストで落ちた PR に、直しも取り込みも頼み終えている（Issue #1521）", () => {
  /** CI とレビューが通った頭に、今あるチェックに加えて門のチェックを付ける */
  function addGates({ f, sha }: Head): void {
    const gates = GATE_CHECKS.map((g) => ({
      name: g.name,
      status: "completed",
      conclusion: "success",
      app: { slug: g.appSlug },
    }));
    f.github.checks.set(sha, [...(f.github.checks.get(sha) ?? []), ...gates]);
  }

  /** 時刻を ms 進めて見直す */
  async function later({ f, issue }: Work, ms: number): Promise<void> {
    vi.setSystemTime(Date.now() + ms);
    await poke(f, issue);
    await f.settle();
  }

  /** CI が落ちて動いた直しの回が、push せずに終わり、流し直した CI が通る */
  async function fixedWithoutPush({ f, issue }: Work): Promise<void> {
    await implemented(f, issue);
    checks(f, SHA(issue), "failure", "success");
    await later({ f, issue }, MIN);
    const claim = await f.claim(issue, 2, `session-${issue}-2`);
    expect(claim).toMatchObject({ claimed: true, job: "fix" });
    expect(await f.done(issue, 2, "fixed", claim.token ?? "")).toBe(200);
    await f.settle();
    queueChecks({ f, sha: SHA(issue) });
    await later({ f, issue }, MIN);
  }

  it("動かし直しの取り込みで頭が替わらず、6 分後に列で落ちた → 最初の見直しで人待ち。知らせは 1 回。頭が替わると解ける", async () => {
    const f = await Factory.create("live");
    const notices: DmNotice[] = [];
    await runInDurableObject(f.stub, (instance: Director) => {
      (instance as unknown as { notify: (n: DmNotice[]) => Promise<void> }).notify = (n) =>
        promiseOf(() => void notices.push(...n));
    });
    const told = () => notices.filter((n) => n.issue === 9865).map((n) => n.reason);
    const sha = SHA(9865);
    // ほかの PR に付いた門を見て、このリポジトリで付くはずの門を覚える
    await approvable(f, 9866);
    addGates({ f, sha: SHA(9866) });
    await later({ f, issue: 9866 }, MIN);

    await fixedWithoutPush({ f, issue: 9865 });
    const pull = pullOf(f, 9865);
    if (!pull) throw new Error("PR がありません");
    expect(pull.draft, "覚えた門が欠けている").toBe(true);
    pull.behindBy = 1;
    // CI は通ったが、門が付かない → 取り込みを頼む。頭は替わらない
    await later({ f, issue: 9865 }, GATE_MISSING_MS);
    expect(updateCalls(f, pull)).toHaveLength(1);
    expect(pull.sha).toBe(sha);

    // 門がそろって列に入り、頼んだ 6 分後に列のテストで落ちて外れた
    addGates({ f, sha });
    await later({ f, issue: 9865 }, 4 * MIN);
    expect(pull.draft, "門がそろった").toBe(false);
    expect(told()).toEqual([]);
    vi.setSystemTime(Date.now() + 2 * MIN);
    queueChecks({ f, sha }, FAILED);
    addGates({ f, sha });
    await f.webhook(queueCheckRun({ issue: 9865, pr: pull.number, sha, title: FAILED }));
    await f.settle();
    expect(await f.planOf(9865)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(f.github.labelsOf(9865)).toContain("state:needs-help");
    expect(told()).toEqual(["reopened"]);

    // 同じ頭のまま見直しても、解けず、知らせも出し直さない
    for (const ms of [MIN, 10 * MIN, 60 * MIN]) await later({ f, issue: 9865 }, ms);
    expect(await f.planOf(9865)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(told()).toEqual(["reopened"]);
    expect(updateCalls(f, pull)).toHaveLength(1);
    expect(fires(f, 9865), "実装と直しの 2 回だけ").toHaveLength(2);

    // 人が土台を取り込んだ → 解けて、Approve 待ちに戻る
    pull.sha = SHA(0x9865_0001);
    queueChecks({ f, sha: pull.sha });
    addGates({ f, sha: pull.sha });
    await later({ f, issue: 9865 }, MIN);
    expect(await f.planOf(9865)).toMatchObject({ phase: "approve-wait", wait: null });
    expect(f.github.labelsOf(9865)).not.toContain("state:needs-help");
  });

  it("人が state:needs-help を外した後は、同じ頭では知らせない", async () => {
    const f = await Factory.create("live");
    await fixedWithoutPush({ f, issue: 9867 });
    const pull = pullOf(f, 9867);
    expect(pull?.draft).toBe(false);
    queueChecks({ f, sha: SHA(9867) }, FAILED);
    await f.webhook(
      queueCheckRun({ issue: 9867, pr: pull?.number ?? 0, sha: SHA(9867), title: FAILED }),
    );
    await f.settle();
    expect(await f.planOf(9867), "遅れていない").toMatchObject({ wait: "reopened" });
    f.github.removeLabel(9867, "state:needs-help");
    for (const ms of [0, MIN, 10 * MIN]) await later({ f, issue: 9867 }, ms);
    expect(await f.planOf(9867)).toMatchObject({ phase: "review-wait", wait: null });
    expect(f.github.labelsOf(9867)).not.toContain("state:needs-help");
  });
});
