/**
 * 直す仕事（Issue #51）を、受け口から指揮・キュー・/claim・/done まで、端から端まで流す。
 * 外は偽の /fire と偽の GitHub だけ（test/worker/support/factory.ts）。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import readyToLaunch from "../../queries/ready-to-launch.sql?raw";
import {
  AI_DEADLINE_MS,
  MAX_FIXES,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
} from "../../src/core/rules.ts";
import {
  clearRecords,
  Factory,
  issueLabel,
  MIN,
  pullRequest,
  pullRepos,
  rows,
  T0,
} from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const prOf = (issue: number) => 900 + (issue % 100);

/**
 * GitHub の Webhook の本文（チェックが終わった）。ブランチは `claude/issue-<番号>`。
 * sha はチェックの commit、prHead はその時の PR の頭（本物では、出来事を送った時の PR の頭が入る）
 */
const checkRun = (
  issue: number,
  name: string,
  conclusion: string,
  at: number,
  slug: string,
  sha = SHA1,
  prHead = sha,
) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      name,
      conclusion,
      status: "completed",
      head_sha: sha,
      completed_at: new Date(at).toISOString(),
      app: { slug },
      pull_requests: [
        {
          number: prOf(issue),
          head: { ref: `claude/issue-${issue}`, sha: prHead, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    },
    sender: { login: `${slug}[bot]` },
  },
});
const pullfrog = (issue: number, conclusion: string, at: number, sha = SHA1) =>
  checkRun(issue, PULLFROG_CHECK_NAME, conclusion, at, PULLFROG_APP_SLUG, sha);
const ci = (issue: number, conclusion: string, at: number, sha = SHA1) =>
  checkRun(issue, "check", conclusion, at, "github-actions", sha);

/** status:ready から実装の回 1 を取り、PR を作って外の番にする */
async function opened(f: Factory, issue: number): Promise<void> {
  // 偽の GitHub に、実装の Routine が作った draft の PR を置く
  f.github.pulls.push({
    number: prOf(issue),
    ref: `claude/issue-${issue}`,
    sha: SHA1,
    state: "open",
    draft: true,
    mergedAt: null,
  });
  f.github.addLabel(issue, "status:ready");
  f.github.addLabel(issue, "implement:auto");
  await f.webhook(issueLabel(issue, "status:ready", f.now));
  await f.pump();
  const implement = await f.claim(issue, 1);
  expect(implement).toMatchObject({ claimed: true, job: "implement" });
  await f.webhook(pullRequest(issue, 900 + (issue % 100), f.now + 1000, "opened"));
  expect(await f.done(issue, 1, "pr-created", implement.token as string)).toBe(200);
  expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });
}

const pullOf = (f: Factory, issue: number) => f.github.pulls.find((p) => p.number === prOf(issue));

describe("指摘 → 直し → 通過 → Ready → マージ", () => {
  it("Pullfrog の失敗で fix を起動し、fixed で外の番、頭の commit で両方が通って Ready、マージで終わり", async () => {
    const f = await Factory.create("live");
    await opened(f, 6001);

    await f.advance(5 * MIN);
    expect((await f.webhook(pullfrog(6001, "failure", f.now))).status).toBe(200);
    expect(await f.stateOf(6001)).toMatchObject({ turn: "ai", run: 2, work: "fix", fixes: 1 });
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 6001, run: 2, job: "fix" }]);
    await f.pump();
    expect(f.fire.calls, "偽の /fire を、実装と直しの 2 回呼んだ").toHaveLength(2);

    const fix = await f.claim(6001, 2, "session-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    // 直しの回の間に届いた CI の失敗は、その回の直しが読む（もう 1 回は起動しない）
    await f.webhook(ci(6001, "failure", f.now));
    expect(await f.stateOf(6001)).toMatchObject({ turn: "ai", run: 2, claimed: true });

    // 直しの Routine が、生存を知らせながら作業し、draft のまま新しい commit を送った
    await f.advanceWorking(f.now + 20 * MIN, [[6001, 2]]);
    const pull = pullOf(f, 6001);
    if (pull) pull.sha = SHA2;
    expect(await f.done(6001, 2, "fixed", fix.token as string)).toBe(200);
    expect(await f.stateOf(6001)).toMatchObject({
      turn: "outside",
      run: 2,
      fixes: 1,
      passed: false,
    });

    // 直す前の commit の成功が遅れて届いても、数えない
    await f.advance(MIN);
    await f.webhook(checkRun(6001, "check", "success", f.now, "github-actions", SHA1, SHA2));
    expect(await f.stateOf(6001)).toMatchObject({ ciSha: null });

    await f.advance(4 * MIN);
    await f.webhook(ci(6001, "success", f.now, SHA2));
    expect(await f.stateOf(6001)).toMatchObject({ ciSha: SHA2, passed: false });
    expect(f.readyQueue).toHaveLength(0);
    await f.webhook(pullfrog(6001, "success", f.now + 1000, SHA2));
    expect(await f.stateOf(6001)).toMatchObject({ turn: "outside", passed: true });
    expect(f.readyQueue.map((m) => m.body)).toEqual([
      { kind: "ready", issue: 6001, pr: 901, sha: SHA2 },
    ]);
    await f.pump();
    expect(pullOf(f, 6001)?.draft, "指揮が Ready にした").toBe(false);
    expect(f.github.writes.filter((w) => w.path === "/graphql")).toHaveLength(1);

    // Ready にしたので、GitHub が ready_for_review を送ってくる。マージ待ちは消えない
    const readyAt = new Date(f.now + 2000).toISOString();
    await f.webhook({
      event: "pull_request",
      payload: {
        action: "ready_for_review",
        pull_request: {
          number: 901,
          created_at: readyAt,
          updated_at: readyAt,
          merged: false,
          head: { ref: "claude/issue-6001", sha: SHA2, repo: pullRepos().headRepo },
          base: pullRepos().base,
        },
        sender: { login: "factory-writer" },
      },
    });
    expect(await f.stateOf(6001)).toMatchObject({ turn: "outside", passed: true, ciSha: SHA2 });

    await f.advance(5 * MIN);
    await f.webhook(pullRequest(6001, 901, f.now, "merged"));
    expect(await f.stateOf(6001)).toMatchObject({ turn: "done", passed: false });

    expect(
      await rows<{ from_turn: string; to_turn: string; reason: string; run: number; work: string }>(
        "SELECT from_turn, to_turn, reason, run, work FROM turn_transitions WHERE issue = 6001 ORDER BY rowid",
      ),
    ).toEqual([
      { from_turn: "human", to_turn: "waiting", reason: "ready", run: 0, work: "implement" },
      { from_turn: "waiting", to_turn: "ai", reason: "gate", run: 1, work: "implement" },
      { from_turn: "ai", to_turn: "outside", reason: "pr-opened", run: 1, work: "implement" },
      { from_turn: "outside", to_turn: "ai", reason: "review-changes", run: 2, work: "fix" },
      { from_turn: "ai", to_turn: "outside", reason: "done:fixed", run: 2, work: "fix" },
      { from_turn: "outside", to_turn: "done", reason: "merged", run: 2, work: "fix" },
    ]);
    expect(
      await rows("SELECT run, outcome, result FROM routine_dones WHERE issue = 6001 ORDER BY run"),
    ).toEqual([
      { run: 1, outcome: "pr-created", result: "accepted" },
      { run: 2, outcome: "fixed", result: "accepted" },
    ]);
    expect(
      await rows(
        "SELECT run, job FROM routine_claims WHERE issue = 6001 AND claimed = 1 ORDER BY run",
      ),
    ).toEqual([
      { run: 1, job: "implement" },
      { run: 2, job: "fix" },
    ]);
    expect(
      await rows(
        "SELECT type, pr, sha, shadow FROM director_actions WHERE issue = 6001 AND type = 'ready'",
      ),
    ).toEqual([{ type: "ready", pr: 901, sha: SHA2, shadow: 0 }]);
  });

  it("Ready を頼んだ後に PR の頭が替わっていたら、Ready にしない（古い頼み）", async () => {
    const f = await Factory.create("live");
    await opened(f, 6008);
    await f.advance(5 * MIN);
    await f.webhook(ci(6008, "success", f.now));
    await f.webhook(pullfrog(6008, "success", f.now + 1000));
    expect(f.readyQueue).toHaveLength(1);
    const pull = pullOf(f, 6008);
    if (pull) pull.sha = SHA2;
    await f.pump();
    expect(pullOf(f, 6008)?.draft).toBe(true);
    expect(f.github.writes.filter((w) => w.path === "/graphql")).toHaveLength(0);
  });

  it("影のときは、両方が通っても Ready にしない（頼みは記録だけ）", async () => {
    const f = await Factory.create("shadow");
    f.github.pulls.push({
      number: 909,
      ref: "claude/issue-6009",
      sha: SHA1,
      state: "open",
      draft: true,
      mergedAt: null,
    });
    // 影の間でも番は進む（関門 → 回を取る → PR）
    await f.webhook(issueLabel(6009, "status:ready", T0));
    const implement = await f.claim(6009, 1);
    await f.webhook(pullRequest(6009, 909, T0 + 1000, "opened"));
    expect(await f.done(6009, 1, "pr-created", implement.token as string)).toBe(200);
    await f.advance(5 * MIN);
    await f.webhook(ci(6009, "success", f.now));
    await f.webhook(pullfrog(6009, "success", f.now + 1000));
    expect(await f.stateOf(6009)).toMatchObject({ passed: true });
    expect(f.readyQueue).toHaveLength(0);
    await f.pump();
    expect(pullOf(f, 6009)?.draft).toBe(true);
    expect(
      await rows("SELECT type, shadow FROM director_actions WHERE issue = 6009 AND type = 'ready'"),
    ).toEqual([{ type: "ready", shadow: 1 }]);
  });

  it(`CI の失敗で直しを ${MAX_FIXES} 回した後にまた失敗したら、人の番にして status:needs-human を写す`, async () => {
    const f = await Factory.create("live");
    await opened(f, 6002);
    for (let i = 0; i < MAX_FIXES; i++) {
      await f.advance(5 * MIN);
      await f.webhook(ci(6002, "failure", f.now));
      const run = 2 + i;
      expect(await f.stateOf(6002)).toMatchObject({ turn: "ai", run, work: "fix", fixes: i + 1 });
      await f.pump();
      const fix = await f.claim(6002, run);
      expect(fix).toMatchObject({ claimed: true, job: "fix" });
      expect(await f.done(6002, run, "fixed", fix.token as string)).toBe(200);
    }
    await f.advance(5 * MIN);
    await f.webhook(ci(6002, "failure", f.now));
    expect(await f.stateOf(6002)).toMatchObject({ turn: "human", run: 1 + MAX_FIXES });
    await f.pump();
    expect(f.github.labelsOf(6002)).toEqual(["implement:auto", "needs:help"]);
  });

  it("古い回の fixed は 409 で受けない（期限切れで出し直した後）", async () => {
    const f = await Factory.create("live");
    await opened(f, 6003);
    await f.advance(5 * MIN);
    await f.webhook(pullfrog(6003, "failure", f.now));
    expect(await f.stateOf(6003)).toMatchObject({ turn: "ai", run: 2, work: "fix" });
    await f.pump();
    const fix = await f.claim(6003, 2);
    // 取った後に黙り、期限切れで直しの回 3 を出し直す
    await f.advance(AI_DEADLINE_MS + MIN);
    expect(await f.stateOf(6003)).toMatchObject({ turn: "ai", run: 3, work: "fix" });
    expect(await f.done(6003, 2, "fixed", fix.token as string)).toBe(409);
    expect(await f.stateOf(6003)).toMatchObject({ turn: "ai", run: 3, work: "fix" });
  });

  it("Pullfrog の App でないものが付けた pullfrog-approval・実行そのもののチェック pullfrog では動かない", async () => {
    const f = await Factory.create("live");
    await opened(f, 6004);
    await f.advance(5 * MIN);
    await f.webhook(checkRun(6004, PULLFROG_CHECK_NAME, "failure", f.now, "someone-else"));
    await f.webhook(checkRun(6004, "pullfrog", "success", f.now, PULLFROG_APP_SLUG));
    expect(await f.stateOf(6004)).toMatchObject({ turn: "outside", run: 1, reviewSha: null });
  });
});

describe("指揮が写した status:* の出来事（GITHUB_WRITE_LOGIN）", () => {
  it("送り手が指揮のアカウントなら、github_events に own = 1 で残し、番の出来事にしない", async () => {
    const f = await Factory.create("live");
    f.selfLogin = "factory-writer";
    const own = issueLabel(6005, "status:ready", T0);
    const echo = { ...own, payload: { ...own.payload, sender: { login: "factory-writer" } } };
    expect((await f.webhook(echo)).status).toBe(200);
    expect(await f.stateOf(6005)).toBeUndefined();
    expect(await f.webhook(issueLabel(6005, "status:ready", T0 + 1000))).toMatchObject({
      status: 200,
    });
    expect(await f.stateOf(6005)).toMatchObject({ turn: "ai", run: 1 });
    expect(
      await rows(
        "SELECT sender, own FROM github_events WHERE issue = 6005 AND label = 'status:ready' ORDER BY received_at, sender",
      ),
    ).toEqual([
      { sender: "factory-writer", own: 1 },
      { sender: "someone", own: 0 },
    ]);
  });

  it("着手の合図の数（queries/ready-to-launch.sql）は、指揮が写した status:ready を数えない", async () => {
    const f = await Factory.create("live");
    f.selfLogin = "factory-writer";
    const own = issueLabel(6006, "status:ready", T0);
    await f.webhook({ ...own, payload: { ...own.payload, sender: { login: "factory-writer" } } });
    await f.webhook(issueLabel(6007, "status:ready", T0));
    const result = await env.DB.prepare(readyToLaunch).first<{ ready_events: number }>();
    expect(result?.ready_events).toBe(1);
  });
});
