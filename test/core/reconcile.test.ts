import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ciConclusion,
  closeCandidates,
  isOpenIssue,
  reopenCandidates,
  DONE_LABELS,
  doneRelabels,
  type GithubView,
  isClosedIssue,
  parseClosedIssues,
  parseIssues,
  parsePulls,
  type PrView,
  prsNeedingCi,
  reconcile,
  reconcileDeliveryId,
  reconcileEventTime,
  reconcileWindow,
} from "../../src/core/reconcile.ts";
import { STATUS_LABELS } from "../../src/core/rules.ts";
import { decide } from "../../src/core/turn.ts";
import type { IssueState } from "../../src/core/types.ts";
import { stateOf, type StateInput } from "./states.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;
const HOUR_MS = 60 * MIN;

const st = (issue: number, o: StateInput = {}): IssueState => stateOf(issue, o);
const pr = (issue: number, o: Partial<PrView> = {}): PrView => ({
  pr: 100 + issue,
  issue,
  open: true,
  draft: true,
  merged: false,
  sha: "abc",
  ci: "unknown",
  ...o,
});
const view = (o: Partial<GithubView> = {}): GithubView => ({
  issues: [],
  closed: [],
  prs: [],
  ...o,
});
/** 着手の合図（status:ready と implement:auto がそろう。#66）の付いた Issue */
const ready = (issue: number, ...more: string[]) => ({
  issue,
  labels: ["status:ready", "implement:auto", ...more],
});

describe("突き合わせ: 直す食い違い", () => {
  it("指揮が知らない Issue に status:ready があり、開いた PR が無い → ready（取りこぼした status:ready）", () => {
    const [f, ...rest] = reconcile([], view({ issues: [ready(7)] }), T);
    assert.deepEqual(rest, []);
    assert.deepEqual(f, {
      issue: 7,
      kind: "fix",
      reason: "ready",
      from: "human",
      to: "waiting",
      event: { type: "ready", at: T },
    });
  });

  it("まだ着手していない人の番でも ready", () => {
    const [f] = reconcile([st(7)], view({ issues: [ready(7)] }), T);
    assert.equal(f.kind, "fix");
    assert.equal(f.reason, "ready");
  });

  it("紐づく PR がマージされた（指揮が知っている Issue）→ merged。AI の番・外の番でも直す", () => {
    for (const turn of ["ai", "outside", "human", "waiting"] as const) {
      const [f] = reconcile(
        [st(7, { turn, run: 1 })],
        view({ prs: [pr(7, { open: false, merged: true })] }),
        T,
      );
      assert.equal(f.kind, "fix", turn);
      assert.equal(f.reason, "merged");
      assert.equal(f.to, "done");
    }
  });

  it("読み直して閉じていると確かめた Issue → closed。開いている一覧に無いだけでは何もしない", () => {
    const [f] = reconcile([st(7, { turn: "outside", run: 1 })], view({ closed: [7] }), T);
    assert.equal(f.kind, "fix");
    assert.equal(f.reason, "closed");
    assert.equal(f.to, "done");
    assert.deepEqual(
      reconcile([st(7, { turn: "outside", run: 1 })], view(), T),
      [],
      "ページ送りで一覧から抜けた・読み直せなかった Issue は閉じない",
    );
    assert.deepEqual(
      reconcile([], view({ closed: [8] }), T),
      [],
      "指揮が知らない Issue は直さない",
    );
  });

  it("待ちの番で status:ready が無い → unready、status:blocked-question がある → blocked", () => {
    const waiting = st(7, { turn: "waiting", waitingSince: T - MIN });
    const [a] = reconcile([waiting], view({ issues: [{ issue: 7, labels: [] }] }), T);
    assert.equal(a.reason, "unready");
    assert.equal(a.to, "human");
    const [b] = reconcile([waiting], view({ issues: [ready(7, "needs:answer")] }), T);
    assert.equal(b.reason, "blocked");
    assert.equal(b.to, "human");
  });
});

describe("突き合わせ: 記録だけにする食い違い（指揮を変えない）", () => {
  it("AI の番・外の番は巻き戻さない（ラベルが無い・blocked のラベル）", () => {
    for (const turn of ["ai", "outside"] as const) {
      const state = st(7, { turn, run: 1, deadline: T + MIN });
      const blocked = reconcile(
        [state],
        view({ issues: [{ issue: 7, labels: ["needs:answer"] }], prs: [pr(7)] }),
        T,
      );
      assert.deepEqual(
        blocked.map((f) => [f.kind, f.reason, f.event]),
        [["record", "blocked-label", null]],
      );
    }
    assert.deepEqual(
      reconcile([st(7, { turn: "ai", run: 1 })], view({ issues: [{ issue: 7, labels: [] }] }), T),
      [],
      "AI の番でラベルが無いのは食い違いではない（回を取ると status:ready を外す）",
    );
  });

  it("外の番で開いた PR が無い・CI が失敗した → 記録だけ", () => {
    const outside = st(7, { turn: "outside", run: 1 });
    const issues = [{ issue: 7, labels: [] }];
    assert.deepEqual(
      reconcile([outside], view({ issues }), T).map((f) => [f.kind, f.reason]),
      [["record", "outside-without-pr"]],
    );
    assert.deepEqual(
      reconcile([outside], view({ issues, prs: [pr(7, { ci: "failure" })] }), T).map((f) => [
        f.kind,
        f.reason,
      ]),
      [["record", "ci-failed"]],
    );
    assert.deepEqual(
      reconcile([outside], view({ issues, prs: [pr(7, { ci: "success" })] }), T),
      [],
    );
  });

  it("着手したことのある人の番に status:ready がある → 記録だけ（影の間はラベルが追いつかない）", () => {
    const [f] = reconcile([st(7, { run: 2, expired: 2 })], view({ issues: [ready(7)] }), T);
    assert.deepEqual([f.kind, f.reason, f.event], ["record", "ready-after-start", null]);
  });

  it("着手したことのある人の番でも、指揮のいちばん新しい写しを読む前に書き終えていれば、付け直しとして直す", () => {
    const stopped = st(7, { run: 2, expired: 2 });
    const settled = new Map([[7, T - MIN]]);
    const [f] = reconcile([stopped], view({ issues: [ready(7)] }), T, settled);
    assert.deepEqual(
      [f.kind, f.reason, f.from, f.to, f.event],
      ["fix", "ready-again", "human", "waiting", { type: "ready", at: T }],
    );
    const late = reconcile([stopped], view({ issues: [ready(7)] }), T, new Map([[7, T + 1]]));
    assert.deepEqual(
      late.map((x) => [x.kind, x.reason]),
      [["record", "ready-after-start"]],
      "読んだ後に書き終えた写しは、読んだ姿に入っていない",
    );
    const pr7 = reconcile([stopped], view({ issues: [ready(7)], prs: [pr(7)] }), T, settled);
    assert.deepEqual(
      pr7.map((x) => x.reason),
      ["ready-with-pr"],
      "開いた PR があれば記録だけ",
    );
    const fixWait = st(7, { run: 2, deadline: T + MIN });
    const [w] = reconcile([fixWait], view({ issues: [ready(7)] }), T, settled);
    assert.deepEqual(
      [w.kind, w.reason],
      ["record", "ready-again:not-accepted"],
      "直し待ちは動かさない",
    );
  });

  it("status:ready があっても開いた PR があれば、記録だけ", () => {
    const [f] = reconcile([], view({ issues: [ready(7)], prs: [pr(7)] }), T);
    assert.deepEqual([f.kind, f.reason], ["record", "ready-with-pr"]);
  });

  it("終わりの番の Issue が開いている → reopened で終わりの番を出る（開き直した Webhook を落とした。Issue #126 の R6）", () => {
    const [f] = reconcile(
      [st(7, { turn: "done", run: 1 })],
      view({ issues: [ready(7)], reopened: [7] }),
      T,
    );
    assert.deepEqual([f.kind, f.reason, f.from, f.to], ["fix", "reopened", "done", "waiting"]);
    assert.deepEqual(f.event, { type: "reopened", go: true, refine: false, at: T });
  });

  it("開き直した Issue は、開き直した後にマージされた PR だけで終わりにする（Webhook の側とそろえる。Issue #126 の R6）", () => {
    const reopened = decide(st(7, { turn: "done", run: 1 }), {
      type: "reopened",
      go: true,
      refine: false,
      at: T - HOUR_MS,
    }).state;
    assert.equal(reopened.reopenedAt, T - HOUR_MS);
    const before = pr(7, { open: false, merged: true, mergedAt: T - 2 * HOUR_MS });
    assert.deepEqual(reconcile([reopened], view({ issues: [ready(7)], prs: [before] }), T), []);
    const noTime = pr(7, { open: false, merged: true, mergedAt: null });
    assert.deepEqual(reconcile([reopened], view({ issues: [ready(7)], prs: [noTime] }), T), []);
    const after = pr(7, { open: false, merged: true, mergedAt: T - MIN });
    const [f] = reconcile([reopened], view({ issues: [ready(7)], prs: [after] }), T);
    assert.deepEqual([f.kind, f.reason], ["fix", "merged"]);
  });

  it("一覧で開いていても、Issue ごとに読み直して開いていると確かめていなければ記録だけ（閉じた直後の Issue で起動しない）", () => {
    const [f] = reconcile([st(7, { turn: "done", run: 1 })], view({ issues: [ready(7)] }), T);
    assert.deepEqual([f.kind, f.reason, f.event], ["record", "reopened-unverified", null]);
  });

  it("開き直したかを読み直すのは、終わりの番で一覧に開いている Issue だけ", () => {
    const states = [st(7, { turn: "done", run: 1 }), st(8, { turn: "done" }), st(9, { run: 1 })];
    assert.deepEqual(reopenCandidates(states, [ready(9), ready(7)]), [7]);
    assert.equal(isOpenIssue({ number: 7, state: "open" }), true);
    assert.equal(isOpenIssue({ number: 7, state: "closed" }), false);
    assert.equal(isOpenIssue({ number: 7, state: "open", pull_request: {} }), false);
  });

  it("終わりの番の Issue が開いていても、マージされた PR があれば記録だけ（マージと開き直しを見分けられない）", () => {
    const merged = pr(7, { open: false, merged: true });
    const [f] = reconcile(
      [st(7, { turn: "done", run: 1 })],
      view({ issues: [ready(7)], prs: [merged] }),
      T,
    );
    assert.deepEqual([f.kind, f.reason, f.from], ["record", "reopened", "done"]);
  });

  it("直し待ち（期限のある人の番）に status:ready → 着手済みとして記録だけ", () => {
    const [f] = reconcile([st(7, { run: 1, deadline: T + MIN })], view({ issues: [ready(7)] }), T);
    assert.equal(f.kind, "record");
  });
});

describe("突き合わせ: 食い違いが無い", () => {
  it("ラベルの無い Issue・待ちで status:ready がある・指揮の知らない PR のマージは、何も返さない", () => {
    const findings = reconcile(
      [st(8, { turn: "waiting", waitingSince: T })],
      view({
        issues: [{ issue: 7, labels: ["type:feat"] }, ready(8)],
        prs: [pr(9, { open: false, merged: true })],
      }),
      T,
    );
    assert.deepEqual(findings, []);
  });

  it("同じ入力にはいつも同じ答え（Issue の番号の順）", () => {
    const input = view({ issues: [ready(9), ready(3)] });
    assert.deepEqual(reconcile([], input, T), reconcile([], input, T));
    assert.deepEqual(
      reconcile([], input, T).map((f) => f.issue),
      [3, 9],
    );
  });
});

describe("突き合わせ: GitHub の API の答えを読む", () => {
  it("開いている Issue: PR を捨て、ラベルの名前だけを読む", () => {
    const json = [
      { number: 1, title: "題", body: "本文", labels: [{ name: "status:ready" }, { x: 1 }] },
      { number: 2, labels: [], pull_request: { url: "u" } },
      { number: -1, labels: [] },
      "x",
    ];
    assert.deepEqual(parseIssues(json), [{ issue: 1, labels: ["status:ready"] }]);
    assert.deepEqual(parseIssues({ message: "Not Found" }), []);
  });

  it("PR: ブランチから Issue を引き、開いているか・draft・マージされたかを読む（fork から出た PR は捨てる）", () => {
    const json = [
      {
        number: 11,
        state: "open",
        draft: true,
        merged_at: null,
        head: { ref: "claude/issue-7-x", sha: "s1", repo: { full_name: "owner/repo" } },
        base: { repo: { full_name: "owner/repo" } },
      },
      {
        number: 12,
        state: "closed",
        draft: false,
        merged_at: "2026-12-15T01:00:00Z",
        head: { ref: "claude/issue-8", sha: "s2", repo: { full_name: "owner/repo" } },
        base: { repo: { full_name: "owner/repo" } },
      },
      { number: 13, state: "open", head: { ref: "feature/other", sha: "s3" } },
      {
        number: 14,
        state: "open",
        draft: true,
        merged_at: null,
        head: { ref: "claude/issue-9", sha: "s4", repo: { full_name: "stranger/repo" } },
        base: { repo: { full_name: "owner/repo" } },
      },
    ];
    assert.deepEqual(parsePulls(json), [
      {
        pr: 11,
        issue: 7,
        open: true,
        draft: true,
        merged: false,
        sha: "s1",
        ci: "unknown",
        mergedAt: null,
      },
      {
        pr: 12,
        issue: 8,
        open: false,
        draft: false,
        merged: true,
        sha: "s2",
        ci: "unknown",
        mergedAt: Date.UTC(2026, 11, 15, 1, 0, 0),
      },
    ]);
  });

  it("CI の結論: CI のチェックだけを見る", () => {
    const runs = (...r: object[]) => ({ total_count: r.length, check_runs: r });
    const check = (status: string, conclusion: string | null) => ({
      name: "check",
      status,
      conclusion,
    });
    assert.equal(ciConclusion(runs(check("completed", "success"))), "success");
    assert.equal(ciConclusion(runs(check("completed", "failure"))), "failure");
    assert.equal(ciConclusion(runs(check("completed", "timed_out"))), "failure");
    assert.equal(ciConclusion(runs(check("in_progress", null))), "pending");
    assert.equal(
      ciConclusion(runs({ name: "other", status: "completed", conclusion: "failure" })),
      "unknown",
      "CI でない名前のチェックは見ない",
    );
    assert.equal(ciConclusion({}), "unknown");
  });

  it("CI の結論を読むのは、外の番の Issue の開いた PR だけ", () => {
    const prs = [pr(7), pr(8), pr(9, { open: false }), pr(10, { sha: null })];
    const states = [
      st(7, { turn: "outside" }),
      st(8, { turn: "ai" }),
      st(9, { turn: "outside" }),
      st(10, { turn: "outside" }),
    ];
    assert.deepEqual(
      prsNeedingCi(states, prs).map((p) => p.issue),
      [7],
    );
  });
});

describe("突き合わせ: 閉じたかを読み直す", () => {
  it("読み直すのは、指揮が知っている終わりでない Issue のうち、開いている一覧に無いもの", () => {
    const states = [
      st(9, { turn: "ai" }),
      st(3),
      st(5, { turn: "done" }),
      st(7, { turn: "waiting" }),
    ];
    assert.deepEqual(closeCandidates(states, [{ issue: 7, labels: [] }]), [3, 9]);
  });

  it("閉じた Issue だけを閉じたとする（開いている・PR・形が合わないものは閉じたとしない）", () => {
    assert.equal(isClosedIssue({ number: 7, state: "closed" }), true);
    assert.equal(isClosedIssue({ number: 7, state: "open" }), false);
    assert.equal(isClosedIssue({ number: 7, state: "closed", pull_request: {} }), false);
    assert.equal(isClosedIssue({ message: "Not Found" }), false);
    assert.equal(isClosedIssue([]), false);
  });
});

describe("突き合わせ: 時刻と配送の ID", () => {
  it("出来事の時刻は、読み始めた時刻を秒に切り捨てて 1 秒前", () => {
    assert.equal(reconcileEventTime(T + 1_500), T);
  });

  it("同じ時間帯・Issue・理由なら同じ配送の ID、時間帯が違えば違う ID", () => {
    const [f] = reconcile([], view({ issues: [ready(7)] }), T);
    const w = reconcileWindow(T + 30 * MIN);
    assert.equal(w, T);
    assert.equal(reconcileDeliveryId(w, f), "reconcile:2026-12-15T01:00:00.000Z:7:ready");
    assert.equal(reconcileDeliveryId(reconcileWindow(T + 59 * MIN), f), reconcileDeliveryId(w, f));
    assert.notEqual(
      reconcileDeliveryId(reconcileWindow(T + 60 * MIN), f),
      reconcileDeliveryId(w, f),
    );
  });
});

describe("突き合わせ: 閉じた Issue に残った番のラベル（#97）", () => {
  it("読むラベルは番のラベルの組（旧ラベルと refine も含む。implement:* は含まない）", () => {
    assert.deepEqual(DONE_LABELS, STATUS_LABELS);
    assert.ok(!DONE_LABELS.includes("implement:auto"));
    assert.ok(!DONE_LABELS.includes("implement:interactive"));
  });

  it("閉じた行だけを読む（開いている行・state の無い行・PR は捨てる）", () => {
    assert.deepEqual(
      parseClosedIssues([
        { number: 1, state: "closed", labels: [{ name: "needs:help" }] },
        { number: 2, state: "open", labels: [{ name: "needs:help" }] },
        { number: 3, labels: [{ name: "needs:help" }] },
        { number: 4, state: "closed", pull_request: {}, labels: [{ name: "needs:help" }] },
      ]),
      [{ issue: 1, labels: ["needs:help"] }],
    );
    assert.deepEqual(parseClosedIssues({ message: "x" }), []);
  });

  it("終わりの番の Issue と指揮の知らない Issue から、番のラベルだけを外す（implement:* は残す。同じ Issue はまとめる）", () => {
    const states = [
      st(5, { turn: "done", run: 1 }),
      st(6, { turn: "outside", run: 1 }),
      st(8, { turn: "done", run: 1 }),
    ];
    const closed = [
      { issue: 7, labels: ["status:ready", "implement:auto", "status:needs-human"] },
      { issue: 5, labels: ["needs:help", "implement:auto", "status:in-progress"] },
      { issue: 5, labels: ["needs:help", "implement:auto", "status:in-progress"] },
      // 指揮がまだ終わりと知らない（閉じたの直しに任せる）
      { issue: 6, labels: ["needs:help"] },
      // 番のラベルが無い
      { issue: 8, labels: ["implement:interactive", "type:feat"] },
    ];
    assert.deepEqual(doneRelabels(states, closed), [
      { issue: 5, add: [], remove: ["status:in-progress", "needs:help"] },
      { issue: 7, add: [], remove: ["status:ready", "status:needs-human"] },
    ]);
  });
});
