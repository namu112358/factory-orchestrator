/**
 * 土台との衝突だけを理由にした直しは MAX_FIXES に数えず、1 つの PR につき 1 時間に 1 回までにする。起動から台帳までを通して確かめる
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  gateState,
  type Ledger,
  plan,
  type Plan,
  type RunRow,
} from "../../src/director/core/plan.ts";
import { occupiesSlot } from "../../src/dispatch/core/slot.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import {
  AI_DEADLINE_MS,
  CONFLICT_FIX_GAP_MS,
  MAX_FIXES,
  OUTSIDE_DEADLINE_MS,
} from "../../src/flow/core/rules.ts";
import type { Job, RunEnd } from "../../src/flow/core/types.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 30);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const PASS = { state: "success", completedAt: T0 } as const;
const FAIL = { state: "failure", completedAt: T0 } as const;
const RUNNING = { state: "pending", completedAt: null } as const;
const NONE = { state: "none", completedAt: null } as const;

const seen = (headSha: string, over: Partial<ObservedPull> = {}, labels: string[] = []) => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: [LABELS.implement, ...(labels.length > 0 ? labels : [LABELS.working])],
  assignees: [],
  status: null,
  fields: {},
  pull: {
    number: 20,
    state: "open" as const,
    draft: false,
    headSha,
    closedAt: null,
    ci: PASS,
    review: PASS,
    changesRequestedAt: null,
    conflict: false,
    reopenedAt: null,
    conflictPending: false,
    queueFailed: false,
    queueLeft: false,
    behind: false,
    ...over,
  },
});

const row = (o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow => ({
  owner: null,
  pr: 20,
  sha: `old${o.run}`,
  requestedAt: T0 + o.run,
  firedAt: T0 + o.run,
  claimedAt: T0 + o.run,
  aliveAt: null,
  end: "fixed",
  endedAt: T0 + o.run,
  madePr: null,
  ...o,
});

const ledgerOf = (...runs: RunRow[]): Ledger => ({
  ...emptyLedger(ISSUE),
  runs: [
    row({ run: 1, job: "implement", pr: null, sha: null, end: "pr-created", madePr: 20 }),
    ...runs,
  ],
});

/** 検査の失敗などで頼んだ直しが、上限まで終わったところ */
const spent = (conflictOnly?: false): RunRow[] =>
  Array.from({ length: MAX_FIXES }, (_, i) =>
    row({ run: i + 2, job: "fix", ...(conflictOnly === undefined ? {} : { conflictOnly }) }),
  );

const firedJobs = (p: Plan): Job[] => p.actions.flatMap((a) => (a.type === "fire" ? [a.job] : []));

function step(ledger: Ledger, observed: Observed, now: number) {
  const p = plan(ledger, observed, now);
  return { p, jobs: firedJobs(p), ledger: applyPlan(ledger, p.actions, now) };
}

const end = (ledger: Ledger, how: RunEnd, at: number): Ledger => ({
  ...ledger,
  runs: ledger.runs.map((r, i) =>
    i === ledger.runs.length - 1 ? { ...r, firedAt: at, claimedAt: at, end: how, endedAt: at } : r,
  ),
});

const CONFLICT = { conflict: true };

/** NOW に衝突の直しを頼み、10 分で送り終えたところ */
const NOW = T0 + 5 * HOUR;
const DUE = NOW + CONFLICT_FIX_GAP_MS;
function solvedOnce(ledger = ledgerOf()): Ledger {
  const asked = step(ledger, seen("h0", CONFLICT), NOW);
  assert.deepEqual(asked.jobs, ["fix"]);
  return end(asked.ledger, "fixed", NOW + 10 * MIN);
}

describe("衝突だけの直しの数え方", () => {
  it("上限を超えてくり返しても、見直しにも人待ちにもならない。後の検査の失敗は、1 回めから数える", () => {
    let ledger = ledgerOf();
    let now = NOW;
    const rounds = MAX_FIXES + 2;
    for (let n = 0; n < rounds; n++) {
      const asked = step(ledger, seen(`c${n}`, CONFLICT), now);
      assert.deepEqual([asked.jobs, asked.p.wait], [["fix"], null], `${n + 1} 回め`);
      ledger = end(asked.ledger, "fixed", now + 10 * MIN);
      now += CONFLICT_FIX_GAP_MS;
    }
    const jobs: Job[] = [];
    for (let n = 0; n <= MAX_FIXES; n++) {
      const failed = step(ledger, seen(`f${n}`, { ci: FAIL }), now + n * HOUR);
      jobs.push(...failed.jobs);
      ledger = end(failed.ledger, "fixed", now + n * HOUR + MIN);
    }
    assert.deepEqual(jobs, [...Array.from({ length: MAX_FIXES }, () => "fix"), "reassess"]);
  });

  it("間に衝突の直しが挟まっても、検査の失敗の直しは 3 回で上限になる", () => {
    const mixed = [
      row({ run: 2, job: "fix", conflictOnly: false }),
      row({ run: 3, job: "fix", conflictOnly: true }),
      row({ run: 4, job: "fix", conflictOnly: false }),
      row({ run: 5, job: "fix", conflictOnly: true }),
    ];
    const failing = seen("h0", { ci: FAIL });
    assert.deepEqual(step(ledgerOf(...mixed), failing, NOW).jobs, ["fix"]);
    const third = row({ run: 6, job: "fix", conflictOnly: false });
    assert.deepEqual(step(ledgerOf(...mixed, third), failing, NOW).jobs, ["reassess"]);
    const reassessed = row({ run: 7, job: "reassess", conflictOnly: false });
    const limited = step(ledgerOf(...mixed, third, reassessed), failing, NOW);
    assert.deepEqual([limited.jobs, limited.p.wait], [[], "fix-limit"]);
  });

  for (const [what, ci] of [
    ["まだ無い", NONE],
    ["流れている", RUNNING],
    ["通っている", PASS],
  ] as const) {
    it(`CI が${what}衝突は、上限と見直しの後でも直しを頼む`, () => {
      const used = ledgerOf(...spent(false), row({ run: MAX_FIXES + 2, job: "reassess" }));
      const asked = step(used, seen("h0", { ...CONFLICT, ci }), NOW);
      assert.deepEqual([asked.jobs, asked.p.wait], [["fix"], null]);
      assert.equal(asked.ledger.runs.at(-1)?.conflictOnly, true);
    });
  }

  for (const [what, over] of [
    ["検査の失敗", { ci: FAIL }],
    ["題と本文のチェックの失敗", { ci: FAIL, bodyOnly: true }],
    ["レビューの失敗", { review: FAIL }],
    ["変更の要求", { changesRequestedAt: T0 }],
    ["列のテストの失敗", { queueFailed: true, queueLeft: true }],
  ] as const) {
    it(`衝突に${what}が重なったら、今までどおり数え、1 時間は待たない`, () => {
      const both = seen("h1", { ...CONFLICT, ...over });
      const asked = step(solvedOnce(), both, NOW + 20 * MIN);
      assert.deepEqual(asked.jobs, ["fix"]);
      assert.equal(asked.ledger.runs.at(-1)?.conflictOnly, false);
      assert.deepEqual(step(ledgerOf(...spent(false)), both, NOW).jobs, ["reassess"]);
    });
  }

  it("前の版の回（理由の印が無い）は、今までどおり数える", () => {
    assert.deepEqual(step(ledgerOf(...spent()), seen("h0", { ci: FAIL }), NOW).jobs, ["reassess"]);
  });

  it("前の版が fix-limit で止めた衝突だけの PR は、人がラベルを外すと直しを頼む", () => {
    const wait = {
      reason: "fix-limit" as const,
      since: NOW - HOUR,
      labelWrittenAt: NOW - HOUR,
      releasedAt: null,
      labelClearedAt: null,
      run: null,
      sha: "h0",
      toldAt: null,
    };
    const used = ledgerOf(...spent(), row({ run: MAX_FIXES + 2, job: "reassess" }));
    const held = { ...used, waits: [wait] };
    assert.equal(step(held, seen("h0", CONFLICT, [LABELS.help]), NOW).p.wait, "fix-limit");
    assert.deepEqual(step(held, seen("h0", CONFLICT), NOW).jobs, ["fix"]);
  });
});

describe("衝突の直しの間を 1 時間空ける", () => {
  it("待つ間は、人待ちにせず、枠を使わず、期限切れにもならない。1 時間たったら 1 回だけ頼む", () => {
    let ledger = solvedOnce();
    // 待つ間に土台が何度進んでも、頭が替わっても、起きるのは同じ時刻
    for (const [sha, at] of [
      ["h1", 20],
      ["h1", 40],
      ["h2", 59],
    ] as const) {
      const rest = step(ledger, seen(sha, CONFLICT), NOW + at * MIN);
      assert.deepEqual([rest.p.phase, rest.p.wait, rest.p.job], ["fix-wait", null, null]);
      assert.equal(rest.p.nextAt, DUE);
      assert.deepEqual(
        rest.p.actions.filter((a) => a.type !== "see-head"),
        [],
        "起動も、ラベルも、知らせも無い",
      );
      const gate = gateState(rest.p, rest.ledger);
      assert.deepEqual([gate.turn, occupiesSlot(gate)], ["outside", false]);
      ({ ledger } = rest);
    }
    const asked = step(ledger, seen("h2", CONFLICT), DUE);
    assert.deepEqual(asked.jobs, ["fix"]);
    const running = step(asked.ledger, seen("h2", CONFLICT), DUE + MIN);
    assert.deepEqual(running.jobs, []);
  });

  it("空きが無くて遅れて起動しても、外の番の期限切れにならない", () => {
    const late = plan(solvedOnce(), seen("h1", CONFLICT), NOW + 3 * OUTSIDE_DEADLINE_MS, {
      room: false,
    });
    assert.deepEqual([late.phase, late.wait, late.job], ["fix-wait", null, "fix"]);
  });

  it("待つ間に衝突が消えたら Approve 待ちに戻り、検査が落ちたら待たずに直しを頼む", () => {
    const { ledger } = step(solvedOnce(), seen("h1", CONFLICT), NOW + 20 * MIN);
    assert.equal(step(ledger, seen("h1"), NOW + 30 * MIN).p.phase, "approve-wait");
    const failed = step(ledger, seen("h1", { ci: FAIL }), NOW + 30 * MIN);
    assert.deepEqual(failed.jobs, ["fix"]);
    assert.equal(failed.ledger.runs.at(-1)?.conflictOnly, false);
  });

  it("期限切れの出し直しは、数えず、1 時間も待たない。印を継ぎ、出し直した時刻から次の 1 時間を数える", () => {
    const asked = step(ledgerOf(), seen("h0", CONFLICT), NOW);
    const claimed = {
      ...asked.ledger,
      runs: asked.ledger.runs.map((r) =>
        r.end === null ? { ...r, firedAt: NOW, claimedAt: NOW } : r,
      ),
    };
    const late = NOW + AI_DEADLINE_MS + MIN;
    assert.ok(late < DUE);
    // 計算中で衝突が読めなくても、前の回の印を継ぐ
    const reissued = step(claimed, seen("h0", { conflictPending: true }), late);
    assert.deepEqual(reissued.jobs, ["fix"]);
    assert.equal(reissued.ledger.runs.at(-2)?.end, "expired");
    assert.equal(reissued.ledger.runs.at(-1)?.conflictOnly, true);
    const done = end(reissued.ledger, "fixed", late + MIN);
    const rest = step(done, seen("h1", CONFLICT), late + 2 * MIN);
    assert.equal(rest.p.nextAt, late + CONFLICT_FIX_GAP_MS);
  });

  it("別の PR の衝突の直しは、間に数えない", () => {
    const other = row({ run: 2, job: "fix", pr: 19, requestedAt: NOW - MIN, conflictOnly: true });
    assert.deepEqual(step(ledgerOf(other), seen("h0", CONFLICT), NOW).jobs, ["fix"]);
  });
});

describe("同じ頭の commit", () => {
  it("衝突の直しは重ねて頼まない（1 時間たっても）", () => {
    const again = step(solvedOnce(), seen("h0", CONFLICT), DUE + MIN);
    assert.deepEqual([again.jobs, again.p.phase], [[], "review-wait"]);
  });

  it("blocked で終えたら、すぐ答え待ちにする", () => {
    const asked = step(ledgerOf(), seen("h0", CONFLICT), NOW);
    const blocked = end(asked.ledger, "blocked", NOW + MIN);
    const p = plan(blocked, seen("h0", CONFLICT), NOW + 2 * MIN);
    assert.deepEqual([p.phase, p.wait, firedJobs(p)], ["human-wait", "answer", []]);
  });

  it("衝突の直しが頭を替えずに終わった後、ほかが落ちたら 1 回だけ頼む", () => {
    const failing = seen("h0", { ci: FAIL });
    const failed = step(solvedOnce(), failing, NOW + 20 * MIN);
    assert.deepEqual(failed.jobs, ["fix"]);
    const done = end(failed.ledger, "fixed", NOW + 30 * MIN);
    assert.deepEqual(step(done, failing, NOW + 40 * MIN).jobs, []);
    assert.deepEqual(step(done, seen("h0", CONFLICT), DUE).jobs, [], "衝突はもう頼んだ頭");
  });

  it("ほかの理由の直しが頭を替えずに終わった後、衝突だけになったら 1 回だけ頼む", () => {
    const failed = step(ledgerOf(), seen("h0", { review: FAIL }), NOW);
    const replied = end(failed.ledger, "fixed", NOW + MIN);
    const asked = step(replied, seen("h0", CONFLICT), NOW + 2 * MIN);
    assert.deepEqual(asked.jobs, ["fix"]);
    const done = end(asked.ledger, "fixed", NOW + 3 * MIN);
    assert.deepEqual(step(done, seen("h0", CONFLICT), DUE + HOUR).jobs, []);
  });

  it("前の版の回（理由の印が無い）を頼んだ頭には、今までどおり頼まない", () => {
    const before = ledgerOf(row({ run: 2, job: "fix", sha: "h0" }));
    assert.deepEqual(step(before, seen("h0", CONFLICT), NOW).jobs, []);
  });
});

it("見直しの回を衝突だけの PR に出し直しても、衝突の直しに数えない", () => {
  const lost = row({ run: MAX_FIXES + 2, job: "reassess", sha: "h0", end: "expired" });
  const again = step(ledgerOf(...spent(false), lost), seen("h0", CONFLICT), NOW);
  assert.deepEqual(again.jobs, ["reassess"]);
  assert.equal(again.ledger.runs.at(-1)?.conflictOnly, false);
});

describe("頼んだ時点の、返信の無い指摘の ID（Issue #1837）", () => {
  const found = { ids: ["thread:t1", "review:11"], lastAt: T0 } as const;
  const lastOf = (ledger: Ledger, over: Partial<ObservedPull>) => {
    const asked = step(ledger, seen("h0", { ci: FAIL, ...over }), NOW);
    return { jobs: asked.jobs, run: asked.ledger.runs.at(-1) };
  };

  for (const [job, before] of [
    ["fix", []],
    ["reassess", spent(false)],
  ] as const) {
    it(`${job} の回の行に残す`, () => {
      const { jobs, run } = lastOf(ledgerOf(...before), { findings: found });
      assert.deepEqual([jobs, run?.findings], [[job], found.ids]);
    });
  }

  it("0 件は空で残し、不明と、読まなかったときは残さない", () => {
    const empty = lastOf(ledgerOf(), { findings: { ids: [], lastAt: null } });
    assert.deepEqual(empty.run?.findings, []);
    for (const over of [{ findings: null }, {}]) {
      const { jobs, run } = lastOf(ledgerOf(), over);
      assert.deepEqual(jobs, ["fix"]);
      assert.equal(run !== undefined && "findings" in run, false);
    }
  });
});
