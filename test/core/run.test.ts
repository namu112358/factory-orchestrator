import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isCommentRequest } from "../../src/dispatch/core/dispatch.ts";
import { parseClaimInput, parseDoneInput } from "../../src/dispatch/core/run.ts";
import { leftoversNote } from "../../src/flow/core/leftovers.ts";

describe("本文の確かめ", () => {
  it("/claim は Issue と回が 1 以上の整数のときだけ受ける", () => {
    assert.deepEqual(parseClaimInput({ issue: 7, run: 2 }), { issue: 7, run: 2 });
    for (const bad of [null, [], {}, { issue: 7 }, { issue: 0, run: 1 }, { issue: 7, run: 1.5 }]) {
      assert.equal(parseClaimInput(bad), null, JSON.stringify(bad));
    }
  });

  it("/claim の paste は 1 以上の整数なら持ち、形が合わなければ捨てて回は取らせる", () => {
    const given = { issue: 7, run: 2 };
    assert.deepEqual(parseClaimInput({ ...given, paste: 1 }), { ...given, paste: 1 });
    for (const paste of [0, -1, 1.5, "1", null, {}]) {
      assert.deepEqual(parseClaimInput({ ...given, paste }), given, JSON.stringify(paste));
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

  it("分割の案と一緒なら、形が合わなくても、問いが届いたと読む", () => {
    const done = { issue: 7, run: 2, outcome: "blocked", split: {} } as const;
    assert.equal(parseDoneInput(done)?.asked, false);
    for (const given of [9, "9", 0, null]) {
      assert.equal(
        parseDoneInput({ ...done, comment_id: given })?.asked,
        true,
        JSON.stringify(given),
      );
    }
  });
});

describe("範囲の外にした仕事（leftovers）", () => {
  const done = { issue: 7, run: 2, outcome: "pr-created" } as const;
  const parsed = (leftovers: unknown) => parseDoneInput({ ...done, leftovers });

  it("文だけを 1 行にして持ち、形が合わない・空なら捨てて /done は受ける", () => {
    assert.deepEqual(parsed(["手順 3 が\n  古い", 3, " ", null]), {
      ...done,
      leftovers: ["手順 3 が 古い"],
    });
    for (const bad of [undefined, null, "文", {}, [], ["", 1]]) {
      assert.deepEqual(parsed(bad), done, JSON.stringify(bad));
    }
  });

  it("多すぎれば、入らない件数を最後の 1 行で伝える", () => {
    const items = Array.from({ length: 12 }, (_, i) => `仕事 ${i + 1}`);
    assert.deepEqual(parsed(items.slice(0, 10))?.leftovers, items.slice(0, 10));
    const kept = parsed(items)?.leftovers ?? [];
    assert.equal(kept.length, 10);
    assert.equal(kept[8], "仕事 9");
    assert.match(kept[9] ?? "", /^ほか 3 件/u);
  });

  it("どんなに長くても、コメントの頼みの上限に収まる。長い文は切ったと分かる", () => {
    const long = parsed(Array.from({ length: 30 }, () => "<!--".repeat(500)))?.leftovers ?? [];
    const body = leftoversNote(2, long);
    assert.equal(body.match(/<!--/gu)?.length, 1);
    assert.ok(long[0]?.endsWith("…"));
    assert.ok(isCommentRequest({ kind: "comment", note: "leftovers", issue: 7, run: 2, body }));
  });
});

describe("範囲の外にした仕事の文", () => {
  it("呼び出し・タグ・隠しコメントとして働かせない", () => {
    const given = { issue: 7, run: 2, outcome: "failed", leftovers: ["@octocat <details> a < b"] };
    assert.deepEqual(parseDoneInput(given)?.leftovers, ["@\u200Boctocat <\u200Bdetails> a < b"]);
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
