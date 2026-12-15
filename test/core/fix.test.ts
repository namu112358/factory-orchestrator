/**
 * 直す仕事（Issue #51）: 外の番で Pullfrog の合否か CI が失敗 → 直し（fix）の回 → fixed → 外の番 → 通ったらマージ待ち → merged で終わり。
 * あわせて、#53 のレビューの宿題（指揮が写した status:* の出来事・refine:auto の付け直し）を確かめる。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { expire } from "../../src/core/deadline.ts";
import { isFireRequest, isReadyRequest, markedReady, readyCheck } from "../../src/core/dispatch.ts";
import { startWork } from "../../src/core/gate.ts";
import { isOwnSender, toTurnEvent } from "../../src/core/github.ts";
import { reconcile, type GithubView } from "../../src/core/reconcile.ts";
import {
  CI_CHECK_NAMES,
  MAX_FIXES,
  MERGE_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  REFINE_LABEL,
  START_DEADLINE_MS,
} from "../../src/core/rules.ts";
import {
  claimRun,
  finishRun,
  jobOf,
  outcomeFits,
  parseDoneInput,
  type DoneOutcome,
} from "../../src/core/run.ts";
import { decide, initialState } from "../../src/core/turn.ts";
import type { IssueState, TurnEvent } from "../../src/core/types.ts";

import { mergifyConfig } from "./mergify.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;

const state = (o: Partial<IssueState> = {}): IssueState => ({ ...initialState(7), ...o });
/** 実装の PR を作った後の外の番（回 1） */
const outside = (o: Partial<IssueState> = {}) =>
  state({ turn: "outside", run: 1, deadline: T + OUTSIDE_DEADLINE_MS, ...o });
const failures: TurnEvent[] = [
  { type: "ci-failed", at: T },
  { type: "review-changes", at: T },
];
const needsHuman = {
  type: "label",
  issue: 7,
  add: ["needs:help"],
  remove: [
    "status:ready",
    "status:in-progress",
    "needs:answer",
    "refine",
    "refine:auto",
    "status:blocked-question",
    "status:needs-human",
  ],
};

/** 直しの回を 1 回まわす（失敗 → 回を取る → fixed）。外の番に戻った状態を返す */
function fixOnce(s: IssueState, failure: TurnEvent, at: number): IssueState {
  const started = decide(s, { ...failure, at });
  assert.equal(started.state.turn, "ai");
  const claimed = claimRun(started.state, started.state.run, at + MIN);
  assert.equal(claimed.accepted, true);
  const done = finishRun(claimed.state, claimed.state.run, "fixed", at + 10 * MIN);
  assert.equal(done.accepted, true);
  return done.state;
}

describe("外の番で通らなかった → 直し（fix）を起動する", () => {
  for (const failure of failures) {
    it(`${failure.type}: AI の番・仕事 fix・回 +1・直しの回数 +1 で、起動を頼む（関門は通さない）`, () => {
      const r = decide(outside(), failure);
      assert.equal(r.accepted, true);
      assert.deepEqual(r.state, {
        ...outside(),
        turn: "ai",
        work: "fix",
        run: 2,
        fixes: 1,
        claimed: false,
        deadline: T + START_DEADLINE_MS,
      });
      assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "fix" }]);
    });
  }

  it("直しの回の間に届いた、もう 1 つの失敗は受け流す（その回の直しが読む）", () => {
    const fixing = decide(outside(), { type: "ci-failed", at: T }).state;
    for (const failure of failures) {
      assert.equal(decide(fixing, failure).accepted, false, failure.type);
    }
  });

  it("外の番でない失敗は何もしない（待ち・人の番・実装の AI の番・整えの AI の番）", () => {
    for (const s of [
      state({ turn: "waiting", waitingSince: T }),
      state({ turn: "human", run: 1 }),
      state({ turn: "ai", run: 1, claimed: true }),
      state({ turn: "ai", run: 1, claimed: true, work: "refine" }),
    ]) {
      for (const failure of failures) {
        assert.equal(decide(s, failure).accepted, false, `${s.turn}:${s.work}:${failure.type}`);
      }
    }
  });
});

describe("直しの回", () => {
  const fixing = () => decide(outside(), { type: "review-changes", at: T }).state;

  it("回を取ると、仕事は fix（/claim の答えの job）。status:in-progress を写す", () => {
    const s = fixing();
    assert.equal(jobOf(s), "fix");
    const r = claimRun(s, 2, T + MIN);
    assert.equal(r.accepted, true);
    assert.equal(r.state.claimed, true);
    assert.deepEqual(
      r.actions.map((a) => a.type === "label" && a.add),
      [["status:in-progress"]],
    );
  });

  it("fixed: 外の番に戻し、外の番の期限にする（直しの回数は戻さない）", () => {
    const claimed = claimRun(fixing(), 2, T + MIN).state;
    const r = finishRun(claimed, 2, "fixed", T + 20 * MIN);
    assert.equal(r.accepted, true);
    assert.equal(r.state.turn, "outside");
    assert.equal(r.state.claimed, false);
    assert.equal(r.state.deadline, T + 20 * MIN + OUTSIDE_DEADLINE_MS);
    assert.equal(r.state.fixes, 1);
    assert.equal(r.state.passed, false);
    assert.deepEqual(r.actions, []);
  });

  it("古い回の fixed は受け流す（期限切れで出し直した後に、前の回が終わりを知らせた）", () => {
    const claimed = claimRun(fixing(), 2, T + MIN).state;
    const reissued = expire(claimed, claimed.deadline ?? 0);
    assert.deepEqual(reissued.actions, [{ type: "fire", issue: 7, run: 3, job: "fix" }]);
    const r = finishRun(reissued.state, 2, "fixed", T + 200 * MIN);
    assert.equal(r.accepted, false);
    assert.deepEqual(r.state, reissued.state);
  });

  it("fixed を 2 回受けても、2 回めは何もしない", () => {
    const claimed = claimRun(fixing(), 2, T + MIN).state;
    const once = finishRun(claimed, 2, "fixed", T + 20 * MIN);
    assert.equal(finishRun(once.state, 2, "fixed", T + 21 * MIN).accepted, false);
  });

  it("実装・整え・レビューの起こし直しの回の fixed は、状態を変えない", () => {
    for (const s of [
      state({ turn: "ai", run: 1, claimed: true }),
      state({ turn: "ai", run: 1, claimed: true, work: "refine" }),
      outside(),
    ]) {
      assert.equal(finishRun(s, 1, "fixed", T).accepted, false, `${s.turn}:${s.work}`);
    }
  });

  it("直しの回の blocked・failed は、ほかの仕事と同じく人の番にする", () => {
    const claimed = claimRun(fixing(), 2, T + MIN).state;
    const blocked = finishRun(claimed, 2, "blocked", T + 5 * MIN);
    assert.equal(blocked.state.turn, "human");
    assert.deepEqual(
      blocked.actions.map((a) => a.type === "label" && a.add),
      [["needs:answer"]],
    );
    const failed = finishRun(claimed, 2, "failed", T + 5 * MIN);
    assert.equal(failed.state.turn, "human");
    assert.deepEqual(failed.actions, [needsHuman]);
  });

  it("直しの AI の番に PR の出来事が届いても、番を動かさない（自分の fixed で外の番に戻す）", () => {
    const claimed = claimRun(fixing(), 2, T + MIN).state;
    for (const type of ["pr-opened", "pr-ready"] as const) {
      assert.equal(decide(claimed, { type, at: T + 2 * MIN }).accepted, false, type);
    }
  });

  it("着手した後に黙った直しの回は、直しとして出し直し、2 回で人の番にする", () => {
    const claimed = claimRun(fixing(), 2, T + MIN).state;
    const first = expire(claimed, claimed.deadline ?? 0);
    assert.equal(first.state.work, "fix");
    const again = claimRun(first.state, 3, T + 300 * MIN).state;
    const second = expire(again, again.deadline ?? 0);
    assert.equal(second.state.turn, "human");
    assert.deepEqual(second.actions, [needsHuman]);
  });

  it("終わり方 fixed は、直しの回だけが受ける", () => {
    assert.equal(outcomeFits("fix", "fixed"), true);
    for (const outcome of ["blocked", "failed"] as const) {
      assert.equal(outcomeFits("fix", outcome), true, outcome);
    }
    for (const outcome of ["pr-created", "refined"] as const) {
      assert.equal(outcomeFits("fix", outcome), false, outcome);
    }
    for (const job of ["implement", "refine", "rereview"] as const) {
      assert.equal(outcomeFits(job, "fixed"), false, job);
    }
    assert.deepEqual(parseDoneInput({ issue: 7, run: 2, outcome: "fixed" }), {
      issue: 7,
      run: 2,
      outcome: "fixed" satisfies DoneOutcome,
    });
  });

  it("直しの起動の依頼は、キューの中身の形として受ける", () => {
    assert.equal(isFireRequest({ issue: 7, run: 2, job: "fix" }), true);
  });
});

describe("直しの回数の上限", () => {
  it(`直しが ${MAX_FIXES} 回続いた後に、また通らなかった: 人の番にし、status:needs-human を写す`, () => {
    let s = outside();
    for (let i = 0; i < MAX_FIXES; i++) {
      s = fixOnce(s, failures[i % failures.length], T + i * 60 * MIN);
      assert.equal(s.fixes, i + 1);
      assert.equal(s.turn, "outside");
    }
    const r = decide(s, { type: "ci-failed", at: T + 10 * 60 * MIN });
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.deadline, null);
    assert.equal(r.state.run, s.run, "起動しないので、回は上げない");
    assert.deepEqual(r.actions, [needsHuman]);
  });

  it("関門を通って新しく着手すると、直しの回数を 0 に戻す", () => {
    const r = startWork(state({ turn: "waiting", waitingSince: T, run: 5, fixes: MAX_FIXES }), T);
    assert.equal(r.state.fixes, 0);
  });
});

describe("通った → Ready → マージ待ち → マージ", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const ciPassed = (sha: string, at = T + 5 * MIN): TurnEvent => ({
    type: "ci-passed",
    head: { pr: 30, sha },
    at,
  });
  const reviewPassed = (sha: string, at = T + 6 * MIN): TurnEvent => ({
    type: "review-passed",
    humanCheck: false,
    head: { pr: 30, sha },
    at,
  });
  const both = () => decide(decide(outside(), ciPassed(A)).state, reviewPassed(A));

  it("片方だけが通った: 通った commit を覚えるだけ（Ready にしない・期限は外の番のまま）", () => {
    for (const event of [ciPassed(A), reviewPassed(A)]) {
      const r = decide(outside(), event);
      assert.equal(r.accepted, true);
      assert.equal(r.state.passed, false);
      assert.equal(r.state.deadline, T + OUTSIDE_DEADLINE_MS);
      assert.deepEqual(r.actions, []);
    }
  });

  it("両方が同じ commit で通った: PR を Ready にする頼みを出し、マージ待ちの印と期限を付ける（どちらが先でも）", () => {
    const r = both();
    assert.equal(r.state.turn, "outside");
    assert.equal(r.state.passed, true);
    assert.equal(r.state.deadline, T + 6 * MIN + MERGE_DEADLINE_MS);
    assert.deepEqual(r.actions, [{ type: "ready", issue: 7, pr: 30, sha: A }]);
    const reversed = decide(decide(outside(), reviewPassed(A, T)).state, ciPassed(A, T + MIN));
    assert.deepEqual(reversed.actions, [{ type: "ready", issue: 7, pr: 30, sha: A }]);
  });

  it("違う commit で通っても Ready にしない（古い commit の成功で Ready にしない）。新しい commit で両方がそろえば Ready", () => {
    const ciOnA = decide(outside(), ciPassed(A)).state;
    const mixed = decide(ciOnA, reviewPassed(B));
    assert.equal(mixed.state.passed, false);
    assert.deepEqual(mixed.actions, []);
    const r = decide(mixed.state, ciPassed(B, T + 7 * MIN));
    assert.deepEqual(r.actions, [{ type: "ready", issue: 7, pr: 30, sha: B }]);
  });

  it("直した後に通った: Ready にする（直しの回数はそのまま。直す前の通った commit は忘れている）", () => {
    const ciOnA = decide(outside(), ciPassed(A)).state;
    const fixed = fixOnce(ciOnA, failures[1], T + 10 * MIN);
    assert.equal(fixed.ciSha, null);
    assert.equal(decide(fixed, reviewPassed(A, T + 40 * MIN)).state.passed, false);
    const r = decide(decide(fixed, ciPassed(B, T + 41 * MIN)).state, reviewPassed(B, T + 42 * MIN));
    assert.equal(r.state.passed, true);
    assert.equal(r.state.fixes, 1);
  });

  it("マージ待ちで、また通った知らせが来ても、期限を延ばさず Ready も頼み直さない", () => {
    const waiting = both().state;
    assert.equal(decide(waiting, ciPassed(A, T + 30 * MIN)).accepted, false);
    assert.equal(decide(waiting, reviewPassed(B, T + 30 * MIN)).accepted, false);
  });

  it("Ready の後に CI が落ちた（新しい push）: 直しを起動する（draft には戻さない。マージ待ちの印は外す）", () => {
    const r = decide(both().state, { type: "ci-failed", at: T + 10 * MIN });
    assert.equal(r.state.turn, "ai");
    assert.equal(r.state.work, "fix");
    assert.equal(r.state.passed, false);
    assert.equal(r.state.ciSha, null);
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "fix" }]);
  });

  it("指揮が Ready にした ready_for_review（pr-ready）が戻ってきても、マージ待ちを消さない", () => {
    const waiting = both().state;
    const r = decide(waiting, { type: "pr-ready", at: T + 8 * MIN });
    assert.equal(r.accepted, false);
    assert.deepEqual(r.state, waiting);
    const notYet = decide(outside(), { type: "pr-ready", at: T + 8 * MIN });
    assert.equal(notYet.state.deadline, T + 8 * MIN + OUTSIDE_DEADLINE_MS, "通る前は今までどおり");
  });

  it("マージされた: 終わり（関門が次を通せる）", () => {
    const r = decide(both().state, { type: "merged", at: T + 10 * MIN });
    assert.equal(r.state.turn, "done");
    assert.equal(r.state.deadline, null);
    assert.equal(r.state.passed, false);
  });

  it("マージ待ちの期限が切れた: 起こし直さずに、人の番にして status:needs-human を写す", () => {
    const waiting = both().state;
    assert.equal(expire(waiting, T + 6 * MIN + MERGE_DEADLINE_MS - 1).accepted, false);
    const r = expire(waiting, T + 6 * MIN + MERGE_DEADLINE_MS);
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.passed, false);
    assert.equal(r.state.run, 1, "レビューの起こし直しの回を起動しない");
    assert.deepEqual(r.actions, [needsHuman]);
  });

  it("通る前の外の番の期限切れは、今までどおりレビューを起こし直す（通った commit は覚えたまま）", () => {
    const ciOnA = decide(outside(), ciPassed(A)).state;
    const r = expire(ciOnA, T + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "rereview" }]);
    assert.equal(r.state.ciSha, A);
  });

  it("外の番でない通過は、何もしない", () => {
    for (const s of [
      state({ turn: "ai", run: 2, claimed: true, work: "fix" }),
      state({ turn: "human", run: 1 }),
      state({ turn: "waiting", waitingSince: T }),
    ]) {
      assert.equal(decide(s, ciPassed(A)).accepted, false, s.turn);
      assert.equal(decide(s, reviewPassed(A)).accepted, false, s.turn);
    }
  });
});

describe("Ready にする頼み（受け手が確かめること）", () => {
  const A = "a".repeat(40);
  const request = { kind: "ready", issue: 7, pr: 30, sha: A } as const;
  const pull = (o: Record<string, unknown> = {}) => ({
    state: "open",
    draft: true,
    node_id: "PR_node",
    head: { ref: "claude/issue-7", sha: A, repo: { full_name: "owner/repo" } },
    base: { repo: { full_name: "owner/repo" } },
    ...o,
  });

  it("キューの中身の形", () => {
    assert.equal(isReadyRequest(request), true);
    assert.equal(isReadyRequest({ ...request, sha: "abc" }), false);
    assert.equal(isReadyRequest({ ...request, kind: "label" }), false);
    assert.equal(isReadyRequest({ ...request, pr: 0 }), false);
  });

  it("開いていて、Issue のブランチで、頭が頼みの commit で、draft なら Ready にする", () => {
    assert.deepEqual(readyCheck(request, pull()), { kind: "go", nodeId: "PR_node" });
  });

  it("もう Ready なら何もしない。頭が違う・閉じた・ブランチが違うなら古い頼み", () => {
    assert.deepEqual(readyCheck(request, pull({ draft: false })), { kind: "done" });
    assert.deepEqual(
      readyCheck(
        request,
        pull({
          head: { ref: "claude/issue-7", sha: "b".repeat(40), repo: { full_name: "owner/repo" } },
        }),
      ),
      {
        kind: "stale",
      },
    );
    assert.deepEqual(readyCheck(request, pull({ state: "closed" })), { kind: "stale" });
    assert.deepEqual(
      readyCheck(
        request,
        pull({ head: { ref: "claude/issue-8", sha: A, repo: { full_name: "owner/repo" } } }),
      ),
      { kind: "stale" },
    );
    assert.deepEqual(readyCheck(request, null), { kind: "stale" });
  });

  it("GraphQL の答え: errors があれば失敗、isDraft が false なら成功", () => {
    const ok = { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } };
    assert.equal(markedReady(ok), true);
    assert.equal(markedReady({ data: null, errors: [{ message: "x" }] }), false);
    assert.equal(markedReady({ data: { markPullRequestReadyForReview: null } }), false);
  });
});

describe("GitHub の出来事の読み方（Pullfrog の合否・CI）", () => {
  const A = "a".repeat(40);
  const checkRun = (
    name: string,
    conclusion: string,
    slug = PULLFROG_APP_SLUG,
    o: { action?: string; sha?: string | null; prHead?: string | null } = {},
  ) => ({
    action: o.action ?? "completed",
    check_run: {
      name,
      conclusion,
      completed_at: new Date(T).toISOString(),
      ...(o.sha === null ? {} : { head_sha: o.sha ?? A }),
      app: { slug },
      pull_requests: [
        {
          number: 30,
          head: {
            ref: "claude/issue-7",
            repo: { id: 1 },
            ...(o.prHead === null ? {} : { sha: o.prHead ?? A }),
          },
          base: { repo: { id: 1 } },
        },
      ],
    },
  });
  const head = { pr: 30, sha: A };

  it("pullfrog-approval が success → review-passed（人が確かめない・commit 付き）、failure・timed_out → review-changes", () => {
    assert.deepEqual(toTurnEvent("check_run", checkRun(PULLFROG_CHECK_NAME, "success"), T), {
      issue: 7,
      event: { type: "review-passed", humanCheck: false, head, at: T },
    });
    for (const conclusion of ["failure", "timed_out"]) {
      assert.deepEqual(toTurnEvent("check_run", checkRun(PULLFROG_CHECK_NAME, conclusion), T), {
        issue: 7,
        event: { type: "review-changes", at: T },
      });
    }
  });

  it("CI のチェック: 失敗は ci-failed、成功は ci-passed（commit 付き）", () => {
    const ci = CI_CHECK_NAMES[0];
    assert.deepEqual(toTurnEvent("check_run", checkRun(ci, "failure", "github-actions"), T), {
      issue: 7,
      event: { type: "ci-failed", at: T },
    });
    assert.deepEqual(toTurnEvent("check_run", checkRun(ci, "success", "github-actions"), T), {
      issue: 7,
      event: { type: "ci-passed", head, at: T },
    });
  });

  it("チェックの commit が、その時の PR の頭と違えば（古い commit の結果）、成功も失敗も直さない", () => {
    const old = { sha: "b".repeat(40), prHead: A };
    for (const conclusion of ["success", "failure"]) {
      assert.equal(
        toTurnEvent(
          "check_run",
          checkRun(PULLFROG_CHECK_NAME, conclusion, PULLFROG_APP_SLUG, old),
          T,
        ),
        null,
      );
      assert.equal(
        toTurnEvent("check_run", checkRun("check", conclusion, "github-actions", old), T),
        null,
      );
    }
  });

  it("成功は、チェックの commit が無ければ直さない（どの commit で通ったか分からない）", () => {
    const noSha = { sha: null };
    assert.equal(
      toTurnEvent("check_run", checkRun("check", "success", "github-actions", noSha), T),
      null,
    );
    assert.deepEqual(
      toTurnEvent("check_run", checkRun("check", "failure", "github-actions", noSha), T),
      { issue: 7, event: { type: "ci-failed", at: T } },
      "失敗は今までどおり直す",
    );
    assert.deepEqual(
      toTurnEvent("check_run", checkRun("check", "success", "github-actions", { prHead: null }), T),
      { issue: 7, event: { type: "ci-passed", head, at: T } },
      "PR の頭が無いときは、チェックの commit で読む",
    );
  });

  it("Pullfrog の App でないものが付けた pullfrog-approval は数えない", () => {
    for (const conclusion of ["success", "failure"]) {
      const forged = checkRun(PULLFROG_CHECK_NAME, conclusion, "someone-else");
      assert.equal(toTurnEvent("check_run", forged, T), null, conclusion);
    }
  });

  it("Pullfrog の実行そのもののチェック（pullfrog）・終わっていない・ほかの結論は数えない", () => {
    assert.equal(toTurnEvent("check_run", checkRun("pullfrog", "success"), T), null);
    assert.equal(toTurnEvent("check_run", checkRun("pullfrog", "failure"), T), null);
    assert.equal(
      toTurnEvent(
        "check_run",
        checkRun(PULLFROG_CHECK_NAME, "success", PULLFROG_APP_SLUG, { action: "created" }),
        T,
      ),
      null,
    );
    for (const conclusion of ["neutral", "skipped"]) {
      assert.equal(toTurnEvent("check_run", checkRun(PULLFROG_CHECK_NAME, conclusion), T), null);
    }
  });

  it("レビュー: 変更を求めた → review-changes。承認・コメントだけ（指摘が無いときの形）は直さない", () => {
    const review = (state: string) => ({
      action: "submitted",
      review: {
        state,
        submitted_at: new Date(T).toISOString(),
        commit_id: A,
        user: { login: `${PULLFROG_APP_SLUG}[bot]`, type: "Bot" },
        author_association: "NONE",
      },
      pull_request: {
        number: 30,
        head: { ref: "claude/issue-7", sha: A, repo: { full_name: "owner/repo" } },
        base: { repo: { full_name: "owner/repo" } },
      },
      sender: { login: `${PULLFROG_APP_SLUG}[bot]` },
    });
    assert.deepEqual(toTurnEvent("pull_request_review", review("changes_requested"), T), {
      issue: 7,
      event: { type: "review-changes", at: T },
    });
    assert.equal(toTurnEvent("pull_request_review", review("approved"), T), null);
    assert.equal(toTurnEvent("pull_request_review", review("commented"), T), null);
  });
});

describe("指揮が写した status:* の出来事（#53 の宿題 1）", () => {
  // implement:auto は人が付けたもの（着手の合図は status:ready と implement:auto がそろうこと。#66）
  const labeled = (label: string, login: string, action = "labeled") => ({
    action,
    issue: {
      number: 7,
      updated_at: new Date(T).toISOString(),
      labels: [{ name: label }, { name: "implement:auto" }],
    },
    label: { name: label },
    sender: { login },
  });
  const self = { selfLogin: "factory-writer" };

  it("送り手が指揮の書き込みのアカウントなら、status:* の出来事を番の出来事にしない", () => {
    for (const label of ["status:ready", "needs:answer", "status:in-progress"]) {
      for (const action of ["labeled", "unlabeled"]) {
        assert.equal(
          toTurnEvent("issues", labeled(label, "factory-writer", action), T, self),
          null,
          `${action}:${label}`,
        );
      }
    }
    assert.equal(
      toTurnEvent("issues", labeled("status:ready", "Factory-Writer"), T, self),
      null,
      "login は大文字と小文字を区別しない",
    );
  });

  it("人が付けた status:ready・refine は、今までどおり直す。指揮のアカウントの refine は直さない（#66 で指揮も書く）", () => {
    assert.deepEqual(toTurnEvent("issues", labeled("status:ready", "someone"), T, self), {
      issue: 7,
      event: { type: "ready", at: T },
    });
    assert.deepEqual(toTurnEvent("issues", labeled(REFINE_LABEL, "someone"), T, self), {
      issue: 7,
      event: { type: "refine", at: T },
    });
    assert.equal(toTurnEvent("issues", labeled(REFINE_LABEL, "factory-writer"), T, self), null);
  });

  it("設定が空・無いときは見分けない（今までどおり）", () => {
    for (const options of [{}, { selfLogin: "" }, { selfLogin: null }]) {
      assert.deepEqual(
        toTurnEvent("issues", labeled("status:ready", "factory-writer"), T, options),
        {
          issue: 7,
          event: { type: "ready", at: T },
        },
      );
    }
    assert.equal(isOwnSender(null, "factory-writer"), false);
    assert.equal(isOwnSender("factory-writer", ""), false);
  });

  it("遅れて届いた指揮の status:ready で、人の番に戻った Issue を待ちに戻さない", () => {
    // 整え終えて status:ready を写した後、起動をあきらめて人の番になった Issue に、写しの Webhook が遅れて届いた
    const human = state({ turn: "human", run: 2 });
    const event = toTurnEvent("issues", labeled("status:ready", "factory-writer"), T, self);
    assert.equal(event, null);
    assert.equal(
      decide(human, { type: "ready", at: T }).state.turn,
      "waiting",
      "人が付けたなら待ちへ",
    );
  });
});

describe("毎時の突き合わせ: 整えが止まった後の refine:auto の付け直し（#53 の宿題 2）", () => {
  const at = T + 60 * MIN;
  const blockedRefine = state({ turn: "human", run: 1, work: "refine" });
  const view = (labels: string[], prs: GithubView["prs"] = []): GithubView => ({
    issues: [{ issue: 7, labels }],
    closed: [],
    prs,
  });
  const settled = new Map([[7, at - MIN]]);

  it("止めたときの写し（status:blocked-question）を人が外し、refine:auto が残っている → refine-again で整えの待ちへ", () => {
    const [finding] = reconcile([blockedRefine], view([REFINE_LABEL]), at, settled);
    assert.equal(finding.kind, "fix");
    assert.equal(finding.reason, "refine-again");
    assert.equal(finding.to, "waiting");
    assert.deepEqual(finding.event, { type: "refine", at });
  });

  it("指揮のいちばん新しい写しを、まだ書き終えていなければ、記録だけ（refine-after-start）", () => {
    for (const s of [new Map<number, number>(), new Map([[7, at + MIN]])]) {
      const [finding] = reconcile([blockedRefine], view([REFINE_LABEL]), at, s);
      assert.equal(finding.kind, "record");
      assert.equal(finding.reason, "refine-after-start");
    }
  });

  it("status:blocked-question・status:needs-human が残る・status:ready がある・開いた PR がある間は、直さない", () => {
    const pr = {
      pr: 30,
      issue: 7,
      open: true,
      draft: false,
      merged: false,
      sha: "a",
      ci: "unknown" as const,
    };
    for (const [labels, prs] of [
      [[REFINE_LABEL, "needs:answer"], []],
      [[REFINE_LABEL, "needs:help"], []],
      [[REFINE_LABEL], [pr]],
    ] as const) {
      const findings = reconcile([blockedRefine], view([...labels], [...prs]), at, settled);
      assert.ok(
        findings.every((f) => f.reason !== "refine-again"),
        `${labels.join(",")}:${prs.length}`,
      );
    }
    const [ready] = reconcile(
      [blockedRefine],
      view([REFINE_LABEL, "status:ready", "implement:auto"]),
      at,
      settled,
    );
    assert.equal(ready.reason, "ready-again", "着手の合図がそろえば、今までどおり実装へ");
  });

  it("前の仕事が実装（整え終えた後）なら、refine:auto が残っていても整えに戻さない", () => {
    const implementStopped = state({ turn: "human", run: 2, work: "implement" });
    assert.deepEqual(reconcile([implementStopped], view([REFINE_LABEL]), at, settled), []);
  });
});

describe(".mergify.yml の条件は、決まりの値に合う", () => {
  const mergify = mergifyConfig();
  /** CI のチェックを付ける App（GitHub Actions）の slug */
  const CI_APP_SLUG = "github-actions";

  it("CI のチェックと Pullfrog の合否の成功を、付けた App まで縛って、列に入れる条件とマージの条件にする", () => {
    const required = [
      ...CI_CHECK_NAMES.map((name) => `check-success=@${CI_APP_SLUG}/${name}`),
      `check-success=@${PULLFROG_APP_SLUG}/${PULLFROG_CHECK_NAME}`,
    ];
    for (const [section, conditions] of Object.entries({
      queue: mergify.queue.queue,
      merge: mergify.queue.merge,
      protection: mergify.protection.success,
    })) {
      for (const condition of required)
        assert.ok(conditions.includes(condition), `${section}: ${condition}`);
      const checks = conditions.filter((c) => c.startsWith("check-"));
      assert.deepEqual(
        checks.toSorted(),
        required.toSorted(),
        `${section}: App で縛らないチェックの条件が無い`,
      );
    }
  });

  it("自分で列に入れる形（auto_merge_conditions と queue_rules）で、squash でマージし、draft を入れない", () => {
    assert.deepEqual(mergify.top.toSorted(), [
      "merge_protections",
      "merge_protections_settings",
      "queue_rules",
    ]);
    assert.equal(mergify.queueCount, 1);
    assert.equal(mergify.queue.mergeMethod, "squash");
    assert.ok(mergify.autoMerge.includes("-draft"), "auto_merge_conditions");
    assert.ok(mergify.queue.queue.includes("-draft"), "queue_conditions");
  });
});
