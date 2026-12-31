/** draft の PR は、付いたチェックが全部通ったら Ready にする（設定に無いチェックの読み方） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { readyToReview } from "../../src/github/core/attended.ts";
import { needsConflictRead, observe, readChecks } from "../../src/github/core/observe.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";

const T0 = Date.UTC(2026, 11, 30);
const HEAD = "a".repeat(40);
const OWN_APP = ROUTINE_PR_AUTHOR.replace("[bot]", "");

type Of = { slug?: string; min?: number };
/** conclusion が null なら流れている途中 */
const check = (
  name: string,
  conclusion: string | null,
  { slug = "github-actions", min = 0 }: Of = {},
) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: { slug },
  started_at: new Date(T0 + min * 60_000).toISOString(),
  completed_at: conclusion === null ? null : new Date(T0 + (min + 1) * 60_000).toISOString(),
});
type Run = ReturnType<typeof check>;

const NAMED = [check("check", "success"), check("pr-title", "success")];
const REVIEW = check("pullfrog-approval", "success", { slug: "pullfrog" });
const GREEN = [...NAMED, REVIEW];
const read = (runs: Run[], draft = true) =>
  readChecks({ check_runs: runs }, DEFAULT_NAMING, [], draft);

describe("draft の間に数える、設定に無いチェック", () => {
  it("結論ごとの読み方。skipped と neutral は通った、終わっていない・stale はまだ", () => {
    const states: Record<string, string> = {
      success: "success",
      skipped: "success",
      neutral: "success",
      stale: "pending",
      failure: "failure",
      timed_out: "failure",
      cancelled: "cancelled",
      action_required: "action_required",
    };
    for (const [conclusion, state] of Object.entries(states)) {
      assert.equal(read([...GREEN, check("scan", conclusion)]).ci.state, state, conclusion);
    }
    assert.equal(read([...GREEN, check("scan", null)]).ci.state, "pending");
  });

  it("設定の名前とレビュー役の skipped は、今までどおり通ったと読まない", () => {
    const skipped = [check("check", "skipped"), check("pr-title", "success"), REVIEW];
    assert.equal(read(skipped).ci.state, "pending");
    const review = check("pullfrog-approval", "skipped", { slug: "pullfrog" });
    assert.equal(read([...NAMED, review]).review.state, "pending");
  });

  it("Ready の後は数えない", () => {
    for (const conclusion of ["failure", "cancelled", null]) {
      assert.equal(read([...GREEN, check("scan", conclusion)], false).ci.state, "success");
    }
  });

  it("Mergify と、オーケストレーターの App のチェックは、落ちていても待っていても数えない", () => {
    for (const conclusion of ["failure", "action_required", null]) {
      const { ci } = read([
        ...GREEN,
        check("Mergify Merge Protections", conclusion, { slug: "mergify" }),
        check("Mergify Merge Queue", conclusion, { slug: "mergify" }),
        check("merge-approval", conclusion, { slug: OWN_APP }),
      ]);
      assert.equal(ci.state, "success", String(conclusion));
    }
  });

  it("App と名前の組ごとに、いちばん新しく始まったものだけを読む", () => {
    const old = check("scan", "cancelled");
    assert.equal(read([...GREEN, check("scan", "success", { min: 5 }), old]).ci.state, "success");
    const other = check("scan", "success", { min: 5, slug: "other-app" });
    assert.equal(read([...GREEN, old, other]).ci.state, "cancelled", "ほかの App では上書きしない");
  });

  it("いちばん遅く終わった、設定に無いチェックの時刻も completedAt に入れる", () => {
    const { ci } = read([...GREEN, check("scan", "success", { min: 30 })]);
    assert.equal(ci.completedAt, T0 + 31 * 60_000);
  });

  it("題と本文のチェックだけが落ちた（bodyOnly）は、設定に無いチェックも落ちていれば偽", () => {
    const title = [check("check", "success"), check("pr-title", "failure"), REVIEW];
    assert.equal(read(title).bodyOnly, true);
    assert.equal(read([...title, check("scan", "failure")]).bodyOnly, false);
    assert.equal(read([...title, check("scan", "failure")], false).bodyOnly, true);
  });
});

describe("設定の名前がそろわない間の、衝突の読み", () => {
  const pullOf = (runs: Run[], draft = true) =>
    observe({
      issue: { number: 7, state: "open" },
      pulls: [
        {
          number: 20,
          state: "open",
          draft,
          head: { ref: "claude/issue-7", sha: HEAD, repo: { full_name: "o/r" } },
          base: { ref: "main", repo: { full_name: "o/r" } },
        },
      ],
      checks: { check_runs: runs },
      reviews: [],
    })?.pull ?? null;

  it("設定に無いチェックだけが付いた・流れている・落ちた PR で読む", () => {
    for (const conclusion of ["success", null, "failure", "cancelled"]) {
      assert.equal(needsConflictRead(pullOf([check("scan", conclusion)])), true, `${conclusion}`);
    }
    assert.equal(pullOf([check("scan", "success")])?.ci.state, "none", "名前を待つ");
  });

  const SOCKET = "Socket Security: Pull Request Alerts";
  const socket = (conclusion: string | null) =>
    check(SOCKET, conclusion, { slug: "socket-security" });

  it("設定の名前が付いていなければ、門が neutral で終わっていても・流れていても読む", () => {
    for (const conclusion of ["neutral", null, "success"]) {
      for (const draft of [true, false]) {
        const runs = [socket(conclusion), REVIEW];
        assert.equal(needsConflictRead(pullOf(runs, draft)), true, `${conclusion} ${draft}`);
      }
    }
    const partly = [check("pr-title", "success"), socket("neutral"), REVIEW];
    assert.equal(needsConflictRead(pullOf(partly)), true, "一部だけ付いた");
  });

  it("門を待っていても、CI が流れている・落ちた・そろった PR と、門が落ちた PR では読まない", () => {
    const states: Record<string, Run[]> = {
      分けたジョブが流れている: [check("check-node", null)],
      "分けたジョブが終わり、まとめを待つ": [check("check-node", "success")],
      設定の名前が流れている: [check("check", null)],
      設定の名前が落ちた: [check("check", "failure")],
      そろった: NAMED,
    };
    for (const [what, runs] of Object.entries(states)) {
      for (const conclusion of ["neutral", null]) {
        const pull = pullOf([...runs, socket(conclusion), REVIEW]);
        assert.equal(needsConflictRead(pull), false, `${what} ${conclusion}`);
      }
    }
    assert.equal(needsConflictRead(pullOf([socket("failure"), REVIEW])), false);
  });

  it("CI が流れている・そろった後に落ちた PR では、今までどおり読まない", () => {
    assert.equal(needsConflictRead(pullOf([check("check", null), check("scan", null)])), false);
    assert.equal(needsConflictRead(pullOf([...GREEN, check("scan", "failure")])), false);
  });
});

describe("会話で進めた PR を Ready にする条件", () => {
  const ready = (runs: Run[]) =>
    readyToReview({ checks: { check_runs: runs }, reviews: [], writers: new Set() }, HEAD);

  it("Issue のブランチの PR と同じく、付いたチェックが全部通ったら Ready にする", () => {
    assert.equal(ready([...GREEN, check("scan", "success")]).ready, true);
    assert.equal(ready([...GREEN, check("scan", "skipped")]).ready, true);
    assert.equal(ready([...GREEN, check("scan", null)]).ready, false);
    assert.equal(ready([...GREEN, check("scan", "failure")]).ready, false);
  });

  it("設定に無いチェックが終わらなければ unfinished。落ちたものだけなら立てない", () => {
    assert.equal(ready([...GREEN, check("scan", null)]).unfinished, true);
    assert.equal(ready([...GREEN, check("a", "failure"), check("b", null)]).unfinished, true);
    assert.equal(ready([...GREEN, check("scan", "failure")]).unfinished, false);
  });
});
