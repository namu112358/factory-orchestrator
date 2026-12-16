/**
 * Approve 待ちで止まった係の PR（Issue #270）を、受け口から指揮・偽の GitHub まで通して確かめる。
 * - 土台が進む（土台へ向けた PR のマージ・土台への送り）と、開いた PR のある Issue（レビュー待ち・Approve 待ち）だけを見直す。
 *   衝突していれば直しの回を起動する。同じマージの出来事が重なっても、見直しは Issue ごとに 1 回
 * - マージの列のチェックが「列のテストで落ちて外れた」を示していたら、直しの回を起動する。待っているだけ・列のチェックが無い
 *   ときは起動しない
 * 値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MERGE_QUEUE_CHECK, PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/core/rules.ts";
import { BASE_MOVED_DELAY_MS } from "../../src/director-plan.ts";
import { clearRecords, count, Factory, pullRequest } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { approvable, fires, implemented, label, pullOf, SHA } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 見直しで GitHub を読んだ回数（見直しの記録 plan_shadow の api_calls の和） */
const reads = (issue: number) =>
  count(
    "SELECT COALESCE(SUM(api_calls), 0) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'",
    issue,
  );
/** 見直しの回数（見直しの記録の行の数） */
const reviews = (issue: number) =>
  count("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'", issue);

/** 土台へ向けた、Issue のブランチでない PR をマージした出来事（人の PR。どの Issue の合図にもならない） */
const mergedElsewhere = (pr: number, at: number) => {
  const w = pullRequest(1, pr, at, "merged");
  return {
    event: w.event,
    payload: {
      ...w.payload,
      pull_request: {
        ...w.payload.pull_request,
        head: { ...w.payload.pull_request.head, ref: "someone/tweak" },
      },
    },
  };
};

/** 土台のブランチへの送り */
const pushTo = (ref: string, deleted = false) => ({
  event: "push",
  payload: {
    ref: `refs/heads/${ref}`,
    deleted,
    after: deleted ? "0".repeat(40) : SHA(4242),
    repository: { full_name: FAKE_REPOSITORY },
    sender: { login: "someone" },
  },
});

/** 頭の commit のチェック: CI と Pullfrog が通り、マージの列のチェックが title の題で付いている（title が無ければ列のチェックは無い） */
function queueChecks(f: Factory, sha: string, title?: string): void {
  f.github.checks.set(sha, [
    { name: "check", status: "completed", conclusion: "success" },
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
            name: MERGE_QUEUE_CHECK,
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
      id: 700_000 + pr,
      name: MERGE_QUEUE_CHECK,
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
          base: { ref: "probe/setup", repo: { id: 1, name: "repo" } },
        },
      ],
    },
    repository: { id: 1, full_name: FAKE_REPOSITORY },
    sender: { login: "mergify[bot]" },
  },
});

describe("土台が進んだら、開いた PR のある Issue を見直す（Issue #270）", () => {
  it("土台へ向けた PR のマージと土台への送り → 衝突した Approve 待ちは直しの回を起動。レビュー待ちは 1 回だけ見直し、PR の無い Issue は見直さない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9801);
    await implemented(f, 9802);
    // PR の無い Issue（人が進めている）
    await label(f, 9803, ["status:ready"]);
    await f.settle();
    expect(await f.planOf(9803)).toMatchObject({ phase: "human-driven" });

    // 土台が進んで 9801 の PR が衝突した（頭の commit もチェックも前のまま。PR には出来事が届かない）
    const pull = pullOf(f, 9801);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    const before = {
      9801: await reviews(9801),
      9802: await reviews(9802),
      9803: await reviews(9803),
    };
    const readsBefore = { 9802: await reads(9802), 9803: await reads(9803) };
    // 同じマージで、PR のマージと土台への送りが届く（2 つの出来事）
    expect((await f.webhook(mergedElsewhere(555, Date.now()))).status).toBe(200);
    expect((await f.webhook(pushTo("probe/setup"))).status).toBe(200);
    // 衝突を計算し終えるのを待ってから見直す
    await f.settle(3);
    expect(await reviews(9801), "待つ間は見直さない").toBe(before[9801]);
    await f.advance(BASE_MOVED_DELAY_MS);
    await f.settle();

    expect(await f.planOf(9801)).toMatchObject({ turn: "ai", run: 2, job: "fix" });
    expect(fires(f, 9801)).toHaveLength(2);
    expect(await f.planOf(9802)).toMatchObject({ phase: "review-wait" });
    expect(fires(f, 9802)).toHaveLength(1);
    // 出来事が 2 つ届いても、見直しは Issue ごとに 1 回（合図をまとめる）。9801 は起動の後にもう 1 回見直す
    expect((await reviews(9802)) - before[9802], "レビュー待ちは 1 回").toBe(1);
    expect(
      (await reads(9802)) - readsBefore[9802],
      "読みは 1 回の見直しの分だけ",
    ).toBeLessThanOrEqual(5);
    expect((await reviews(9803)) - before[9803], "PR の無い Issue は見直さない").toBe(0);
    expect((await reads(9803)) - readsBefore[9803]).toBe(0);
  });

  it("土台でないブランチへの送り・土台のブランチを消した送りでは見直さない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9811);
    const before = await reviews(9811);
    await f.webhook(pushTo("feature/x"));
    await f.webhook(pushTo("probe/setup", true));
    await f.advance(BASE_MOVED_DELAY_MS);
    await f.settle();
    expect(await reviews(9811)).toBe(before);
  });
});

describe("マージの列のテストで落ちて外れた PR を直す（Issue #270）", () => {
  it("列のチェックの題が「Dequeued — checks failed」→ 直しの回を起動する。同じ頭の commit では 2 回起動しない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9821);
    const sha = SHA(9821);
    const pr = pullOf(f, 9821)?.number ?? 0;
    queueChecks(f, sha, "Dequeued — checks failed");
    expect((await f.webhook(queueCheckRun(9821, pr, sha, "Dequeued — checks failed"))).status).toBe(
      200,
    );
    await f.settle();
    expect(await f.planOf(9821)).toMatchObject({ turn: "ai", run: 2, job: "fix" });
    expect(fires(f, 9821)).toHaveLength(2);
    const fix = await f.claim(9821, 2, "session-9821-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    await f.settle();
    // 直しが土台を取り込めずに終えた（頭は同じ）→ 同じ頭では起動し直さない
    expect(await f.done(9821, 2, "fixed", fix.token as string)).toBe(200);
    await f.settle();
    await f.webhook(queueCheckRun(9821, pr, sha, "Dequeued — checks failed"));
    await f.settle();
    expect(fires(f, 9821)).toHaveLength(2);
  });

  it("列で待っているだけ・人が外した・列のチェックが無い → 起動しない（Approve 待ちのまま）。待っている題の出来事では見直さない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9822);
    const sha = SHA(9822);
    const pr = pullOf(f, 9822)?.number ?? 0;
    const before = await reviews(9822);
    queueChecks(f, sha, "Waiting for queue conditions to match");
    await f.webhook(queueCheckRun(9822, pr, sha, "Waiting for queue conditions to match"));
    await f.settle();
    expect(await reviews(9822), "待っている題の出来事では見直さない").toBe(before);
    for (const title of [
      "Waiting for queue conditions to match",
      "Dequeued — pull request dequeued",
      undefined,
    ]) {
      queueChecks(f, sha, title);
      await label(f, 9822, ["status:ready", "implement:auto", "status:in-progress"]);
      await f.settle();
      expect(await f.planOf(9822), String(title)).toMatchObject({ phase: "approve-wait" });
    }
    expect(fires(f, 9822)).toHaveLength(1);
  });
});
