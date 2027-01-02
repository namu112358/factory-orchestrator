/** AFK の間は、衝突のほかは合格で Approve を待つ PR に、直しを頼まず Approve 待ちに置く。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { awaitMark } from "../../src/director/core/conflict-hold.ts";
import { type Ledger, plan, type PlanOptions, type RunRow } from "../../src/director/core/plan.ts";
import { afkByLogin, afkEndsAt, afkStartedAt } from "../../src/flow/core/afk.ts";
import { MAX_EXPIRED } from "../../src/flow/core/rules.ts";
import {
  awaitsOnlyApproval,
  draftSeen,
  leftAway,
  watched,
} from "../../src/github/core/attended.ts";
import { awaitsApprovalIn, stillAwaits } from "../../src/github/core/draft-check.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";
import * as fix from "./support/plan-fixtures.ts";

const { check, FAIL, HOUR, PASS, T0 } = fix;
/** レビュー待ちの期限は、とうに過ぎている */
const NOW = T0 + 24 * HOUR;
const UNTIL = NOW + 8 * HOUR;

const ledger = (...more: RunRow[]): Ledger => fix.ledger([fix.implemented(), ...more]);

/** 衝突し、Approve を待つ PR のある Issue */
const conflicted = (more: Partial<ObservedPull> = {}): Observed => {
  const green = { ci: PASS(T0), review: PASS(T0), draft: false };
  const pull = fix.pull({ ...green, conflict: true, awaitsApproval: true, ...more });
  return fix.observed({ labels: fix.WORKING, pull });
};

const AFK: PlanOptions = { holding: { until: UNTIL } };
const decide = (l: Ledger, o: Observed, options: PlanOptions = AFK) => {
  const p = plan(l, o, NOW, options);
  const fired = p.actions.flatMap((a) => (a.type === "fire" ? [a.job] : []));
  return { phase: p.phase, wait: p.wait, nextAt: p.nextAt, fired };
};
const HELD = { phase: "approve-wait", wait: null, nextAt: UNTIL, fired: [] };

describe("AFK の間に衝突した PR", () => {
  it("衝突だけなら、直しも期限切れの見直しも起動せず、Approve 待ちに置き、AFK が切れる時刻に見直す", () => {
    assert.deepEqual(decide(ledger(), conflicted()), HELD);
    const open = decide(ledger(), conflicted(), { holding: { until: null } });
    assert.deepEqual(open, { ...HELD, nextAt: null }, "終わりの予定が無い");
  });

  it("衝突の直しが期限切れで終わっていても、出し直さず、人待ちにもしない", () => {
    for (let n = 1; n <= MAX_EXPIRED; n++) {
      const expired = Array.from({ length: n }, (_, i) =>
        fix.run({ run: i + 2, job: "fix", pr: 20, sha: "a1", end: "expired", conflictOnly: true }),
      );
      assert.deepEqual(decide(ledger(...expired), conflicted()), HELD, `${n} 回`);
    }
  });

  it("AFK でなければ、今までどおり直す", () => {
    assert.deepEqual(decide(ledger(), conflicted(), { holding: null }).fired, ["fix"]);
  });

  const fixed: Record<string, Partial<ObservedPull>> = {
    "Approve が要らない": { awaitsApproval: false },
    検査も落ちている: { ci: FAIL(T0) },
    検査が流れていない: { ci: check("none") },
    レビューも落ちている: { review: FAIL(T0) },
    変更を求められている: { changesRequestedAt: T0 },
    列のテストでも落ちている: { queueFailed: true },
  };
  for (const [name, more] of Object.entries(fixed)) {
    it(`${name}なら、AFK の間も直す`, () => {
      assert.deepEqual(decide(ledger(), conflicted(more)).fired, ["fix"]);
    });
  }

  it("止めている間の draft の PR は Ready にせず、衝突が解けたらする", () => {
    const ready = (conflict: boolean) =>
      plan(ledger(), conflicted({ draft: true, conflict }), NOW, AFK).actions.some(
        (a) => a.type === "ready",
      );
    assert.deepEqual([ready(true), ready(false)], [false, true]);
  });
});

describe("AFK の間に衝突した、会話で進めた PR", () => {
  const talk = (more: Partial<ObservedPull> = {}) =>
    conflicted({ attended: { quietAt: T0 }, ...more });

  it("直しを頼まず、会話に任せ、AFK が切れる時刻に見直す", () => {
    assert.deepEqual(decide(fix.ledger([]), talk()), { ...HELD, phase: "human-driven" });
    const later = decide(fix.ledger([]), talk(), { holding: null });
    assert.deepEqual(later.fired, ["fix"], "AFK が切れた");
    assert.deepEqual(decide(fix.ledger([]), talk({ awaitsApproval: false })).fired, ["fix"]);
  });

  it("衝突しているかによらず、開いていて受け持つ PR だけを読む", () => {
    assert.equal(watched(talk()), true);
    assert.equal(watched(talk({ conflict: false, conflictPending: true })), true);
    assert.equal(watched(talk({ conflict: false })), true);
    assert.equal(watched(talk({ state: "closed" })), false);
    assert.equal(watched(talk({ attended: { quietAt: T0, outside: true } })), false);
    assert.equal(watched({ ...talk(), labels: ["next:human"] }), false);
  });

  it("検査とレビューが通り、merge-approval が待ちのときだけ、Approve だけを待つと読む", () => {
    const run = (name: string, conclusion: string | null, slug = "github-actions") => ({
      name,
      status: conclusion === null ? "in_progress" : "completed",
      conclusion,
      app: { slug },
    });
    const ok = [
      run("check", "success"),
      run("pr-title", "success"),
      run("pullfrog-approval", "success", "pullfrog"),
    ];
    const reads = (check_runs: unknown[], more: { reviews?: unknown } = {}) => ({
      checks: { check_runs },
      awaitsApproval: true,
      reviews: [],
      writers: new Set<string>(),
      ...more,
    });
    const head = { headSha: "a1", draft: false };
    assert.equal(awaitsOnlyApproval(reads(ok), head), true);
    assert.equal(awaitsOnlyApproval({ ...reads(ok), awaitsApproval: false }, head), false);
    assert.equal(awaitsOnlyApproval(reads([]), head), false, "検査が流れていない");
    const pull = fix.pull(head);
    assert.deepEqual(leftAway(reads(ok), pull), { awaitsApproval: true });
    const failing = leftAway(reads([...ok, run("extra", "failure")]), pull);
    assert.deepEqual([failing.awaitsApproval, failing.attended?.unfinished], [false, true]);
    const ready = { quietAt: null, ready: true, unfinished: false };
    const draft = { ...pull, draft: true };
    assert.deepEqual(draftSeen(reads(ok), draft), { attended: ready, awaitsApproval: true });
    assert.equal(draftSeen(reads([]), draft).awaitsApproval, false);
    assert.equal(awaitsOnlyApproval(reads([...ok, run("extra", "failure")]), head), false);
    const queued = [...ok, run("extra", "failure"), run("Mergify Merge Queue", null, "mergify")];
    assert.equal(awaitsOnlyApproval(reads(queued), head), false, "列の中で読まない失敗");
    const output = { title: "Dequeued — checks failed" };
    const left = [...ok, { ...run("Mergify Merge Queue", "failure", "mergify"), output }];
    assert.equal(awaitsOnlyApproval(reads(left), head), false, "列のテストでも落ちている");
    const asked = {
      state: "CHANGES_REQUESTED",
      commit_id: "a1",
      submitted_at: new Date(T0).toISOString(),
      user: { login: "dev-a", type: "User" },
      author_association: "OWNER",
    };
    assert.equal(awaitsOnlyApproval(reads(ok, { reviews: [asked] }), head), false);
    const given = { ...asked, state: "APPROVED" };
    assert.equal(awaitsOnlyApproval(reads(ok, { reviews: [given] }), head), false);
  });
});

describe("AFK の間に Approve を待っていた PR の印", () => {
  const SINCE = T0 + 1;
  type Seen = { more?: Partial<ObservedPull>; labels?: string[] };
  const mark = (now: number | null, since: number | null, { more, labels }: Seen = {}) => {
    const { labels: on, pull } = conflicted(more);
    assert.ok(pull);
    return awaitMark({ labels: labels ?? on, pull }, now, since);
  };
  const broken = { ci: FAIL(T0) };

  it("AFK の間は、衝突を除けば合格で Approve を待つ PR に付け、待たなくなったら外す", () => {
    assert.equal(mark(null, SINCE), SINCE);
    assert.equal(mark(null, SINCE, { more: { conflict: false } }), SINCE);
    assert.equal(mark(SINCE, SINCE, { more: broken }), null);
    assert.equal(mark(SINCE, SINCE, { more: { awaitsApproval: false } }), null);
  });

  it("AFK が終わった後は、付けも外しもしない。前の AFK の印は、次の AFK の間も替えない", () => {
    assert.equal(mark(null, null), null);
    assert.equal(mark(SINCE, null, { more: broken }), SINCE);
    assert.equal(mark(SINCE, SINCE + 1, { more: broken }), SINCE);
    assert.equal(mark(SINCE, SINCE + 1), SINCE);
  });

  it("マージされるか、閉じるか、人が引き取ったら、いつでも外す", () => {
    for (const since of [null, SINCE, SINCE + 1]) {
      assert.equal(mark(SINCE, since, { more: { state: "merged" } }), null);
      assert.equal(mark(SINCE, since, { more: { state: "closed" } }), null);
      assert.equal(mark(SINCE, since, { labels: ["next:human"] }), null);
      assert.equal(mark(SINCE, since, { more: { held: true } }), null, "PR に付いた");
    }
  });

  it("会話で進めた PR が、直しを受け持てない形に替わったら、いつでも外す", () => {
    for (const since of [null, SINCE, SINCE + 1]) {
      const outside = { attended: { quietAt: null, outside: true } };
      assert.equal(mark(SINCE, since, { more: outside }), null);
    }
  });

  it("会話で進めた PR は、Approve を待つかを読めなければ替えない", () => {
    const green = { ci: PASS(T0), review: PASS(T0), attended: { quietAt: T0 } };
    const unread = { labels: [], pull: fix.pull(green) };
    assert.equal(awaitMark(unread, SINCE, SINCE), SINCE);
    assert.equal(awaitMark(unread, null, SINCE), null);
    const read = { more: { attended: { quietAt: T0 }, awaitsApproval: false } };
    assert.equal(mark(SINCE, SINCE, read), null, "待っていないと読めた");
    assert.equal(mark(null, SINCE, { more: { attended: { quietAt: T0 } } }), SINCE);
    const issue = { labels: [], pull: fix.pull({ ci: PASS(T0), review: PASS(T0) }) };
    assert.equal(awaitMark(issue, SINCE, SINCE), null, "Issue の PR は、無ければ待っていない");
  });
});

describe("Approve を待つかを、この App の merge-approval から読む", () => {
  it("書き込みの権限のある人の Approve が今も効いていれば、待っていない", () => {
    const by = (state: string, login = "dev-a", association = "OWNER", type = "User") => ({
      state,
      commit_id: "before-merge",
      user: { login, type },
      author_association: association,
    });
    const waits = (...reviews: unknown[]) =>
      stillAwaits({ awaitsApproval: true, reviews, writers: new Set(["dev-w"]) });
    assert.equal(waits(), true);
    assert.equal(waits(by("APPROVED"), by("COMMENTED")), false);
    assert.equal(waits(by("APPROVED", "Dev-W", "NONE")), false);
    assert.equal(waits(by("APPROVED", "dev-x", "NONE")), true, "権限が無い");
    assert.equal(waits(by("APPROVED", "helper[bot]", "MEMBER", "Bot")), true);
    assert.equal(waits(by("DISMISSED")), true, "外された");
    assert.equal(waits(by("APPROVED"), by("CHANGES_REQUESTED")), true, "後で変更を求めた");
  });

  const answer = (conclusion: string, over: Record<string, unknown> = {}) => ({
    name: "merge-approval",
    status: "completed",
    conclusion,
    app: { id: 12 },
    ...over,
  });

  it("この App が書いた neutral だけを、待っていると読む", () => {
    assert.equal(awaitsApprovalIn([answer("neutral")], "12"), true);
    assert.equal(awaitsApprovalIn([answer("success")], "12"), false);
    assert.equal(awaitsApprovalIn([answer("neutral", { app: { id: 13 } })], "12"), false);
    assert.equal(awaitsApprovalIn([answer("neutral", { name: "other" })], "12"), false);
    assert.equal(awaitsApprovalIn([answer("neutral")], undefined), false);
    const at = (hour: number) => ({ started_at: new Date(T0 + hour * HOUR).toISOString() });
    const rewritten = [answer("success", at(2)), answer("neutral", at(1))];
    assert.equal(awaitsApprovalIn(rewritten, "12"), false, "新しいほうで決める");
  });
});

it("担当者が何人かいれば、いちばん早い終わりの予定で切れ、いちばん遅い始まりで数える", () => {
  const row = (login: string, until: number | null) => ({ login, since: T0, until, endedAt: null });
  const known = afkByLogin([row("a", UNTIL), row("b", NOW), row("c", null)]);
  assert.equal(afkEndsAt(["A", "b", "c"], known), NOW);
  assert.equal(afkEndsAt(["c"], known), null);
  const late = afkByLogin([{ ...row("a", null), since: NOW }, row("b", null)]);
  assert.equal(afkStartedAt(["A", "b", "helper[bot]"], late), NOW);
});
