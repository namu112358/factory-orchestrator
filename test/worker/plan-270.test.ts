/**
 * Approve 待ちで止まった AI が作った PR を、受け口からオーケストレーター・偽の GitHub まで通して確かめる。
 * - 土台が進む（土台へ向けた PR のマージ・土台への送り）と、開いた PR のある Issue（レビュー待ち・Approve 待ち）だけを見直す。
 *   衝突していれば直しの回を起動する。同じマージの出来事が重なっても、見直しは Issue ごとに 1 回
 * - マージの列のチェックが「列のテストで落ちて外れた」を示していたら、直しの回を起動する。待っているだけ・列のチェックが無い
 *   ときは起動しない
 * 値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_CONFLICT_RECHECK_MS,
  MAX_CONFLICT_RECHECKS,
} from "../../src/director/core/plan-ledger.ts";
import { BASE_MOVED_DELAY_MS } from "../../src/director/plan.ts";
import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/flow/core/rules.ts";
import { MERGIFY } from "../../src/repository/core/merge-queue.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { pullRequest } from "./support/inputs.ts";
import {
  approvable,
  fires,
  implemented,
  label,
  poke,
  pullOf,
  SHA,
  start,
} from "./support/plan-flow.ts";
import { clearRecords, count } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 見直しの記録 plan_shadow の api_calls の和 */
const reads = (issue: number) =>
  count(
    "SELECT COALESCE(SUM(api_calls), 0) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'",
    issue,
  );
/** 見直しの記録の行の数 */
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
      id: 700_000 + pr,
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

describe("土台が進んだら、開いた PR のある Issue を見直す（Issue #270）", () => {
  it("土台へ向けた PR のマージと土台への送り → 衝突した Approve 待ちは直しの回を起動。レビュー待ちは 1 回だけ見直し、PR の無い Issue は見直さない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9801);
    await implemented(f, 9802);
    // PR の無い Issue（人が進めている）
    await label(f, 9803, ["next:human"]);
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
    expect((await f.webhook(pushTo("main"))).status).toBe(200);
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
    ).toBeLessThanOrEqual(6);
    expect((await reviews(9803)) - before[9803], "PR の無い Issue は見直さない").toBe(0);
    expect((await reads(9803)) - readsBefore[9803]).toBe(0);
  });

  it("土台でないブランチへの送り・土台のブランチを消した送りでは見直さない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9811);
    const before = await reviews(9811);
    await f.webhook(pushTo("feature/x"));
    await f.webhook(pushTo("main", true));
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
      await label(f, 9822, ["next:implement", "state:working"]);
      await f.settle();
      expect(await f.planOf(9822), String(title)).toMatchObject({ phase: "approve-wait" });
    }
    expect(fires(f, 9822)).toHaveLength(1);
  });
});

describe("土台が進んだ直後、GitHub が衝突を計算中（mergeable が null・unknown）のとき（Issue #270）", () => {
  const setMergeable = (f: Factory, issue: number, state: "dirty" | "unknown" | "clean") => {
    const pull = pullOf(f, issue);
    if (!pull) throw new Error("PR がありません");
    pull.mergeable = state === "dirty" ? false : state === "unknown" ? null : true;
    pull.mergeableState = state;
  };

  it("計算中なら少し後にもう一度見直し、衝突と読めたら直しの回を起動する", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9831);
    setMergeable(f, 9831, "unknown");
    await f.webhook(pushTo("main"));
    await f.advance(BASE_MOVED_DELAY_MS);
    await f.settle();
    expect(await f.planOf(9831), "計算中は起動しない").toMatchObject({ phase: "approve-wait" });
    expect(fires(f, 9831)).toHaveLength(1);
    // GitHub が計算し終えた（衝突）。出来事は届かないが、読み直しの合図で見直す
    setMergeable(f, 9831, "dirty");
    await f.advance(DEFAULT_CONFLICT_RECHECK_MS);
    await f.settle();
    expect(await f.planOf(9831)).toMatchObject({ turn: "ai", run: 2, job: "fix" });
    expect(fires(f, 9831)).toHaveLength(2);
  });

  it("計算中が続いても、読み直しは上限の回数でやめる（毎時の突き合わせに任せる）", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9832);
    setMergeable(f, 9832, "unknown");
    const before = await reviews(9832);
    await f.webhook(pushTo("main"));
    await f.advance(BASE_MOVED_DELAY_MS);
    await f.settle();
    for (let i = 0; i < MAX_CONFLICT_RECHECKS + 3; i++) {
      await f.advance(DEFAULT_CONFLICT_RECHECK_MS);
      await f.settle();
    }
    expect((await reviews(9832)) - before, "土台が進んだ見直し 1 回と、読み直しの上限まで").toBe(
      1 + MAX_CONFLICT_RECHECKS,
    );
    expect(fires(f, 9832)).toHaveLength(1);
  });

  it("衝突して直しの待ちにいた PR は、計算中を読んでもレビュー待ち・Approve 待ちに戻さない。少し後に衝突と読めれば直しの待ちのまま", async () => {
    const f = await Factory.create("live");
    // 全体の枠を 1 にし、ほかの Issue の実装で枠を埋める（直しの回は枠が空くまで待つ）
    f.extraVars = { WIP_LIMIT_TOTAL: "1" };
    await approvable(f, 9833);
    await start(f, 9834);
    setMergeable(f, 9833, "dirty");
    await poke(f, 9833);
    await f.settle();
    expect(await f.planOf(9833)).toMatchObject({ phase: "fix-wait", job: "fix" });
    expect(fires(f, 9833)).toHaveLength(1);
    // ほかの PR がマージされて土台が進み、GitHub が計算し直している
    setMergeable(f, 9833, "unknown");
    await poke(f, 9833);
    await f.settle();
    expect(await f.planOf(9833), "計算中だけを理由に戻さない").toMatchObject({ phase: "fix-wait" });
    setMergeable(f, 9833, "dirty");
    await f.advance(DEFAULT_CONFLICT_RECHECK_MS);
    await f.settle();
    expect(await f.planOf(9833)).toMatchObject({ phase: "fix-wait" });
    expect(fires(f, 9833), "枠が空くまで起動しない").toHaveLength(1);
  });

  /** 次の見直しに控えた、衝突を読んだ頭の commit */
  const keptConflict = (f: Factory, issue: number) =>
    runInDurableObject(
      f.stub,
      (_, state) =>
        state.storage.sql
          .exec<{ conflict_sha: string | null }>(
            "SELECT conflict_sha FROM plan_issues WHERE issue = ?",
            issue,
          )
          .one().conflict_sha,
    );

  it("衝突していないと読んだら控えを消す。その後に計算中を読んでも、直しの待ちに戻さない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_TOTAL: "1" };
    await approvable(f, 9835);
    await start(f, 9836);
    setMergeable(f, 9835, "dirty");
    await poke(f, 9835);
    await f.settle();
    expect(await f.planOf(9835)).toMatchObject({ phase: "fix-wait" });
    expect(await keptConflict(f, 9835)).toBe(SHA(9835));
    setMergeable(f, 9835, "clean");
    await poke(f, 9835);
    await f.settle();
    expect(await keptConflict(f, 9835)).toBeNull();
    setMergeable(f, 9835, "unknown");
    await poke(f, 9835);
    await f.settle();
    expect(await f.planOf(9835)).toMatchObject({ phase: "approve-wait" });
  });

  it("開いた PR が無くなったら控えを消す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_TOTAL: "1" };
    await approvable(f, 9837);
    await start(f, 9838);
    setMergeable(f, 9837, "dirty");
    await poke(f, 9837);
    await f.settle();
    expect(await keptConflict(f, 9837)).toBe(SHA(9837));
    const pull = pullOf(f, 9837);
    if (pull) pull.state = "closed";
    await poke(f, 9837);
    await f.settle();
    expect(await keptConflict(f, 9837)).toBeNull();
  });
});
