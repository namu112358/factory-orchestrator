/** 会話で進めた PR に、Ready の後に通っていないチェックが残ったら、期限の後に人に 1 回知らせる */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import { type Ledger, plan } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { OUTSIDE_DEADLINE_MS, ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import type { WaitReason } from "../../src/flow/core/types.ts";
import { leftChecks, maybeLeft, readAttended } from "../../src/github/core/attended.ts";
import { type Observed, type ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 30);
const HOUR = 60 * 60_000;
const HEAD = "a".repeat(40);
const PR = 900;
const HELP = [LABELS.help];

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
const GREEN = [...NAMED, check("pullfrog-approval", "success", { slug: "pullfrog" })];

describe("会話で進めた PR に、Ready の後に通っていないチェックが残っている", () => {
  const leftOf = (...more: Run[]) => leftChecks({ check_runs: [...GREEN, ...more] });
  const other = (conclusion: string | null, slug = "someone") =>
    check("extra", conclusion, { slug, min: 5 });
  const queue = (conclusion: string | null) =>
    check("Mergify Merge Queue", conclusion, { slug: "mergify" });

  it("落ちた・止まった・終わらないチェックが残れば、最後に動いた時刻と一緒に返す", () => {
    for (const [conclusion, min] of [
      ["failure", 6],
      ["cancelled", 6],
      ["action_required", 6],
      [null, 5],
    ] as const) {
      assert.deepEqual(
        leftOf(other(conclusion)),
        {
          checksMovedAt: T0 + min * 60_000,
          attended: { quietAt: null, ready: false, unfinished: true },
        },
        String(conclusion),
      );
    }
    assert.equal(leftChecks({ check_runs: NAMED })?.attended?.unfinished, true, "レビュー役が無い");
    const named = [check("check", "failure"), ...GREEN.slice(1)];
    assert.equal(leftChecks({ check_runs: named })?.attended?.unfinished, true, "設定の名前");
    const statuses = [{ context: "x", state: "failure", created_at: new Date(T0).toISOString() }];
    const status = leftChecks({ check_runs: GREEN, statuses });
    assert.equal(status?.attended?.unfinished, true, "commit status");
  });

  it("全部通ったときと、数えないチェックだけが残ったときは、何も残っていない", () => {
    const own = ROUTINE_PR_AUTHOR.replace("[bot]", "");
    const uncounted = [check("merge-approval", "neutral", { slug: own }), queue("neutral")];
    assert.equal(leftOf(), null);
    assert.equal(leftOf(other("skipped"), ...uncounted), null);
    assert.equal(leftOf(check("checks-passed", "failure", { slug: own })), null);
  });

  it("列に入っている間は、残っていても知らせず、知らせた人待ちも解かない", () => {
    const quiet = { quietAt: null, ready: false, unfinished: false };
    assert.deepEqual(leftOf(other("failure"), queue(null))?.attended, quiet);
    const named = [check("check", "failure"), ...GREEN.slice(1), queue(null)];
    assert.deepEqual(leftChecks({ check_runs: named })?.attended, quiet);
    assert.equal(leftOf(queue(null)), null);
    assert.equal(leftOf(other("failure"), queue("neutral"))?.attended?.unfinished, true, "外れた");
  });
});

const open = (more: Partial<ObservedPull>, labels: string[] = [], draft = false): Observed => {
  const o = readAttended({
    number: PR,
    state: "open",
    draft,
    user: { login: ROUTINE_PR_AUTHOR },
    head: { ref: "someone/thread-x", sha: HEAD, repo: { full_name: "o/r" } },
    base: { ref: "main", repo: { full_name: "o/r" } },
    labels: labels.map((name) => ({ name })),
    mergeable: true,
    mergeable_state: "clean",
  });
  assert.ok(o?.pull);
  return { ...o, pull: { ...o.pull, ...more } };
};
const left = (movedAt: number | null, labels: string[] = [], unfinished = true) =>
  open({ checksMovedAt: movedAt, attended: { quietAt: null, ready: false, unfinished } }, labels);

const step = (l: Ledger, o: Observed, now: number) => {
  const p = plan(l, o, now, { room: true });
  return { p, next: applyPlan(l, p.actions, now) };
};
const waits = (p: { actions: readonly { type: string }[] }) =>
  p.actions.filter((a) => a.type === "wait").length;
/** 知らせて、ラベルも書き終えた */
const told = (reason: WaitReason, unfinished: boolean): Ledger => ({
  ...emptyLedger(PR),
  heads: [{ pr: PR, sha: HEAD, firstSeenAt: T0 }],
  waits: [
    {
      reason,
      since: T0 + 1,
      labelWrittenAt: T0 + 1,
      releasedAt: null,
      labelClearedAt: null,
      run: null,
      sha: HEAD,
      toldAt: null,
      ...(unfinished ? { unfinished } : {}),
    },
  ],
});

describe("通っていないチェックが残った、会話で進めた Ready の PR", () => {
  it("読むのは、受け持てる・衝突の無い・next:human の無い、Ready の PR だけ", () => {
    assert.equal(maybeLeft(open({})), true);
    assert.equal(maybeLeft(open({}, [], true)), false, "draft");
    assert.equal(maybeLeft(open({}, [LABELS.human])), false);
    assert.equal(maybeLeft(open({ conflict: true })), false);
    assert.equal(maybeLeft(open({ conflictPending: true })), false);
    assert.equal(maybeLeft(open({ state: "closed" })), false);
    assert.equal(maybeLeft(open({ attended: { quietAt: null, outside: true } })), false);
  });

  it("最後に動いてから 4 時間で 1 回だけ知らせ、直しは頼まず、通れば解く", () => {
    const moved = T0 + 9 * HOUR;
    const due = moved + OUTSIDE_DEADLINE_MS;
    const first = step(emptyLedger(PR), left(moved), T0);
    assert.deepEqual([first.p.phase, first.p.nextAt], ["human-driven", due]);
    assert.equal(step(first.next, left(moved), due - 1).p.wait, null);
    const { p, next } = step(first.next, left(moved), due);
    assert.deepEqual([p.phase, p.wait, waits(p)], ["human-wait", "expired", 1]);
    assert.ok(p.actions.every((a) => a.type !== "fire"));
    const l = { ...next, waits: next.waits.map((w) => ({ ...w, labelWrittenAt: due })) };
    const again = step(l, left(moved, HELP), due + 9 * HOUR);
    assert.deepEqual([again.p.wait, waits(again.p)], ["expired", 0]);
    assert.equal(step(l, left(moved, HELP, false), due + HOUR).p.wait, "expired", "列の中");
    const passed = step(l, open({}, HELP), due + HOUR);
    assert.deepEqual([passed.p.phase, passed.p.wait], ["human-driven", null]);
    assert.equal(step(passed.next, left(moved), due + 20 * HOUR).p.wait, null, "同じ頭");
  });

  it("列に入っている間と next:human では、期限を過ぎても知らせない", () => {
    const { next } = step(emptyLedger(PR), left(T0), T0);
    for (const o of [left(T0, [], false), left(T0, [LABELS.human])]) {
      const { p } = step(next, o, T0 + 9 * HOUR);
      assert.deepEqual([p.phase, p.wait, p.nextAt], ["human-driven", null, null]);
    }
  });

  it("draft の間に知らせたものは、残っている間は解かず、知らせ直さない", () => {
    const { p } = step(told("expired", true), left(T0, HELP), T0 + 20 * HOUR);
    assert.deepEqual([p.phase, p.wait, waits(p)], ["human-wait", "expired", 0]);
  });

  it("門を待つ人待ちは、チェックが残っていても解き、残ったチェックは別に知らせる", () => {
    const at = T0 + 20 * HOUR;
    const freed = step(told("gate-missing", false), left(T0, HELP), at);
    assert.equal(freed.p.wait, null);
    const computing = open({ conflictPending: true }, HELP);
    const held = step(told("gate-missing", false), computing, at);
    assert.equal(held.p.wait, "gate-missing", "衝突の計算中は決めない");
    assert.ok(freed.p.nextAt !== null);
    assert.equal(step(freed.next, left(T0), freed.p.nextAt).p.wait, "expired");
  });
});
