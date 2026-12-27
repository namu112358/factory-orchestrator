/**
 * 前提の Issue（GitHub の Issue の依存の blocked by）が開いている間は着手しない（Issue #762）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { gateState, plan, planAll } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { readIssue } from "../../src/github/core/observe.ts";
import { renderBoard } from "../../src/telemetry/core/board.ts";
import {
  FAIL,
  GO,
  HOUR,
  ISSUE,
  MIN,
  T0,
  fires,
  implemented,
  ledger,
  observed,
  pull,
  run,
} from "./support/plan-fixtures.ts";

const NOW = T0 + HOUR;

describe("前提の Issue の読み（readIssue）", () => {
  it("issue_dependencies_summary の blocked_by（開いている前提の数）を読む。閉じた前提だけなら 0", () => {
    const summary = (blocked_by: number, total_blocked_by: number) =>
      readIssue({
        number: 7,
        state: "open",
        issue_dependencies_summary: {
          blocked_by,
          blocking: 0,
          total_blocked_by,
          total_blocking: 0,
        },
      })?.blockedBy;
    assert.equal(summary(1, 2), 1);
    assert.equal(summary(0, 2), 0);
  });

  it("欄が無い・形が合わない答えは、前提が無いものとして読む", () => {
    for (const issue_dependencies_summary of [undefined, null, {}, { blocked_by: -1 }, []]) {
      const read = readIssue({ number: 7, state: "open", issue_dependencies_summary });
      assert.equal(read?.blockedBy, 0, JSON.stringify(issue_dependencies_summary));
    }
  });
});

describe("前提が開いている間は着手しない", () => {
  it("next:implement があっても、前提が開いていれば起動しない。待っている理由は blockedBy に出る", () => {
    const p = plan(ledger(), observed({ labels: GO, blockedBy: 2 }), NOW, { room: true });
    assert.equal(p.phase, "implement-wait");
    assert.equal(p.job, null);
    assert.equal(fires(p).length, 0);
    assert.equal(p.blockedBy, 2);
    assert.equal(gateState(p, ledger()).turn, "human", "関門の待ちに入れない");
  });

  it("前提がすべて閉じれば、ふつうに起動する", () => {
    const p = plan(ledger(), observed({ labels: GO, blockedBy: 0 }), NOW, { room: true });
    assert.equal(p.job, "implement");
    assert.equal(p.blockedBy, 0);
    assert.deepEqual(
      fires(p).map((a) => a.job),
      ["implement"],
    );
  });

  it("リファインメント（next:refine・自動で拾うもの・整えの続き）も起動しない", () => {
    const cases = [
      { name: "next:refine", l: ledger(), labels: [LABELS.refine] },
      { name: "自動", l: ledger(), labels: ["priority:p1"] },
      {
        name: "整えの続き",
        l: ledger([run({ run: 1, job: "refine", end: "stopped", endedAt: T0 })]),
        labels: [] as string[],
      },
    ];
    for (const c of cases) {
      const p = plan(c.l, observed({ labels: c.labels, blockedBy: 1 }), NOW, {
        room: true,
        autoRefine: true,
      });
      assert.equal(fires(p).length, 0, c.name);
      assert.equal(p.blockedBy, 1, c.name);
    }
  });

  it("開いている PR の直しは、前提が開いていても止めない（着手した後で前提が足されても、途中で止めない）", () => {
    const p = plan(
      ledger([implemented()]),
      observed({ labels: GO, blockedBy: 1, pull: pull({ ci: FAIL(T0 + 40 * MIN) }) }),
      NOW,
      { room: true },
    );
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(
      fires(p).map((a) => a.job),
      ["fix"],
    );
    assert.equal(p.blockedBy, 0);
  });

  it("止めた Issue は関門の枠を取らず、枠は前提の無い Issue に回る", () => {
    const other = 8;
    const plans = planAll(
      [
        { ledger: ledger(), observed: observed({ labels: GO, blockedBy: 1 }) },
        {
          ledger: { ...ledger(), issue: other },
          observed: observed({ issue: other, labels: GO }),
        },
      ],
      NOW,
      undefined,
      { perOwner: 1, total: 1 },
    );
    assert.deepEqual(
      plans.filter((p) => fires(p).length > 0).map((p) => p.issue),
      [other],
    );
    assert.equal(plans.find((p) => p.issue === ISSUE)?.blockedBy, 1);
  });

  it("盤面は、止めた理由（開いている前提の数）を出す", () => {
    const html = renderBoard(
      {
        rows: [
          {
            issue: ISSUE,
            phase: "implement-wait",
            wait: null,
            job: null,
            run: null,
            turn: "human",
            slot: null,
            owner: null,
            nextAt: null,
            reviewedAt: null,
            blockedBy: 2,
          },
        ],
        reads: { calls: 0, limit: 1200 },
        limits: { perOwner: 3, refinePerOwner: { priority: 3, scope: 3 }, total: null },
      },
      NOW,
    );
    assert.match(html, /実装の待ち（前提の Issue が 2 本開いている）/u);
  });
});
