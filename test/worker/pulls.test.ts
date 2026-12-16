/**
 * PR・PR の版・チェック・レビューの表（Issue #79）を、受け口から指揮・D1 まで、端から端まで流す。
 * 外は偽の /fire と偽の GitHub だけ（test/worker/support/factory.ts）。Pullfrog の本文は短い作り物。
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import rebuildChecks from "../../queries/rebuild-check-results.sql?raw";
import rebuildRevisions from "../../queries/rebuild-pr-revisions.sql?raw";
import rebuildPulls from "../../queries/rebuild-pull-requests.sql?raw";
import rebuildReviews from "../../queries/rebuild-reviews.sql?raw";
import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/core/rules.ts";
import { clearRecords, Factory, issueLabel, MIN, pullRepos, rows } from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const iso = (t: number) => new Date(t).toISOString();
let ids = 0;

/** PR の Webhook の本文（題・本文は入れない） */
const pullEvent = (
  issue: number,
  pr: number,
  action: string,
  at: number,
  o: {
    sha?: string;
    draft?: boolean;
    state?: "open" | "closed";
    merged?: boolean;
    size?: [number, number, number];
    /** PR を作った時刻（既定は at） */
    created?: number;
  } = {},
) => {
  const [additions, deletions, changedFiles] = o.size ?? [10, 2, 1];
  const merged = o.merged ?? false;
  const closed = o.state === "closed";
  return {
    event: "pull_request",
    payload: {
      action,
      pull_request: {
        number: pr,
        state: o.state ?? "open",
        draft: o.draft ?? true,
        user: { login: "routine-maker", type: "User" },
        created_at: iso(o.created ?? at),
        updated_at: iso(at),
        closed_at: closed ? iso(at) : null,
        merged,
        merged_at: merged ? iso(at) : null,
        merge_commit_sha: "m".repeat(40),
        additions,
        deletions,
        changed_files: changedFiles,
        head: { ref: `claude/issue-${issue}`, sha: o.sha ?? SHA1, repo: pullRepos().headRepo },
        base: pullRepos().base,
      },
      sender: { login: "routine-maker" },
    },
  };
};

/** 終わったチェックの Webhook の本文 */
const checkEvent = (
  issue: number,
  pr: number,
  name: string,
  slug: string,
  conclusion: string,
  at: number,
  sha: string,
  id = ++ids + 10_000,
) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      id,
      name,
      conclusion,
      status: "completed",
      head_sha: sha,
      started_at: iso(at - 2 * MIN),
      completed_at: iso(at),
      app: { slug },
      pull_requests: [
        {
          number: pr,
          head: { ref: `claude/issue-${issue}`, sha, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    },
    sender: { login: `${slug}[bot]` },
  },
});
const ci = (issue: number, pr: number, conclusion: string, at: number, sha: string, id?: number) =>
  checkEvent(issue, pr, "check", "github-actions", conclusion, at, sha, id);
const approval = (issue: number, pr: number, conclusion: string, at: number, sha: string) =>
  checkEvent(issue, pr, PULLFROG_CHECK_NAME, PULLFROG_APP_SLUG, conclusion, at, sha);

/** Pullfrog のレビュー（本物の書式を元にした短い作り物） */
const BODY = {
  blocking: "> [!IMPORTANT]\n> 1 つ直す所がある。\n\n### Non-blocking\n\n- **細かい点。** 説明。\n",
  clear: "> ✅ 新しい指摘はありません。\n",
};
const reviewEvent = (
  issue: number,
  pr: number,
  at: number,
  sha: string,
  body: string,
  state = "commented",
  id = ++ids + 20_000,
) => ({
  event: "pull_request_review",
  payload: {
    action: "submitted",
    review: {
      id,
      state,
      body,
      commit_id: sha,
      submitted_at: iso(at),
      user: { login: "pullfrog[bot]", type: "Bot" },
      author_association: "NONE",
    },
    pull_request: {
      number: pr,
      head: { ref: `claude/issue-${issue}`, sha, repo: pullRepos().headRepo },
      base: pullRepos().base,
    },
    sender: { login: "pullfrog[bot]" },
  },
});

/** status:ready から実装の回 1 を取る（AI の番で取られたまま） */
async function implementing(f: Factory, issue: number): Promise<string> {
  f.github.addLabel(issue, "status:ready");
  f.github.addLabel(issue, "implement:auto");
  await f.webhook(issueLabel(issue, "status:ready", f.now));
  await f.pump();
  const claim = await f.claim(issue, 1);
  expect(claim).toMatchObject({ claimed: true, job: "implement" });
  return claim.token as string;
}

const tableRows = (table: string, order: string) =>
  rows(`SELECT * FROM ${table} ORDER BY ${order}`);

describe("起票 → 実装 → PR → チェックが落ちる → 直し → 通る → Ready → マージ", () => {
  it("pull_requests 1 行・pr_revisions 2 行（積んだ回が実装と直し）・チェックとレビューが合い、review_rounds が 2 行を返す", async () => {
    const f = await Factory.create("live");
    const issue = 7901;
    const pr = 7911;
    const token1 = await implementing(f, issue);

    // 実装の Routine が draft の PR を作った（AI の番で回 1 を取ったまま、PR の出来事が届く）
    f.github.pulls.push({
      number: pr,
      ref: `claude/issue-${issue}`,
      sha: SHA1,
      state: "open",
      draft: true,
      mergedAt: null,
    });
    const openedAt = f.now + 1000;
    await f.webhook(pullEvent(issue, pr, "opened", openedAt, { size: [120, 8, 5] }));
    expect(await f.done(issue, 1, "pr-created", token1)).toBe(200);
    expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });

    // CI が落ち、Pullfrog が止める指摘を出した → 直しの回 2
    await f.advance(5 * MIN);
    const ciFail = ci(issue, pr, "failure", f.now, SHA1);
    await f.webhook(ciFail);
    await f.webhook(reviewEvent(issue, pr, f.now + 1000, SHA1, BODY.blocking));
    await f.webhook(approval(issue, pr, "failure", f.now + 2000, SHA1));
    expect(await f.stateOf(issue)).toMatchObject({ turn: "ai", run: 2, work: "fix" });
    await f.pump();
    const fix = await f.claim(issue, 2, "session-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });

    // 直しの Routine が commit を送り、すぐに fixed で終えた（docs/jobs/fix.md の 7）。synchronize の Webhook は
    // fixed の後に届く（番の出来事にならないが、版として残り、/done の後 10 分の内なので直しの回の版になる）
    await f.advanceWorking(f.now + 10 * MIN, [[issue, 2]]);
    const pull = f.github.pulls.find((p) => p.number === pr);
    if (pull) pull.sha = SHA2;
    expect(await f.done(issue, 2, "fixed", fix.token as string)).toBe(200);
    expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 2, claimed: false });
    await f.webhook(
      pullEvent(issue, pr, "synchronize", f.now + 2000, {
        sha: SHA2,
        size: [130, 9, 6],
        created: openedAt,
      }),
    );

    // 頭の commit で両方が通る → Ready → マージ
    await f.advance(5 * MIN);
    await f.webhook(ci(issue, pr, "success", f.now, SHA2));
    await f.webhook(reviewEvent(issue, pr, f.now + 500, SHA2, BODY.clear, "approved"));
    await f.webhook(approval(issue, pr, "success", f.now + 1000, SHA2));
    expect(await f.stateOf(issue)).toMatchObject({ passed: true });
    await f.pump();
    const readyAt = f.now + 2000;
    await f.webhook(
      pullEvent(issue, pr, "ready_for_review", readyAt, {
        sha: SHA2,
        draft: false,
        size: [130, 9, 6],
        created: openedAt,
      }),
    );
    await f.advance(5 * MIN);
    const mergedAt = f.now;
    await f.webhook(
      pullEvent(issue, pr, "closed", mergedAt, {
        sha: SHA2,
        draft: false,
        state: "closed",
        merged: true,
        size: [130, 9, 6],
        created: openedAt,
      }),
    );
    expect(await f.stateOf(issue)).toMatchObject({ turn: "done" });

    // CI のチェックの同じ配送の送り直しと、同じチェックの ID の別の配送（GitHub の流し直し）でも、行は 1 つ
    const resent = await f.webhook(ciFail, "resent-delivery");
    expect(resent.status).toBe(200);
    await f.webhook(ciFail, "resent-delivery");

    expect(await rows("SELECT * FROM pull_requests")).toEqual([
      {
        repository: "test-owner/test-repo",
        pr,
        issue,
        head_ref: `claude/issue-${issue}`,
        author: "routine-maker",
        opened_at: openedAt,
        ready_at: readyAt,
        merged_at: mergedAt,
        closed_at: mergedAt,
        merge_sha: "m".repeat(40),
        updated_at: mergedAt,
      },
    ]);
    expect(
      await rows(
        "SELECT pr, sha, seq, issue, run, additions, deletions, changed_files FROM pr_revisions ORDER BY seq",
      ),
    ).toEqual([
      { pr, sha: SHA1, seq: 1, issue, run: 1, additions: 120, deletions: 8, changed_files: 5 },
      { pr, sha: SHA2, seq: 2, issue, run: 2, additions: 130, deletions: 9, changed_files: 6 },
    ]);
    expect(
      await rows("SELECT pr, sha, name, app_slug, conclusion FROM check_results ORDER BY id"),
    ).toEqual([
      { pr, sha: SHA1, name: "check", app_slug: "github-actions", conclusion: "failure" },
      { pr, sha: SHA1, name: PULLFROG_CHECK_NAME, app_slug: "pullfrog", conclusion: "failure" },
      { pr, sha: SHA2, name: "check", app_slug: "github-actions", conclusion: "success" },
      { pr, sha: SHA2, name: PULLFROG_CHECK_NAME, app_slug: "pullfrog", conclusion: "success" },
    ]);
    expect(
      await rows(
        `SELECT pr, sha, reviewer_kind, state, blocking_count, nonblocking_count, parsed
         FROM reviews ORDER BY id`,
      ),
    ).toEqual([
      {
        pr,
        sha: SHA1,
        reviewer_kind: "pullfrog",
        state: "commented",
        blocking_count: 1,
        nonblocking_count: 1,
        parsed: 1,
      },
      {
        pr,
        sha: SHA2,
        reviewer_kind: "pullfrog",
        state: "approved",
        blocking_count: 0,
        nonblocking_count: 0,
        parsed: 1,
      },
    ]);
    expect(
      await rows(
        `SELECT seq, run, additions, check_conclusion, check_ms, pullfrog_conclusion,
                blocking_count, nonblocking_count
         FROM review_rounds WHERE pr = ? ORDER BY seq`,
        pr,
      ),
    ).toEqual([
      {
        seq: 1,
        run: 1,
        additions: 120,
        check_conclusion: "failure",
        check_ms: 2 * MIN,
        pullfrog_conclusion: "failure",
        blocking_count: 1,
        nonblocking_count: 1,
      },
      {
        seq: 2,
        run: 2,
        additions: 130,
        check_conclusion: "success",
        check_ms: 2 * MIN,
        pullfrog_conclusion: "success",
        blocking_count: 0,
        nonblocking_count: 0,
      },
    ]);
    // github_events に、commit と差分の大きさの列が入る
    expect(
      await rows(
        `SELECT event, action, sha, additions, deletions, changed_files FROM github_events
         WHERE pr = ? AND event = 'pull_request' ORDER BY received_at`,
        pr,
      ),
    ).toContainEqual({
      event: "pull_request",
      action: "synchronize",
      sha: SHA2,
      additions: 130,
      deletions: 9,
      changed_files: 6,
    });

    // 4 つの表は、github_events から作り直せる（作り直しの問い合わせの答えが、指揮が書いた行と同じ）
    expect((await env.DB.prepare(rebuildPulls).all()).results).toEqual(
      await tableRows("pull_requests", "pr"),
    );
    expect((await env.DB.prepare(rebuildRevisions).all()).results).toEqual(
      await tableRows("pr_revisions", "pr, seq"),
    );
    expect((await env.DB.prepare(rebuildChecks).all()).results).toEqual(
      await tableRows("check_results", "id"),
    );
    expect((await env.DB.prepare(rebuildReviews).all()).results).toEqual(
      await tableRows("reviews", "id"),
    );
  });
});

describe("順の入れ替わり・重複", () => {
  it("チェックとレビューが PR の出来事より先に届いても、行が落ちない。同じ出来事が 2 回届いても 1 行", async () => {
    const f = await Factory.create("live");
    const issue = 7902;
    const pr = 7912;
    const at = f.now;
    const check = ci(issue, pr, "success", at, SHA1);
    const review = reviewEvent(issue, pr, at, SHA1, BODY.clear, "approved");
    await f.webhook(check, "early-check");
    await f.webhook(review, "early-review");
    await f.webhook(pullEvent(issue, pr, "opened", at - MIN, { size: [5, 1, 1] }), "late-pr");
    // 同じ配送の送り直し・同じ ID の別の配送
    await f.webhook(check, "early-check");
    await f.webhook(check, "early-check-again");
    await f.webhook(review, "early-review-again");
    await f.webhook(pullEvent(issue, pr, "opened", at - MIN, { size: [5, 1, 1] }), "late-pr");

    expect(await rows("SELECT pr, issue FROM pull_requests")).toEqual([{ pr, issue }]);
    expect(await rows("SELECT pr, sha, seq, issue, run, additions FROM pr_revisions")).toEqual([
      { pr, sha: SHA1, seq: 1, issue, run: null, additions: 5 },
    ]);
    expect(await rows("SELECT pr, sha, conclusion FROM check_results")).toEqual([
      { pr, sha: SHA1, conclusion: "success" },
    ]);
    expect(await rows("SELECT pr, sha, state FROM reviews")).toEqual([
      { pr, sha: SHA1, state: "approved" },
    ]);
  });

  it("古い PR の出来事が後から届いても、閉じた PR を開き直さない（updated_at の新しいほうを残す）", async () => {
    const f = await Factory.create("live");
    const issue = 7903;
    const pr = 7913;
    const at = f.now;
    await f.webhook(pullEvent(issue, pr, "closed", at + MIN, { state: "closed", created: at }));
    await f.webhook(pullEvent(issue, pr, "opened", at));
    expect(await rows("SELECT opened_at, closed_at FROM pull_requests")).toEqual([
      { opened_at: at, closed_at: at + MIN },
    ]);
    // 台帳の pulls も閉じたまま
    const open = await rowsInDirector(f, "SELECT pr, open FROM pulls");
    expect(open).toEqual([{ pr, open: 0 }]);
  });
});

function rowsInDirector(f: Factory, sql: string): Promise<unknown[]> {
  return runInDurableObject(f.stub, (_i, state) => state.storage.sql.exec(sql).toArray());
}

describe("閉じた PR の見分け", () => {
  it("前の PR が閉じても、今の PR が開いていれば番が動かない。今の PR が閉じたら人の番", async () => {
    const f = await Factory.create("live");
    const issue = 7904;
    const token = await implementing(f, issue);
    await f.webhook(pullEvent(issue, 7914, "opened", f.now + 1000));
    expect(await f.done(issue, 1, "pr-created", token)).toBe(200);
    expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });
    // 同じ Issue のブランチから、もう 1 つ PR が開いた（今の PR は、番号の大きい 7915）
    await f.advance(MIN);
    await f.webhook(pullEvent(issue, 7915, "opened", f.now, { sha: SHA2 }));
    expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });

    // 前の PR を人が閉じた → 番は動かない
    await f.advance(MIN);
    await f.webhook(pullEvent(issue, 7914, "closed", f.now, { state: "closed" }));
    expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });

    // 今の PR が閉じた → 今までどおり人の番（needs:help を写す）
    await f.advance(MIN);
    await f.webhook(pullEvent(issue, 7915, "closed", f.now, { sha: SHA2, state: "closed" }));
    expect(await f.stateOf(issue)).toMatchObject({ turn: "human" });
    expect(
      await rows(
        "SELECT from_turn, to_turn, reason FROM turn_transitions WHERE issue = ? AND reason = 'pr-closed'",
        issue,
      ),
    ).toEqual([{ from_turn: "outside", to_turn: "human", reason: "pr-closed" }]);
    expect(await rowsInDirector(f, "SELECT pr, issue, open FROM pulls ORDER BY pr")).toEqual([
      { pr: 7914, issue, open: 0 },
      { pr: 7915, issue, open: 0 },
    ]);
  });
});

describe("D1 への書き込みが失敗しても", () => {
  it("番の移りと起動は進み、D1 に戻ると表に書き直す", async () => {
    const f = await Factory.create("live");
    const issue = 7905;
    const pr = 7916;
    const token = await implementing(f, issue);
    await f.webhook(pullEvent(issue, pr, "opened", f.now + 1000));
    expect(await f.done(issue, 1, "pr-created", token)).toBe(200);

    f.directorDbDown = true;
    await f.advance(5 * MIN);
    const failed = await f.webhook(ci(issue, pr, "failure", f.now, SHA1));
    expect(failed.status).toBe(200);
    expect(await f.stateOf(issue)).toMatchObject({ turn: "ai", run: 2, work: "fix" });
    expect(f.fireQueue.map((m) => m.body)).toContainEqual({ issue, run: 2, job: "fix" });
    await f.pump();
    expect(f.fire.calls, "実装と直しの 2 回、起動した").toHaveLength(2);
    expect(await rows("SELECT id FROM check_results")).toEqual([]);

    f.directorDbDown = false;
    await f.advance(2 * MIN);
    expect(await rows("SELECT pr, sha, conclusion FROM check_results")).toEqual([
      { pr, sha: SHA1, conclusion: "failure" },
    ]);
    expect(await rows("SELECT pr, seq, run FROM pr_revisions")).toEqual([{ pr, seq: 1, run: 1 }]);
  });

  it("事実の記録が送り待ちに 50 件より多く溜まっても、後ろの起動の依頼は送られる", async () => {
    const f = await Factory.create("live");
    const issue = 7906;
    const pr = 7917;
    const token = await implementing(f, issue);
    await f.webhook(pullEvent(issue, pr, "opened", f.now + 1000));
    expect(await f.done(issue, 1, "pr-created", token)).toBe(200);

    f.directorDbDown = true;
    // 数えないチェック（番の出来事にならない）の完了が 60 件届く。どれも事実の記録を送り待ちに積む
    for (let i = 0; i < 60; i++) {
      await f.advance(1000);
      await f.webhook(checkEvent(issue, pr, `lint-${i}`, "other-app", "success", f.now, SHA1));
    }
    const backlog = await rowsInDirector(f, "SELECT COUNT(*) AS n FROM outbox");
    expect((backlog[0] as { n: number }).n, "送り待ちが 50 件を超える").toBeGreaterThan(50);

    await f.advance(MIN);
    await f.webhook(ci(issue, pr, "failure", f.now, SHA1));
    expect(await f.stateOf(issue)).toMatchObject({ turn: "ai", run: 2, work: "fix" });
    await f.advance(2 * MIN);
    expect(f.fireQueue.map((m) => m.body)).toContainEqual({ issue, run: 2, job: "fix" });
    await f.pump();
    expect(f.fire.calls, "実装と直しの 2 回、起動した").toHaveLength(2);

    f.directorDbDown = false;
    await f.advance(2 * MIN);
    expect(await rows("SELECT COUNT(*) AS n FROM check_results")).toEqual([{ n: 61 }]);
    expect(await rowsInDirector(f, "SELECT COUNT(*) AS n FROM outbox")).toEqual([{ n: 0 }]);
  });

  it("送り待ちの「すること」が 100 件を超えても、区切って送る（キューの sendBatch は 1 回に 100 件まで）", async () => {
    const f = await Factory.create("live");
    // キューに送れない間に溜まった形を作る: 送り待ちに、まだ送っていないラベルの写しを 120 件入れる
    await runInDurableObject(f.stub, async (_i, state) => {
      await state.storage.setAlarm(f.now);
      for (let n = 0; n < 120; n++) {
        const action = {
          type: "label",
          issue: 7950 + n,
          add: ["status:ready"],
          remove: [],
          seq: 1,
        };
        const record = {
          kind: "action",
          id: `bulk-${n}`,
          action,
          reason: "test",
          deliveryId: null,
          at: f.now,
          shadow: false,
        };
        state.storage.sql.exec("INSERT INTO outbox (record) VALUES (?)", JSON.stringify(record));
      }
    });
    await runDurableObjectAlarm(f.stub);
    expect(f.syncQueue).toHaveLength(120);
    expect(Math.max(...f.dispatchSizes), "1 回に渡す数は 100 件まで").toBeLessThanOrEqual(100);
    expect(await rowsInDirector(f, "SELECT COUNT(*) AS n FROM outbox")).toEqual([{ n: 0 }]);
    expect(await rows("SELECT COUNT(*) AS n FROM director_actions WHERE reason = 'test'")).toEqual([
      { n: 120 },
    ]);
  });
});
