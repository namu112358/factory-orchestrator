/** 調査（仕事 research）の、次の仕事・ラベル */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { labelOf, writesOf } from "../../src/director/core/label-of.ts";
import { plan } from "../../src/director/core/plan.ts";
import { answerAuthors } from "../../src/dispatch/core/research-answer.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import type { RunEnd } from "../../src/flow/core/types.ts";
import { HOUR, ledger, MIN, observed, run, T0 } from "./support/plan-fixtures.ts";

const after = (end: RunEnd | null, labels: string[] = []) =>
  plan(
    ledger([run({ run: 1, job: "research", end, endedAt: end === null ? null : T0 + 5 * MIN })]),
    observed({ labels }),
    T0 + 6 * MIN,
    { room: false },
  );

describe("調査の回の後の、次の仕事", () => {
  it("答えが出ずに終わった回の後は、調査の待ちに戻る", () => {
    const p = after("stopped");
    assert.deepEqual([p.phase, p.job], ["research-wait", "research"]);
  });

  it("人が付けた合図は、調査の続きより優先する", () => {
    assert.equal(after("stopped", [LABELS.refine]).job, "refine");
    assert.equal(after("stopped", [LABELS.implement]).job, "implement");
  });

  it("type:spike が付いていても、調査は待ちから起動できる", () => {
    assert.equal(after("stopped", ["type:spike"]).job, "research");
  });

  it("枠の無い出し直しは、調査の待ちで関門を通す", () => {
    const expired = run({ run: 1, job: "research", end: "expired", endedAt: T0 + HOUR });
    const p = plan(ledger([expired]), observed(), T0 + HOUR, { room: false, slotless: true });
    assert.deepEqual([p.phase, p.job], ["research-wait", "research"]);
  });
});

describe("答えが出た後の、次の仕事", () => {
  it("next:human が外れても、合図が無ければ人の番のまま", () => {
    const p = after("researched");
    assert.deepEqual([p.phase, p.job], ["human-driven", null]);
  });

  it("人が付けた合図は、実装か整えに進める。next:human が残っていれば進めない", () => {
    assert.equal(after("researched", [LABELS.refine]).job, "refine");
    assert.equal(after("researched", [LABELS.implement]).job, "implement");
    assert.equal(after("researched", [LABELS.implement, LABELS.human]).job, null);
  });
});

describe("答えのコメントを書いた人", () => {
  const MARK = "<!-- routines-metrics:research run=2 -->";
  const from = (login: string | null, body: string | null) => ({ body, user: { login } });

  it("1 行めがその回の印のコメントだけを、書いた人ごとに 1 回数える", () => {
    const answers = [
      from("dev-a", `${MARK}\n\n## 答え`),
      from("dev-a", MARK),
      from("dev-b", `${MARK}\r\n## 答え`),
    ];
    assert.deepEqual(answerAuthors(answers, 2), ["dev-a", "dev-b"]);
  });

  it("前の回の印・1 行めに無い印・読めないコメントは数えない", () => {
    const others = [
      from("dev-a", "<!-- routines-metrics:research run=1 -->\n答え"),
      from("dev-a", "<!-- routines-metrics:research run=21 -->\n答え"),
      from("dev-a", `答え\n${MARK}`),
      from("dev-a", `> ${MARK}`),
      from("dev-a", null),
      from(null, MARK),
      { body: MARK, user: null },
      null,
    ];
    assert.deepEqual(answerAuthors(others, 2), []);
  });
});

describe("調査の状態のラベル", () => {
  it("待ちは自動のラベルを外し、調査中は state:working を付けて next:refine を残す", () => {
    assert.deepEqual(labelOf("research-wait", null), labelOf("refine-wait", null));
    const current = { issue: 7, labels: [LABELS.refine], fields: {} };
    assert.deepEqual(writesOf({ phase: "researching", wait: null, mode: null }, current), [
      { type: "labels", issue: 7, add: [LABELS.working], remove: [] },
    ]);
  });
});
