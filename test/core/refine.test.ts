/**
 * 整える仕事（refine）の決まり。
 * next:refine で整えの待ちに入る → 関門 → 整えの回 → refined で実装の待ちへ、と、その途中の場面を確かめる。
 * next:implement から始まる実装は、ほかのテストのファイルが確かめる。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { initialState } from "../../src/director/core/gate.ts";
import { isFireRequest } from "../../src/dispatch/core/dispatch.ts";
import { outcomeFits, parseDoneInput } from "../../src/dispatch/core/run.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { DONE_OUTCOMES, type Job } from "../../src/flow/core/types.ts";
import { toTurnEvent } from "../../src/github/core/github.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);

describe("台帳の次の仕事", () => {
  it("まだ番を持たない Issue の次の仕事は実装（前からある行と同じ）", () => {
    assert.equal(initialState(7).work, "implement");
  });
});

describe("/done refined（整え終えた）", () => {
  it("refined は /done の本文として受ける", () => {
    assert.ok(DONE_OUTCOMES.includes("refined"));
    const assessment = { risk: "risk:minor", effort: "effort:low", priority: "priority:p2" };
    assert.deepEqual(parseDoneInput({ issue: 7, run: 1, outcome: "refined", ...assessment }), {
      issue: 7,
      run: 1,
      outcome: "refined",
      assessment,
    });
  });
});

describe("仕事と終わり方", () => {
  it("整えは refined・refined-interactive・blocked・failed、実装とレビューの起こし直しは pr-created・blocked・failed", () => {
    const table: [Job, string[]][] = [
      ["refine", ["refined", "refined-interactive", "blocked", "failed"]],
      ["implement", ["pr-created", "blocked", "failed"]],
      ["rereview", ["pr-created", "blocked", "failed"]],
    ];
    for (const [job, fits] of table) {
      for (const outcome of DONE_OUTCOMES) {
        assert.equal(outcomeFits(job, outcome), fits.includes(outcome), `${job}:${outcome}`);
      }
    }
  });
});

describe("起動の遅れ（整えの回は実装と同じに扱う）", () => {
  it("整えの起動の依頼はキューの中身の形として受ける", () => {
    assert.equal(isFireRequest({ issue: 7, run: 1, job: "refine" }), true);
    assert.equal(
      isFireRequest({ issue: 7, run: 1, job: "deploy" }),
      false,
      "知らない仕事は受けない",
    );
  });
});

describe("GitHub の出来事の読み方（next:refine）", () => {
  const issues = (action: string, o: Record<string, unknown> = {}) => ({
    action,
    issue: { number: 7, labels: [] as { name: string }[], ...o },
  });

  it("next:refine を付けた → refine、外した → unrefine", () => {
    const label = { name: LABELS.refine };
    assert.deepEqual(toTurnEvent("issues", { ...issues("labeled"), label }, T), {
      issue: 7,
      event: { type: "refine", at: T },
    });
    assert.deepEqual(toTurnEvent("issues", { ...issues("unlabeled"), label }, T), {
      issue: 7,
      event: { type: "unrefine", at: T },
    });
  });

  it("next:refine を付けて Issue を開いた → refine。付けずに開いた → 無し", () => {
    const opened = issues("opened", {
      labels: [{ name: "type:feature" }, { name: LABELS.refine }],
    });
    assert.deepEqual(toTurnEvent("issues", opened, T), {
      issue: 7,
      event: { type: "refine", at: T },
    });
    assert.equal(toTurnEvent("issues", issues("opened"), T), null);
  });

  it("PR の出来事のラベルは読まない", () => {
    const pr = { action: "labeled", label: { name: LABELS.refine }, pull_request: { number: 9 } };
    assert.equal(toTurnEvent("pull_request", pr, T), null);
  });
});
