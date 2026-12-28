/**
 * 直しなどの回が期限切れで終わった後、AI が作った PR がもう閉じている（マージされずに閉じた）なら、同じ仕事を出し直さずに
 * 人待ち（理由 pr-closed）にする。PR が開いているときは出し直す。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_EXPIRED } from "../../src/flow/core/rules.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const WORKING = [LABELS.implement, LABELS.working];

const observed = (o: Partial<Observed> = {}): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: WORKING,
  assignees: [],
  status: null,
  fields: {},
  pull: null,
  ...o,
});

const pull = (state: ObservedPull["state"]): ObservedPull => ({
  number: 20,
  state,
  draft: true,
  headSha: "f1",
  closedAt: state === "open" ? null : T0 + 2 * HOUR,
  ci: { state: "failure", completedAt: T0 + HOUR },
  review: { state: "success", completedAt: T0 + HOUR },
  changesRequestedAt: null,
  conflict: false,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: false,
  reopenedAt: null,
});

const run = (o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow => ({
  owner: null,
  pr: null,
  sha: null,
  requestedAt: T0,
  firedAt: T0,
  claimedAt: T0 + MIN,
  aliveAt: null,
  end: null,
  endedAt: null,
  madePr: null,
  ...o,
});

const withRuns = (...runs: RunRow[]): Ledger => ({ ...emptyLedger(ISSUE), runs });

const fires = (p: Plan) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: "fire" }> => a.type === "fire");

// 実装の回が PR #20 を作り、その後の直しの回が期限切れで終わった（続いた期限切れは 1 回で、MAX_EXPIRED 未満）
const ledger = withRuns(
  run({ run: 1, job: "implement", end: "pr-created", endedAt: T0 + HOUR, madePr: 20 }),
  run({
    run: 2,
    job: "fix",
    pr: 20,
    sha: "f1",
    requestedAt: T0 + 90 * MIN,
    firedAt: T0 + 90 * MIN,
    claimedAt: T0 + 91 * MIN,
    end: "expired",
    endedAt: T0 + 3 * HOUR,
  }),
);
const now = T0 + 3 * HOUR + MIN;

describe("期限切れの後の出し直しと、閉じた PR（Issue #215）", () => {
  it("前提: 続いた期限切れは MAX_EXPIRED 未満", () => {
    assert.ok(MAX_EXPIRED > 1);
  });

  it("PR がマージされずに閉じている: 出し直さず、人待ち（pr-closed）", () => {
    const p = plan(ledger, observed({ pull: pull("closed") }), now);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "pr-closed");
    assert.deepEqual(fires(p), []);
    assert.ok(
      p.actions.some(
        (a) => a.type === "wait" && a.reason === "pr-closed" && a.run === null && a.sha === "f1",
      ),
    );
  });

  it("PR が閉じた人待ち（pr-closed）を人が解いた後: 直しを出し直さず、合図のとおり実装の待ちに進む", () => {
    const since = T0 + 3 * HOUR;
    const released: Ledger = {
      ...ledger,
      waits: [
        {
          reason: "pr-closed",
          since,
          labelWrittenAt: since,
          releasedAt: since + MIN,
          labelClearedAt: since + MIN,
          run: null,
          sha: "f1",
          toldAt: null,
        },
      ],
    };
    const p = plan(released, observed({ pull: pull("closed") }), since + 2 * MIN);
    assert.equal(p.phase, "implement-wait");
    assert.equal(p.wait, null);
    assert.deepEqual(
      fires(p).map((a) => a.job),
      ["implement"],
    );
  });

  it("PR が開いている: 今までどおり同じ仕事（fix）を出し直す", () => {
    const p = plan(ledger, observed({ pull: pull("open") }), now);
    assert.equal(p.phase, "fixing");
    assert.equal(p.wait, null);
    assert.deepEqual(
      fires(p).map((a) => a.job),
      ["fix"],
    );
  });
});
