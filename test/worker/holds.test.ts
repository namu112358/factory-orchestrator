/**
 * 人の番から自動の流れに戻る条件（Issue #126）を、指揮と GitHub への写しの受け手で確かめる。
 * 人待ちに入った理由を記録（turn_transitions.hold）に残し、戻らなかった理由のコメント（R7）を記録・キュー・GitHub に通す。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { toStored } from "../../src/core/phase.ts";
import type { PullFact } from "../../src/core/pulls.ts";
import type { TurnEvent } from "../../src/core/types.ts";
import { GITHUB_SYNC_QUEUE_NAME, handleGithubSyncBatch } from "../../src/dispatch.ts";
import { FakeGithub } from "./support/fake-github.ts";

let seq = 0;
const newDirector = () => env.DIRECTOR.getByName(`holds-${Date.now()}-${++seq}`);
type Stub = ReturnType<typeof newDirector>;
const send = (stub: Stub, issue: number, event: TurnEvent) =>
  stub.receive({ deliveryId: `h-${Date.now()}-${++seq}`, issue, event });
const stateOf = async (stub: Stub, issue: number) => {
  const state = (await stub.snapshot()).find((s) => s.issue === issue);
  return state && toStored(state);
};
const T = Date.now();
const A = "a".repeat(40);
const B = "b".repeat(40);
/** PR の事実（頭の commit が sha の、開いた PR） */
const pullFact = (issue: number, pr: number, sha: string, updatedAt: number): PullFact => ({
  kind: "pull",
  pr,
  issue,
  headRef: `claude/issue-${issue}`,
  headSha: sha,
  author: null,
  open: true,
  openedAt: T,
  readyAt: null,
  mergedAt: null,
  closedAt: null,
  mergeSha: null,
  additions: null,
  deletions: null,
  changedFiles: null,
  updatedAt,
});
const push = (stub: Stub, issue: number, pr: number, sha: string, at: number) =>
  stub.receive({
    deliveryId: `p-${Date.now()}-${++seq}`,
    issue,
    event: null,
    pull: pullFact(issue, pr, sha, at),
    receivedAt: at,
  });

describe("人待ちの理由の記録と、戻らなかった理由のコメント（Issue #126）", () => {
  it("人待ちに入った移りに理由を残し、係が出した人待ちはチェックが通ると Approve 待ちに戻る（R1）", async () => {
    const stub = newDirector();
    const issue = 12601;
    await send(stub, issue, { type: "ready", at: T });
    await send(stub, issue, { type: "pr-opened", at: T + 1 });
    await send(stub, issue, { type: "check-halted", at: T + 2 });
    expect(await stateOf(stub, issue)).toMatchObject({
      turn: "human",
      phase: "human",
      hold: "halted",
    });
    const head = { pr: 77, sha: A };
    await send(stub, issue, { type: "ci-passed", head, at: T + 3 });
    await send(stub, issue, { type: "review-passed", humanCheck: false, head, at: T + 4 });
    expect(await stateOf(stub, issue)).toMatchObject({
      turn: "outside",
      phase: "approval",
      pr: 77,
    });
    const rows = (
      await env.DB.prepare(
        `SELECT from_turn, to_turn, reason, hold FROM turn_transitions
         WHERE issue = ? AND reason IN ('check-halted', 'review-passed') ORDER BY at, rowid`,
      )
        .bind(issue)
        .all()
    ).results;
    expect(rows).toEqual([
      { from_turn: "outside", to_turn: "human", reason: "check-halted", hold: "halted" },
      { from_turn: "human", to_turn: "outside", reason: "review-passed", hold: null },
    ]);
  });

  it("implement:auto の無いまま needs:help を外したら、コメントの頼みを記録に残す（本文は残さない。R7）", async () => {
    const stub = newDirector();
    const issue = 12602;
    await send(stub, issue, { type: "ready", at: T });
    await send(stub, issue, { type: "pr-opened", at: T + 1 });
    await send(stub, issue, { type: "blocked", at: T + 2 });
    await send(stub, issue, { type: "resume", auto: false, ready: true, at: T + 3 });
    await send(stub, issue, { type: "resume", auto: false, ready: true, at: T + 4 });
    expect(await stateOf(stub, issue)).toMatchObject({ turn: "human", hold: "signal" });
    const rows = (
      await env.DB.prepare(
        "SELECT type, note, shadow FROM director_actions WHERE issue = ? AND type = 'comment'",
      )
        .bind(issue)
        .all()
    ).results;
    expect(rows, "1 回だけ").toEqual([{ type: "comment", note: "no-auto", shadow: 1 }]);
  });

  it("写しの受け手は、live のときだけ Issue にコメントを書き、結果を github_writes に残す", async () => {
    const github = new FakeGithub();
    const liveEnv = {
      ...env,
      DIRECTOR_MODE: "live",
      GITHUB_WRITE_TOKEN: "test-token",
      GITHUB_REPOSITORY: "owner/repo",
    } as unknown as Env;
    const deliver = async (workerEnv: Env) => {
      const batch = createMessageBatch(GITHUB_SYNC_QUEUE_NAME, [
        {
          id: `c-${++seq}`,
          timestamp: new Date(),
          body: { kind: "comment", issue: 12603, note: "no-signal" },
          attempts: 1,
        },
      ]);
      const ctx = createExecutionContext();
      await handleGithubSyncBatch(batch, workerEnv, { fetch: github.fetch });
      return getQueueResult(batch, ctx);
    };
    const shadow = await deliver(env);
    expect(shadow.explicitAcks).toHaveLength(1);
    expect(github.comments, "影では書かない").toEqual([]);
    const live = await deliver(liveEnv);
    expect(live.explicitAcks).toHaveLength(1);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0].issue).toBe(12603);
    expect(github.comments[0].body).toContain("status:ready");
    const writes = (
      await env.DB.prepare("SELECT kind, result, http_status FROM github_writes WHERE issue = ?")
        .bind(12603)
        .all()
    ).results;
    expect(writes).toEqual([{ kind: "comment", result: "written", http_status: 201 }]);

    // 5xx は書けたかが分からないので、受け直さずにあきらめる（同じコメントを 2 回書かない）
    github.failNext = { count: 1, status: 502 };
    const failed = await deliver(liveEnv);
    expect(failed.retryMessages).toEqual([]);
    expect(failed.explicitAcks).toHaveLength(1);
    // 上限（429）は書く前に断られたので、受け直す
    github.failNext = { count: 1, status: 429 };
    const limited = await deliver(liveEnv);
    expect(limited.retryMessages).toHaveLength(1);
    const results = (
      await env.DB.prepare(
        "SELECT result, http_status FROM github_writes WHERE issue = ? ORDER BY at, rowid",
      )
        .bind(12603)
        .all()
    ).results;
    expect(results.slice(1)).toEqual([
      { result: "gave-up", http_status: 502 },
      { result: "retry", http_status: 429 },
    ]);
    expect(github.comments, "書いたのは 1 回だけ").toHaveLength(1);
  });

  it("Approve 待ちの PR に新しい commit が積まれたら、通った印を消してレビュー待ちに戻る", async () => {
    const stub = newDirector();
    const issue = 12604;
    await send(stub, issue, { type: "ready", at: T });
    await push(stub, issue, 78, A, T + 1);
    await send(stub, issue, { type: "pr-opened", at: T + 2 });
    await send(stub, issue, { type: "ci-passed", head: { pr: 78, sha: A }, at: T + 3 });
    await send(stub, issue, {
      type: "review-passed",
      humanCheck: false,
      head: { pr: 78, sha: A },
      at: T + 4,
    });
    expect(await stateOf(stub, issue)).toMatchObject({ phase: "approval" });
    await push(stub, issue, 78, A, T + 5);
    expect(await stateOf(stub, issue), "頭が同じなら動かない").toMatchObject({ phase: "approval" });
    await push(stub, issue, 78, B, T + 6);
    expect(await stateOf(stub, issue)).toMatchObject({
      phase: "reviewing",
      ciSha: null,
      reviewSha: null,
    });
  });

  it("古い頭の PR の事実が遅れて届いても（台帳より古い配達）、Approve 待ちの通った印を消さない", async () => {
    const stub = newDirector();
    const issue = 12606;
    await send(stub, issue, { type: "ready", at: T });
    await push(stub, issue, 80, A, T + 1);
    await send(stub, issue, { type: "pr-opened", at: T + 2 });
    await push(stub, issue, 80, B, T + 10);
    await send(stub, issue, { type: "ci-passed", head: { pr: 80, sha: B }, at: T + 11 });
    await send(stub, issue, {
      type: "review-passed",
      humanCheck: false,
      head: { pr: 80, sha: B },
      at: T + 12,
    });
    expect(await stateOf(stub, issue)).toMatchObject({ phase: "approval", ciSha: B });
    // 頭が A だったときの PR の事実（updatedAt が台帳より前）が、渡し直しで遅れて届く
    await push(stub, issue, 80, A, T + 5);
    expect(await stateOf(stub, issue)).toMatchObject({
      phase: "approval",
      ciSha: B,
      reviewSha: B,
    });
  });

  it("人待ちの間に新しい commit が積まれた後に needs:* を外すと、古い commit で Ready を頼まない", async () => {
    const stub = newDirector();
    const issue = 12605;
    await send(stub, issue, { type: "ready", at: T });
    await push(stub, issue, 79, A, T + 1);
    await send(stub, issue, { type: "pr-opened", at: T + 2 });
    await send(stub, issue, { type: "blocked", at: T + 3 });
    await send(stub, issue, { type: "ci-passed", head: { pr: 79, sha: A }, at: T + 4 });
    await send(stub, issue, {
      type: "review-passed",
      humanCheck: false,
      head: { pr: 79, sha: A },
      at: T + 5,
    });
    expect(await stateOf(stub, issue)).toMatchObject({ phase: "human", ciSha: A, reviewSha: A });
    // 人が B を push した Webhook を落とした（台帳の PR の頭だけが B）形でも、外すときに今の頭と比べる
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE pulls SET head_sha = ? WHERE pr = 79", B);
    });
    await send(stub, issue, { type: "resume", auto: true, ready: true, at: T + 6 });
    expect(await stateOf(stub, issue)).toMatchObject({ phase: "reviewing", ciSha: null });
    const readies = (
      await env.DB.prepare("SELECT sha FROM director_actions WHERE issue = ? AND type = 'ready'")
        .bind(issue)
        .all()
    ).results;
    expect(readies, "古い commit で Ready を頼まない").toEqual([]);
  });
});
