/**
 * 実装しない種類（flow.json の triage の exclude）は、合図があってもリファインメント・実装を起動しない
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { excludedStart } from "../../src/director/core/next-work.ts";
import { gateState, plan, planAll } from "../../src/director/core/plan.ts";
import { FLOW } from "../../src/flow/core/flow.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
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
const EXCLUDED = FLOW.triage.filter((t) => t.kind === "exclude").map((t) => t.name);
const SIGNALS = [
  { name: "next:refine", labels: [LABELS.refine], phase: "refine-wait", job: "refine" },
  { name: "next:implement", labels: GO, phase: "implement-wait", job: "implement" },
] as const;

describe("実装しない種類の着手（excludedStart）", () => {
  it("flow.json に exclude の種類がある", () => {
    assert.ok(EXCLUDED.length > 0);
  });

  it("リファインメント・実装の着手だけを止める", () => {
    for (const name of EXCLUDED) {
      assert.equal(excludedStart("refine", [name]), true, name);
      assert.equal(excludedStart("implement", [name]), true, name);
      for (const job of ["fix", "rereview", "reassess", null] as const) {
        assert.equal(excludedStart(job, [name]), false, `${name} ${job}`);
      }
    }
    assert.equal(excludedStart("implement", ["priority:p1"]), false);
  });
});

describe("合図があっても、実装しない種類には起動しない", () => {
  for (const name of EXCLUDED) {
    for (const s of SIGNALS) {
      it(`${name} に ${s.name}: 起動せず、止めた理由が excluded に出る`, () => {
        const p = plan(ledger(), observed({ labels: [...s.labels, name] }), NOW, { room: true });
        assert.equal(p.phase, s.phase);
        assert.equal(p.job, null);
        assert.equal(fires(p).length, 0);
        assert.equal(p.excluded, true);
        assert.equal(gateState(p, ledger()).turn, "human", "関門の待ちに入れない");
        assert.ok(!p.actions.some((a) => a.type === "wait"), "ラベルを人の番に書き換えない");
      });
    }
  }

  for (const s of SIGNALS) {
    it(`ほかの種類は ${s.name} で今までどおり起動する`, () => {
      const p = plan(ledger(), observed({ labels: [...s.labels, "priority:p1"] }), NOW, {
        room: true,
      });
      assert.equal(p.job, s.job);
      assert.equal(p.excluded, false);
      assert.deepEqual(
        fires(p).map((a) => a.job),
        [s.job],
      );
    });
  }

  it("リファインメントの続き（refined 以外で終えた後）も起動しない", () => {
    const l = ledger([run({ run: 1, job: "refine", end: "stopped", endedAt: T0 })]);
    const p = plan(l, observed({ labels: [EXCLUDED[0]!] }), NOW, { room: true });
    assert.equal(fires(p).length, 0);
    assert.equal(p.excluded, true);
  });

  it("開いている PR の直しは止めない", () => {
    const p = plan(
      ledger([implemented()]),
      observed({ labels: [...GO, EXCLUDED[0]!], pull: pull({ ci: FAIL(T0 + 40 * MIN) }) }),
      NOW,
      { room: true },
    );
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(
      fires(p).map((a) => a.job),
      ["fix"],
    );
    assert.equal(p.excluded, false);
  });

  it("止めた Issue は関門の枠を取らず、枠はほかの Issue に回る", () => {
    const other = 8;
    const plans = planAll(
      [
        { ledger: ledger(), observed: observed({ labels: [...GO, EXCLUDED[0]!] }) },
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
    assert.equal(plans.find((p) => p.issue === ISSUE)?.excluded, true);
  });

  it("盤面は、止めた理由（実装しない種類）を出す", () => {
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
            excluded: true,
          },
        ],
        reads: { calls: 0, limit: 1200 },
        limits: { perOwner: 3, refinePerOwner: { priority: 3, scope: 3 }, total: null },
      },
      NOW,
    );
    assert.match(html, /実装の待ち（実装しない種類）/u);
  });
});
