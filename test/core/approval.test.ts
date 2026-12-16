/**
 * Approve 待ちの番・外の番の期限・期限切れの人の番からの戻り（Issue #122）。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { expire } from "../../src/core/deadline.ts";
import { openSlots } from "../../src/core/gate.ts";
import {
  APPROVAL_REMIND_MS,
  MAX_EXPIRED,
  OUTSIDE_DEADLINE_MS,
  WIP_LIMIT,
} from "../../src/core/rules.ts";
import {
  APPROVAL_DM_LINE,
  digest,
  digestCount,
  digestId,
  digestText,
  dmText,
  isSlackNotice,
  type IssueMeta,
} from "../../src/core/slack.ts";
import { statusAction } from "../../src/core/step.ts";
import { decide } from "../../src/core/turn.ts";
import type { IssueState, TurnEvent } from "../../src/core/types.ts";
import { stateOf, view, type StateInput } from "./states.ts";

const T = Date.UTC(2031, 0, 6, 9, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = "test-owner/test-repo";

const state = (o: StateInput = {}): IssueState => stateOf(7, o);
const outside = (o: StateInput = {}) =>
  state({ turn: "outside", run: 1, deadline: T + OUTSIDE_DEADLINE_MS, ...o });
const ciPassed = (sha: string, at: number): TurnEvent => ({
  type: "ci-passed",
  head: { pr: 30, sha },
  at,
});
const reviewPassed = (sha: string, at: number): TurnEvent => ({
  type: "review-passed",
  humanCheck: false,
  head: { pr: 30, sha },
  at,
});
const ready = (sha: string) => ({ type: "ready", issue: 7, pr: 30, sha });
const needsHelp = statusAction(7, "needs:help");
const inProgress = statusAction(7, "status:in-progress");

/** 両方が A で通った Approve 待ち */
const approval = () =>
  decide(decide(outside(), ciPassed(A, T)).state, reviewPassed(A, T + MIN)).state;

/** 外の番の期限が MAX_EXPIRED 回切れて、係が人の番にした Issue */
function expiredToHuman(o: StateInput = {}): IssueState {
  let s = outside(o);
  for (let i = 0; i < MAX_EXPIRED; i++) s = expire(s, s.deadline ?? T).state;
  return s;
}

describe("Approve 待ち", () => {
  it("両方が通ったら Ready を頼み、外の番のまま Approve 待ちにする（期限なし）", () => {
    const s = approval();
    assert.equal(s.turn, "outside");
    assert.equal(view(s).passed, true);
    assert.equal(s.deadline, null);
  });

  it("Ready から Approve まで 11 時間かかっても、needs:help を付けない", () => {
    const s = approval();
    for (const at of [T + HOUR, T + 11 * HOUR, T + 2 * APPROVAL_REMIND_MS]) {
      assert.equal(expire(s, at).accepted, false);
    }
  });

  it("Approve 待ちは、関門の枠を使わない（人の Approve を待つ PR で、着手を止めない）", () => {
    const waiting = Array.from({ length: WIP_LIMIT }, (_, i) => ({ ...approval(), issue: i + 1 }));
    assert.equal(openSlots(waiting), WIP_LIMIT);
    const notYet = Array.from({ length: WIP_LIMIT }, (_, i) => outside({ issue: i + 1 }));
    assert.equal(openSlots(notYet), 0);
  });

  it("チェックの失敗・変更を求めるレビューが来たら、今までどおり直しに戻す。マージで終わる", () => {
    for (const type of ["ci-failed", "review-changes"] as const) {
      const r = decide(approval(), { type, at: T + 5 * HOUR });
      assert.equal(r.state.turn, "ai");
      assert.equal(r.state.work, "fix");
      assert.equal(view(r.state).passed, false);
      assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "fix" }]);
    }
    assert.equal(decide(approval(), { type: "merged", at: T + 11 * HOUR }).state.turn, "done");
  });
});

describe("外の番の期限", () => {
  it("4 時間（実測の最初のレビューまでの最大 182 分を 1 回で待てる）", () => {
    assert.equal(OUTSIDE_DEADLINE_MS, 4 * HOUR);
    assert.ok(OUTSIDE_DEADLINE_MS > 182 * MIN);
  });

  it("Pullfrog の合否がまだなら、レビューを起こし直す（CI だけが通っていても）", () => {
    const ciOnly = decide(outside(), ciPassed(A, T)).state;
    const r = expire(ciOnly, T + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "rereview" }]);
    assert.equal(r.state.turn, "outside");
  });

  it("Pullfrog の合否がもう通っている（待つのは CI）なら、起こし直しの回を起動せず、すぐ人の番にする", () => {
    const reviewOnly = decide(outside(), reviewPassed(A, T)).state;
    const r = expire(reviewOnly, T + OUTSIDE_DEADLINE_MS);
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.run, 1, "回を起動しない");
    assert.equal(view(r.state).expiredHuman, true);
    assert.equal(r.state.reviewSha, A, "通った commit を残す");
    assert.deepEqual(r.actions, [needsHelp]);
  });

  it("期限切れが続いて人の番にしたら、期限切れの印を付ける（AI の番からも）", () => {
    const s = expiredToHuman();
    assert.equal(s.turn, "human");
    assert.equal(view(s).expiredHuman, true);
    let ai = state({ turn: "ai", run: 1, claimed: true, work: "fix", deadline: T });
    for (let i = 0; i < MAX_EXPIRED; i++) {
      ai = expire(ai, ai.deadline ?? T).state;
      if (ai.turn === "ai") ai = { ...ai, phase: "working" };
    }
    assert.equal(ai.turn, "human");
    assert.equal(view(ai).expiredHuman, true);
  });
});

describe("期限切れの人の番からの戻り", () => {
  it("頭の commit で両方が通ったら、needs:help を外して Approve 待ちに戻す（どちらが先でも）", () => {
    for (const [first, second] of [
      [ciPassed(A, T + 9 * HOUR), reviewPassed(A, T + 10 * HOUR)],
      [reviewPassed(A, T + 9 * HOUR), ciPassed(A, T + 10 * HOUR)],
    ]) {
      const one = decide(expiredToHuman(), first);
      assert.equal(one.state.turn, "human", "片方だけでは戻さない");
      assert.deepEqual(one.actions, []);
      const r = decide(one.state, second);
      assert.equal(r.state.turn, "outside");
      assert.equal(view(r.state).passed, true);
      assert.equal(r.state.deadline, null);
      assert.equal(view(r.state).expiredHuman, false);
      assert.deepEqual(r.actions, [inProgress, ready(A)]);
      assert.equal(decide(r.state, { type: "merged", at: T + 12 * HOUR }).state.turn, "done");
    }
  });

  it("違う commit で通っても戻さない", () => {
    const s = decide(expiredToHuman(), ciPassed(A, T + 9 * HOUR)).state;
    assert.equal(decide(s, reviewPassed(B, T + 10 * HOUR)).state.turn, "human");
  });

  it("人が付けた needs:*（hold・blocked）の後は、チェックが通っても戻さない", () => {
    for (const type of ["hold", "blocked"] as const) {
      const held = decide(expiredToHuman(), { type, at: T + 9 * HOUR });
      assert.equal(held.accepted, true);
      assert.equal(view(held.state).expiredHuman, false);
      assert.deepEqual(held.actions, [], "ラベルは人が付けたものが残る");
      const s = decide(held.state, ciPassed(A, T + 10 * HOUR)).state;
      assert.equal(decide(s, reviewPassed(A, T + 10 * HOUR)).state.turn, "human");
    }
  });

  it("人が止めた人の番（問いで止まった blocked・理由の分からない前の形の行）は戻さない（係が出した人の番は Issue #126 で戻す）", () => {
    const humans = [
      decide(outside(), { type: "blocked", at: T }).state,
      state({ turn: "human", run: 1, work: "fix" }),
    ];
    for (const h of humans) {
      assert.equal(h.turn, "human");
      assert.equal(view(h).expiredHuman, false);
      const s = decide(h, ciPassed(A, T + HOUR)).state;
      assert.equal(decide(s, reviewPassed(A, T + HOUR)).state.turn, "human");
    }
  });

  it("人が AI に任せないと決めた（implement:interactive を付けた・implement:auto を外した・auto の無いまま needs:help を外した）後は、チェックが通っても戻さず、直しも起動しない", () => {
    const events: TurnEvent[] = [
      { type: "unready", at: T + 9 * HOUR },
      { type: "resume", auto: false, ready: false, at: T + 9 * HOUR },
    ];
    for (const event of events) {
      const r = decide(expiredToHuman(), event);
      assert.equal(r.accepted, true, event.type);
      assert.equal(r.state.turn, "human");
      assert.equal(view(r.state).expiredHuman, false);
      // auto の無いまま needs:help を外したときは、戻らない理由を Issue にコメントで書く（Issue #126 の R7）
      const note = event.type === "resume" ? [{ type: "comment", issue: 7, note: "no-auto" }] : [];
      assert.deepEqual(r.actions, note);
      const ci = decide(r.state, ciPassed(A, T + 10 * HOUR));
      const both = decide(ci.state, reviewPassed(A, T + 10 * HOUR));
      assert.equal(both.state.turn, "human");
      assert.deepEqual([...ci.actions, ...both.actions], [], "Ready も頼まない");
      const failed = decide(both.state, { type: "ci-failed", at: T + 11 * HOUR });
      assert.deepEqual(failed.actions, [], "fix を起動しない");
      assert.equal(failed.state.turn, "human");
    }
  });

  it("人が needs:help を外したら、今までどおり直しの待ちに戻す（印は消える）", () => {
    const r = decide(expiredToHuman(), { type: "resume", auto: true, ready: true, at: T + HOUR });
    assert.equal(r.state.turn, "waiting");
    assert.equal(view(r.state).expiredHuman, false);
  });
});

describe("Approve 待ちの Slack の知らせ", () => {
  const metas: IssueMeta[] = [
    { issue: 1, title: "一", people: ["alice"], open: true },
    { issue: 2, title: "二", people: ["alice"], open: true },
    { issue: 3, title: "三", people: ["bob"], open: false },
  ];

  it("毎時のまとめに、人の番とは別の見出しで出す（閉じた Issue は入れない）", () => {
    const d = digest([{ issue: 1, reason: "help", since: T - 2 * HOUR }], metas, [
      { issue: 2, pr: 40, since: T - 3 * HOUR },
      { issue: 3, pr: 41, since: T - 3 * HOUR },
    ]);
    assert.equal(d.count, 1);
    assert.equal(d.approvals?.count, 1);
    assert.equal(digestCount(d), 2);
    const lines = digestText(d, new Map(), REPO, T).split("\n");
    assert.equal(lines[0], "人の番の Issue（1 件）");
    const heading = lines.indexOf("Approve を待っている PR（1 件）");
    assert.ok(heading > 0);
    assert.ok(
      lines
        .slice(heading)
        .includes(
          `• <https://github.com/${REPO}/issues/2|#2> 二（<https://github.com/${REPO}/pull/40|PR #40>・3 時間）`,
        ),
    );
  });

  it("人の番が 0 件でも、Approve 待ちだけのまとめを出せる", () => {
    const d = digest([], metas, [{ issue: 2, pr: null, since: T }]);
    assert.equal(d.count, 0);
    assert.equal(
      digestText(d, new Map(), REPO, T).split("\n")[0],
      "Approve を待っている PR（1 件）",
    );
    assert.ok(isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...d }));
    const empty = digest([], metas, []);
    assert.ok(!isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...empty }));
  });

  it("この形より前に積んだまとめ（approvals が無い）も読める", () => {
    const d = digest([{ issue: 1, reason: "help", since: T }], metas);
    const { approvals: _, ...old } = d;
    assert.ok(isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...old }));
  });

  it("24 時間動かないときの DM は、人の番とは別の文にする", () => {
    assert.equal(APPROVAL_REMIND_MS, 24 * HOUR);
    const text = dmText({ repository: REPO, issue: 2, title: "二", reason: "approval", pr: 40 });
    assert.equal(text.split("\n")[1], APPROVAL_DM_LINE);
    assert.ok(text.includes(`https://github.com/${REPO}/pull/40`));
    assert.ok(isSlackNotice({ kind: "dm", id: "x", issue: 2, reason: "approval", pr: 40 }));
  });
});
