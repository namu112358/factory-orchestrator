/**
 * 人の番から自動の流れに戻る条件（Issue #126）を、指揮と GitHub への写しの受け手で確かめる。
 * 人待ちに入った理由を記録（turn_transitions.hold）に残し、戻らなかった理由のコメント（R7）を記録・キュー・GitHub に通す。
 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { toStored } from "../../src/core/phase.ts";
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
  });
});
