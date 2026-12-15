import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  cutByOpposite,
  ECHO_SKEW_MS,
  ECHO_WINDOW_MS,
  expectedChanges,
  findEcho,
} from "../../src/core/echo.ts";
import { ignoredReason } from "../../src/core/github.ts";
import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/core/rules.ts";

const T = Date.UTC(2031, 0, 6, 9, 0);

describe("係の書き込みのこだまを、中身で見分ける（core/echo.ts。#70）", () => {
  const expected = expectedChanges({ add: ["status:ready"], remove: ["needs:help"] }, T);

  it("写しの付ける・外すを、向きごとに覚える（書き始めの少し前から、書く手の印の間まで）", () => {
    assert.deepEqual(expected, [
      {
        label: "status:ready",
        action: "labeled",
        from: T - ECHO_SKEW_MS,
        until: T + ECHO_WINDOW_MS,
      },
      {
        label: "needs:help",
        action: "unlabeled",
        from: T - ECHO_SKEW_MS,
        until: T + ECHO_WINDOW_MS,
      },
    ]);
  });

  it("同じラベル・同じ向きで、間に起きた出来事だけを、こだまとする", () => {
    assert.equal(findEcho(expected, { label: "status:ready", action: "labeled" }, T + 1000), 0);
    assert.equal(findEcho(expected, { label: "Status:Ready", action: "labeled" }, T), 0);
    assert.equal(findEcho(expected, { label: "needs:help", action: "unlabeled" }, T), 1);
    // GitHub の時刻は秒の精度で、時計もずれる
    assert.equal(
      findEcho(expected, { label: "status:ready", action: "labeled" }, T - ECHO_SKEW_MS),
      0,
    );
  });

  it("付いていると知っているラベルを付ける変更は覚えない（こだまは来ない）", () => {
    const known = expectedChanges(
      { add: ["needs:answer", "status:ready"], remove: [] },
      T,
      new Set(["needs:answer"]),
    );
    assert.deepEqual(
      known.map((e) => `${e.action}:${e.label}`),
      ["labeled:status:ready"],
    );
  });

  it("向きの逆の出来事（係が付けたラベルを人が外した）は、こだまにしない", () => {
    assert.equal(findEcho(expected, { label: "status:ready", action: "unlabeled" }, T), null);
    assert.equal(findEcho(expected, { label: "needs:help", action: "labeled" }, T), null);
  });

  it("向きの逆の人の操作の後は、まだこだまの来ていない覚えの間を、その時刻までに縮める", () => {
    assert.deepEqual(cutByOpposite({ label: "Needs:Answer", action: "unlabeled" }, T + 10_000), {
      label: "needs:answer",
      action: "labeled",
      until: T + 10_000,
      fromAtMost: T + 10_000 - ECHO_SKEW_MS,
    });
    // 縮めるのは、人の操作より前に書き始めた写しの覚えだけ（from は書き始めの ECHO_SKEW_MS 前）
    const [before] = expectedChanges({ add: [], remove: ["needs:help"] }, T);
    const [after] = expectedChanges({ add: [], remove: ["needs:help"] }, T + 20_000);
    const cut = cutByOpposite({ label: "needs:help", action: "labeled" }, T + 10_000);
    assert.equal(before.from <= cut.fromAtMost, true, "人の操作の前に書き始めた写しは縮める");
    assert.equal(after.from <= cut.fromAtMost, false, "人の操作の後に書き始めた写しは縮めない");
    assert.equal(cutByOpposite({ label: "x", action: "labeled" }, T).action, "unlabeled");
  });

  it("ほかのラベル・間の外で起きた出来事は、こだまにしない", () => {
    assert.equal(findEcho(expected, { label: "implement:auto", action: "labeled" }, T), null);
    const change = { label: "status:ready", action: "labeled" } as const;
    assert.equal(findEcho(expected, change, T - ECHO_SKEW_MS - 1), null);
    assert.equal(findEcho(expected, change, T + ECHO_WINDOW_MS + 1), null);
    assert.equal(findEcho([], change, T), null);
  });
});

describe("受け口で決まる、捨てる理由（core/github.ts の ignoredReason。#70）", () => {
  const SHA = "a".repeat(40);
  const pull = (fork = false, ref = "claude/issue-7") => ({
    number: 30,
    head: { ref, sha: SHA, repo: { full_name: fork ? "stranger/repo" : "owner/repo" } },
    base: { repo: { full_name: "owner/repo" } },
  });
  const review = (
    association: string,
    login: string,
    o: { fork?: boolean; ref?: string } = {},
  ) => ({
    action: "submitted",
    review: {
      state: "changes_requested",
      commit_id: SHA,
      author_association: association,
      user: { login },
    },
    pull_request: pull(o.fork, o.ref),
    sender: { login },
  });

  it("書き込みの権限の無い人の、変更を求めるレビュー → no-permission", () => {
    assert.equal(ignoredReason("pull_request_review", review("NONE", "stranger")), "no-permission");
    assert.equal(ignoredReason("pull_request_review", review("CONTRIBUTOR", "x")), "no-permission");
    assert.equal(ignoredReason("pull_request_review", review("OWNER", "shared-account")), null);
    assert.equal(ignoredReason("pull_request_review", review("NONE", "pullfrog[bot]")), null);
    assert.equal(
      ignoredReason("pull_request_review", review("NONE", "stranger", { ref: "feature/x" })),
      null,
      "Issue のブランチでない PR は、もともと数えない",
    );
  });

  it("fork から出た、Issue のブランチの名前の PR → fork", () => {
    assert.equal(
      ignoredReason("pull_request", { action: "closed", pull_request: pull(true) }),
      "fork",
    );
    assert.equal(
      ignoredReason("pull_request_review", review("OWNER", "x", { fork: true })),
      "fork",
    );
    assert.equal(ignoredReason("pull_request", { action: "closed", pull_request: pull() }), null);
  });

  it("合否のチェックの名前でも、決めた App のものでない → wrong-app", () => {
    const run = (name: string, slug: string) => ({
      action: "completed",
      check_run: {
        name,
        conclusion: "success",
        head_sha: SHA,
        app: { slug },
        pull_requests: [
          {
            number: 30,
            head: { ref: "claude/issue-7", sha: SHA, repo: { id: 1 } },
            base: { repo: { id: 1 } },
          },
        ],
      },
    });
    assert.equal(ignoredReason("check_run", run(PULLFROG_CHECK_NAME, "someone-else")), "wrong-app");
    assert.equal(ignoredReason("check_run", run(PULLFROG_CHECK_NAME, PULLFROG_APP_SLUG)), null);
    assert.equal(ignoredReason("check_run", run("check", "github-actions")), null);
  });

  it("見分けが無くても番の出来事にならない出来事には、理由を付けない（toTurnEvent と同じ判定）", () => {
    assert.equal(
      ignoredReason("pull_request", { action: "synchronize", pull_request: pull(true) }),
      null,
      "fork の PR の synchronize は、もともと読まない",
    );
    assert.equal(
      ignoredReason("pull_request", { action: "opened", pull_request: pull(true, "feature/x") }),
      null,
      "Issue のブランチでない fork の PR",
    );
    assert.equal(
      ignoredReason("pull_request", {
        action: "opened",
        pull_request: { ...pull(true), created_at: new Date(T).toISOString() },
      }),
      "fork",
    );
    const otherBranch = {
      action: "completed",
      check_run: {
        name: PULLFROG_CHECK_NAME,
        conclusion: "success",
        head_sha: SHA,
        app: { slug: "someone-else" },
        pull_requests: [
          {
            number: 30,
            head: { ref: "feature/x", sha: SHA, repo: { id: 1 } },
            base: { repo: { id: 1 } },
          },
        ],
      },
    };
    assert.equal(
      ignoredReason("check_run", otherBranch),
      null,
      "Issue のブランチでない PR のチェック",
    );
    assert.equal(
      ignoredReason("pull_request_review", { ...review("NONE", "stranger"), action: "edited" }),
      null,
    );
  });

  it("Issue のラベルの出来事は、受け口では捨てない（送り手がだれでも）", () => {
    assert.equal(
      ignoredReason("issues", {
        action: "labeled",
        issue: { number: 7, labels: [] },
        label: { name: "status:ready" },
        sender: { login: "shared-account" },
      }),
      null,
    );
  });
});
