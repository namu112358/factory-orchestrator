/** draft の PR の頭の commit に付いた commit status を、チェックと同じに数える */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { settledStatusSha } from "../../src/github/core/commit-status.ts";
import { readChecks } from "../../src/github/core/observe.ts";

const HEAD = "a".repeat(40);
const T0 = Date.UTC(2026, 11, 30);

const run = (name: string, slug: string) => ({
  name,
  status: "completed",
  conclusion: "success",
  app: { slug },
  started_at: new Date(T0).toISOString(),
  completed_at: new Date(T0).toISOString(),
});
const GREEN = [
  run("check", "github-actions"),
  run("pr-title", "github-actions"),
  run("pullfrog-approval", "pullfrog"),
];

const status = (
  state: string,
  context = "deploy/preview",
  login = "deployer[bot]",
  minute = 5,
) => ({
  context,
  state,
  creator: { login },
  updated_at: new Date(T0 + minute * 60_000).toISOString(),
});
type Status = ReturnType<typeof status>;

const read = (statuses: Status[], draft = true) =>
  readChecks({ check_runs: GREEN, statuses }, undefined, [], draft);

describe("commit status を Ready の条件に数える", () => {
  it("success は通った、pending と知らない state はまだ、failure・error は落ちた", () => {
    const states = { success: "success", pending: "pending", failure: "failure", error: "failure" };
    for (const [state, expected] of Object.entries({ ...states, 新しい値: "pending" })) {
      assert.equal(read([status(state)]).ci.state, expected, state);
    }
    assert.equal(read([status("pending")]).unfinished, true);
    assert.equal(read([status("failure")]).unfinished, false);
    assert.equal(read([status("success")]).ci.completedAt, T0 + 5 * 60_000);
  });

  it("context ごとに最新（一覧の最初）の 1 件だけを読む", () => {
    assert.equal(read([status("success"), status("failure")]).ci.state, "success");
    assert.equal(read([status("pending"), status("success")]).ci.state, "pending");
    assert.equal(read([status("success"), status("failure", "other")]).ci.state, "failure");
  });

  it("設定の名前と同じ context の commit status は、check run の代わりにならない", () => {
    const only = { check_runs: GREEN.slice(1), statuses: [status("success", "check")] };
    assert.equal(readChecks(only, undefined, [], true).ci.state, "none");
  });

  it("Ready の後は数えない", () => {
    assert.equal(read([status("failure")], false).ci.state, "success");
  });

  it("Mergify が付けたものと Trunk Merge Protection は、待っていても落ちていても数えない", () => {
    for (const state of ["pending", "failure", "error"]) {
      const { ci, unfinished } = read([
        status(state, "Mergify Merge Protections", "mergify[bot]"),
        status(state, "Trunk Merge Protection", "github-actions[bot]"),
        status(state, "Trunk Merge Protection", "someone"),
      ]);
      assert.deepEqual([ci.state, unfinished], ["success", false], state);
    }
    assert.equal(read([status("failure", "Mergify Merge Queue", "someone")]).ci.state, "failure");
  });
});

describe("見直しの合図にする status の出来事", () => {
  const event = (state: string, context = "deploy/preview", login = "deployer[bot]") => ({
    sha: HEAD,
    state,
    context,
    sender: { login },
  });

  it("終わった、数える commit status だけ", () => {
    for (const state of ["success", "failure", "error"]) {
      assert.equal(settledStatusSha("status", event(state)), HEAD, state);
    }
    assert.equal(settledStatusSha("status", event("pending")), null);
    assert.equal(settledStatusSha("status", event("success", "Trunk Merge Protection")), null);
    assert.equal(settledStatusSha("status", event("success", "queue", "mergify[bot]")), null);
    assert.equal(settledStatusSha("check_run", event("success")), null);
    assert.equal(settledStatusSha("status", null), null);
  });
});
