import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseClaimInput, parseDoneInput } from "../../src/dispatch/core/run.ts";

describe("本文の確かめ", () => {
  it("/claim は Issue と回が 1 以上の整数のときだけ受ける", () => {
    assert.deepEqual(parseClaimInput({ issue: 7, run: 2 }), { issue: 7, run: 2 });
    for (const bad of [null, [], {}, { issue: 7 }, { issue: 0, run: 1 }, { issue: 7, run: 1.5 }]) {
      assert.equal(parseClaimInput(bad), null, JSON.stringify(bad));
    }
  });

  it("/done は終わり方が 3 つのどれかのときだけ受ける", () => {
    assert.deepEqual(parseDoneInput({ issue: 7, run: 2, outcome: "blocked" }), {
      issue: 7,
      run: 2,
      outcome: "blocked",
    });
    assert.equal(parseDoneInput({ issue: 7, run: 2, outcome: "merged" }), null);
    assert.equal(parseDoneInput({ issue: 7, run: 2 }), null);
  });
});

describe("問いのコメントの番号（comment_id）", () => {
  it("1 以上の整数なら持ち、形が合わなければ捨てて /done は受ける", () => {
    const done = { issue: 7, run: 2, outcome: "blocked" } as const;
    assert.deepEqual(parseDoneInput({ ...done, comment_id: 9 }), { ...done, commentId: 9 });
    for (const bad of [0, -1, 1.5, "9", null, {}, Number.MAX_SAFE_INTEGER + 2]) {
      assert.deepEqual(parseDoneInput({ ...done, comment_id: bad }), done, JSON.stringify(bad));
    }
    assert.deepEqual(
      parseDoneInput({
        ...done,
        comment_id: 9,
        prereview: { rounds: 1, rejections: 0, result: "passed", blocking: 0 },
      }),
      {
        ...done,
        commentId: 9,
        prereview: { rounds: 1, rejections: 0, result: "passed", blocking: 0 },
      },
    );
  });
});

describe("オーケストレーターに作らせる PR（pull_request）", () => {
  const done = { issue: 7, run: 2, outcome: "pr-created" } as const;
  const pull = { head: "claude/issue-7", title: "fix(director): 直す", body: "Closes #7" };

  it("pr-created に付いていれば持つ（題の前後の空白は落とす）", () => {
    assert.deepEqual(parseDoneInput({ ...done, pull_request: pull }), {
      ...done,
      pullRequest: pull,
    });
    assert.deepEqual(
      parseDoneInput({ ...done, pull_request: { ...pull, title: "  題  ", body: "" } }),
      { ...done, pullRequest: { ...pull, title: "題", body: "" } },
    );
  });

  it("形が合わない・pr-created でないときは /done ごと受けない（捨てると、オーケストレーターが来ない PR を待つ）", () => {
    const bad = [
      { ...pull, title: " " },
      { ...pull, title: "x".repeat(257) },
      { ...pull, body: "x".repeat(65_537) },
      { ...pull, head: "claude/issue-7 x" },
      { ...pull, head: "../main" },
      { ...pull, head: "claude/issue-7..x" },
      { ...pull, head: "claude/.issue-7" },
      { ...pull, extra: 1 },
      { head: pull.head, title: pull.title },
      "claude/issue-7",
    ];
    for (const b of bad) {
      assert.equal(parseDoneInput({ ...done, pull_request: b }), null, JSON.stringify(b));
    }
    assert.equal(parseDoneInput({ ...done, outcome: "failed", pull_request: pull }), null);
  });
});
