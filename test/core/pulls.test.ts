/**
 * PR・PR の版・チェック・レビューの事実（Issue #79。src/core/pulls.ts）。
 * Pullfrog のレビューの本文は、本物の書式を元にした短い作り物（本物の本文は写さない）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  countFindings,
  eventDiffSize,
  eventSha,
  isCurrentPull,
  prFact,
  reviewerKind,
  revisionOf,
  REVISION_GRACE_MS,
  revisionRun,
} from "../../src/core/pulls.ts";
import { initialState } from "../../src/core/turn.ts";
import type { IssueState } from "../../src/core/types.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const iso = (t: number) => new Date(t).toISOString();
const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = { id: 1, full_name: "owner/repo" };
const FORK = { id: 2, full_name: "stranger/repo" };

const pull = (o: Record<string, unknown> = {}) => ({
  number: 12,
  state: "open",
  draft: true,
  user: { login: "maker", type: "User" },
  created_at: iso(T),
  updated_at: iso(T + 1000),
  closed_at: null,
  merged_at: null,
  merged: false,
  merge_commit_sha: "c".repeat(40),
  additions: 30,
  deletions: 4,
  changed_files: 3,
  head: { ref: "claude/issue-7-x", sha: A, repo: REPO },
  base: { ref: "probe/setup", repo: REPO },
  ...o,
});

const pullfrogBody = {
  /** 止める指摘あり（頭の引用が [!IMPORTANT]。要約の行が 1 つ）と、止めない指摘 1 つ */
  blocking: [
    "> [!IMPORTANT]",
    "> 閉じた PR の扱いが抜けている（行の指摘を参照）。",
    "",
    "**Approach:** おおむね妥当。",
    "",
    "- **変更 A**: 説明。",
    "- **変更 B**: 説明。",
    "",
    "<!--",
    "metadata",
    "-->",
    "",
    "### Non-blocking",
    "",
    "- **名前が古い。** 説明。",
    "  - 字下げした補足（数えない）",
    "",
    "<!-- DIVIDER -->",
    "<sup>footer</sup>",
  ].join("\n"),
  /** 止めない指摘だけ（頭の引用が ℹ️） */
  nonblocking: [
    "> ℹ️ 止める指摘はありません。止めない指摘が 2 つあります。",
    "",
    "**Reviewed changes**",
    "",
    "- **変更 A**: 説明（要約の項目は数えない）。",
    "",
    "### Non-blocking",
    "",
    "- **1 つめ。** 説明。",
    "- **2 つめ。** 説明。",
    "",
    "<!-- DIVIDER -->",
  ].join("\n"),
  /** 指摘なし（頭の引用が ✅） */
  clear: ["> ✅ 新しい指摘はありません。", "", "- **変更 A**: 説明。"].join("\n"),
  /** 読めない書式（頭の引用が無い） */
  unknown: ["LGTM", "", "### Non-blocking", "- **1 つめ。**"].join("\n"),
};

describe("countFindings（Pullfrog の本文から指摘を数える）", () => {
  it("止める指摘あり: 頭の [!IMPORTANT] の要約の行を数え、止めない指摘は Non-blocking の上の段の項目だけ", () => {
    assert.deepEqual(countFindings(pullfrogBody.blocking), {
      blocking: 1,
      nonblocking: 1,
      parsed: 1,
    });
  });

  it("止めない指摘だけ: 止める指摘は 0、止めない指摘は Non-blocking の項目の数（要約の項目は数えない）", () => {
    assert.deepEqual(countFindings(pullfrogBody.nonblocking), {
      blocking: 0,
      nonblocking: 2,
      parsed: 1,
    });
  });

  it("指摘なし: どちらも 0（読めた）", () => {
    assert.deepEqual(countFindings(pullfrogBody.clear), { blocking: 0, nonblocking: 0, parsed: 1 });
  });

  it("読めない書式: 件数は null、parsed は 0（0 件と区別する）", () => {
    const unreadable = { blocking: null, nonblocking: null, parsed: 0 };
    assert.deepEqual(countFindings(pullfrogBody.unknown), unreadable);
    assert.deepEqual(countFindings(""), unreadable);
    assert.deepEqual(countFindings(null), unreadable);
    assert.deepEqual(countFindings("> 知らない印"), unreadable);
    assert.deepEqual(countFindings("> [!IMPORTANT]"), unreadable, "要約の無い印は読めない");
  });

  it("### Blocking の見出しがあれば、その下の項目の数を止める指摘にする・改行が CRLF でも読む", () => {
    const body = [
      "> [!IMPORTANT]",
      "> 2 つある。",
      "",
      "### Blocking",
      "- **1 つめ。**",
      "- **2 つめ。**",
      "- **3 つめ。**",
    ].join("\r\n");
    assert.deepEqual(countFindings(body), { blocking: 3, nonblocking: 0, parsed: 1 });
  });
});

describe("prFact（出来事から事実を取り出す）", () => {
  it("pull_request: PR の今の姿。draft の間は ready_at が無く、Issue はブランチから引く", () => {
    assert.deepEqual(prFact("pull_request", { action: "opened", pull_request: pull() }), {
      kind: "pull",
      pr: 12,
      issue: 7,
      headRef: "claude/issue-7-x",
      headSha: A,
      author: "maker",
      open: true,
      openedAt: T,
      readyAt: null,
      mergedAt: null,
      closedAt: null,
      mergeSha: null,
      additions: 30,
      deletions: 4,
      changedFiles: 3,
      updatedAt: T + 1000,
    });
  });

  it("Ready にした・draft でなく開いた → readyAt。マージした → mergedAt と mergeSha。差分の 0 は 0 のまま", () => {
    const ready = prFact("pull_request", { action: "ready_for_review", pull_request: pull() });
    assert.equal(ready?.kind === "pull" && ready.readyAt, T + 1000);
    const opened = prFact("pull_request", {
      action: "opened",
      pull_request: pull({ draft: false, deletions: 0 }),
    });
    assert.equal(opened?.kind === "pull" && opened.readyAt, T);
    assert.equal(opened?.kind === "pull" && opened.deletions, 0);
    const merged = prFact("pull_request", {
      action: "closed",
      pull_request: pull({
        state: "closed",
        merged: true,
        merged_at: iso(T + 9),
        closed_at: iso(T + 9),
      }),
    });
    assert.deepEqual(
      merged?.kind === "pull" && [merged.open, merged.mergedAt, merged.closedAt, merged.mergeSha],
      [false, T + 9, T + 9, "c".repeat(40)],
    );
    const closed = prFact("pull_request", {
      action: "closed",
      pull_request: pull({ state: "closed", closed_at: iso(T + 9) }),
    });
    assert.equal(closed?.kind === "pull" && closed.mergeSha, null, "マージしていなければ残さない");
  });

  it("fork から出た PR は、Issue を引かない（事実としては残す）", () => {
    const f = prFact("pull_request", {
      action: "opened",
      pull_request: pull({ head: { ref: "claude/issue-7", sha: A, repo: FORK } }),
    });
    assert.equal(f?.issue, null);
    assert.equal(f?.pr, 12);
  });

  it("check_run: completed で ID と名前があるものだけ", () => {
    const run = {
      id: 555,
      name: "check",
      head_sha: B,
      conclusion: "failure",
      started_at: iso(T),
      completed_at: iso(T + 60_000),
      app: { slug: "github-actions" },
      pull_requests: [
        {
          number: 12,
          head: { ref: "claude/issue-7", sha: B, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    };
    assert.deepEqual(prFact("check_run", { action: "completed", check_run: run }), {
      kind: "check",
      id: 555,
      pr: 12,
      issue: 7,
      sha: B,
      name: "check",
      appSlug: "github-actions",
      conclusion: "failure",
      startedAt: T,
      completedAt: T + 60_000,
    });
    assert.equal(prFact("check_run", { action: "created", check_run: run }), null);
    assert.equal(
      prFact("check_run", { action: "completed", check_run: { ...run, id: undefined } }),
      null,
    );
    const lone = prFact("check_run", {
      action: "completed",
      check_run: { ...run, pull_requests: [] },
    });
    assert.deepEqual(lone && revisionOf(lone), null, "PR の無いチェックは版にしない");
  });

  it("pull_request_review: submitted だけ。Pullfrog だけ本文から数え、人・ほかの bot は数えない（null）", () => {
    const review = (login: string, type: string, body: string) => ({
      action: "submitted",
      review: {
        id: 99,
        state: "COMMENTED",
        commit_id: A,
        submitted_at: iso(T),
        user: { login, type },
        body,
      },
      pull_request: pull(),
    });
    assert.deepEqual(
      prFact("pull_request_review", review("pullfrog[bot]", "Bot", pullfrogBody.blocking)),
      {
        kind: "review",
        id: 99,
        pr: 12,
        issue: 7,
        sha: A,
        reviewer: "pullfrog[bot]",
        reviewerKind: "pullfrog",
        state: "commented",
        blocking: 1,
        nonblocking: 1,
        parsed: 1,
        submittedAt: T,
      },
    );
    const human = prFact("pull_request_review", review("someone", "User", pullfrogBody.blocking));
    assert.deepEqual(
      human?.kind === "review" && [human.reviewerKind, human.blocking, human.parsed],
      ["human", null, null],
    );
    assert.equal(reviewerKind({ login: "other[bot]", type: "Bot" }), "other");
    assert.equal(reviewerKind({ login: "Pullfrog[bot]", type: "Bot" }), "pullfrog");
    const reply = prFact("pull_request_review", review("pullfrog[bot]", "Bot", "  "));
    assert.deepEqual(
      reply?.kind === "review" && [reply.reviewerKind, reply.blocking, reply.parsed],
      ["pullfrog", null, null],
      "本文の無い返事は数えない（読めない書式の 0 と分ける）",
    );
    assert.equal(
      prFact("pull_request_review", { ...review("someone", "User", ""), action: "dismissed" }),
      null,
    );
  });

  it("本文・タイトルは事実に入れない", () => {
    const f = prFact("pull_request_review", {
      action: "submitted",
      review: {
        id: 1,
        state: "approved",
        commit_id: A,
        user: { login: "pullfrog[bot]" },
        body: "> ✅ 秘密の文",
      },
      pull_request: pull({ title: "題", body: "本文" }),
    });
    assert.ok(!JSON.stringify(f).includes("秘密の文"));
    assert.ok(!JSON.stringify(f).includes("題"));
  });

  it("ほかの出来事は null", () => {
    assert.equal(prFact("issues", { action: "opened", issue: { number: 1 } }), null);
    assert.equal(prFact("check_suite", { action: "completed", check_suite: { id: 1 } }), null);
  });
});

describe("eventSha・eventDiffSize（github_events の列）", () => {
  it("出来事ごとの commit", () => {
    assert.equal(eventSha("pull_request", { pull_request: pull() }), A);
    assert.equal(eventSha("check_run", { check_run: { head_sha: B } }), B);
    assert.equal(eventSha("check_suite", { check_suite: { head_sha: B } }), B);
    assert.equal(eventSha("pull_request_review", { review: { commit_id: A } }), A);
    assert.equal(eventSha("issues", { issue: { number: 1 } }), null);
  });

  it("差分の大きさは pull_request だけ", () => {
    assert.deepEqual(eventDiffSize("pull_request", { pull_request: pull() }), {
      additions: 30,
      deletions: 4,
      changedFiles: 3,
    });
    assert.deepEqual(eventDiffSize("check_run", { pull_request: pull() }), {
      additions: null,
      deletions: null,
      changedFiles: null,
    });
  });
});

describe("revisionRun・isCurrentPull（台帳の決まり）", () => {
  const state = (o: Partial<IssueState>): IssueState => ({ ...initialState(7), ...o });

  it("AI の番で取られた回だけを、版を積んだ回にする", () => {
    assert.equal(revisionRun(state({ turn: "ai", run: 2, claimed: true })), 2);
    assert.equal(revisionRun(state({ turn: "ai", run: 2, claimed: false })), null);
    assert.equal(revisionRun(state({ turn: "outside", run: 2, claimed: true })), null);
    assert.equal(revisionRun(null), null);
  });

  it("回が pr-created・fixed で終わった後 10 分の内に見た commit は、その回の版（Webhook が /done の後に届く）", () => {
    const outside = state({ turn: "outside", run: 2, claimed: false });
    const fixed = { run: 2, outcome: "fixed", at: T };
    assert.equal(revisionRun(outside, fixed, T + 1000), 2);
    assert.equal(revisionRun(outside, fixed, T + REVISION_GRACE_MS), 2);
    assert.equal(
      revisionRun(outside, fixed, T + REVISION_GRACE_MS + 1),
      null,
      "後から積んだ commit",
    );
    assert.equal(revisionRun(outside, fixed, T - 1), null, "/done より前は 1 で決まる");
    assert.equal(revisionRun(outside, { ...fixed, outcome: "blocked" }, T + 1000), null);
    assert.equal(
      revisionRun(state({ turn: "outside", run: 3 }), fixed, T + 1000),
      null,
      "次の回が始まっている",
    );
    assert.equal(revisionRun(outside, { run: 2, outcome: "pr-created", at: T }, T + 1000), 2);
  });

  it("受け箱の渡し直しで遅れ、出来事を受けた後に今の回が取られていたら、今の回の版にしない", () => {
    const ai = state({ turn: "ai", run: 3, claimed: true });
    assert.equal(revisionRun(ai, null, T, T - 1), 3);
    assert.equal(revisionRun(ai, null, T, T), 3);
    assert.equal(revisionRun(ai, null, T, T + 1), null);
  });

  it("閉じた PR より番号の大きい開いた PR があれば、今の PR ではない", () => {
    assert.equal(isCurrentPull(10, [11]), false);
    assert.equal(isCurrentPull(11, [10]), true, "新しいほうが閉じたら、今の PR");
    assert.equal(isCurrentPull(10, []), true, "知らない・ほかに開いていない");
    assert.equal(isCurrentPull(10, [10]), true);
  });
});
