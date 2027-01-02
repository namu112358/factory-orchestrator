/** 調査（仕事 research）の、次の仕事・ラベル */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addingNow,
  handedBy,
  labelOf,
  removingNow,
  takenNow,
  takingNext,
  writesOf,
} from "../../src/director/core/label-of.ts";
import { readyCleared } from "../../src/director/core/plan-ledger.ts";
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

const signalled = (labels: string[], more: Partial<Parameters<typeof observed>[0]> = {}) =>
  plan(ledger(), observed({ labels, ...more }), T0, { room: false, autoRefine: true });

describe("合図 next:research", () => {
  const { implement, refine, research } = LABELS;

  it("整え・実装の合図より先に見る。人が頼んだリファインメントと同じ順に並べ、自動で拾ったものに数えない", () => {
    const p = signalled([implement, refine, research]);
    assert.deepEqual([p.phase, p.job, p.auto], ["research-wait", "research", false]);
    assert.equal(p.rank, signalled([refine]).rank);
  });

  it("実装しない種類でも、調査だけは起動する", () => {
    for (const type of ["type:spike", "type:epic", "type:kaizen"]) {
      assert.equal(signalled([type, research]).job, "research", type);
      assert.equal(signalled([type, refine]).job, null, type);
      assert.equal(signalled([type, implement]).job, null, type);
    }
  });

  it("前提の Issue が開いている間は待つ", () => {
    const p = signalled([research], { blockedBy: 2 });
    assert.deepEqual([p.phase, p.job, p.blockedBy], ["research-wait", null, 2]);
  });

  it("next:human が付いていれば始めない", () => {
    assert.equal(signalled([research, LABELS.human]).phase, "human-driven");
  });

  it("続けるのに要る合図が無い人待ち（missing）を解く", () => {
    const refined = ledger([run({ run: 1, job: "refine", end: "refined", endedAt: T0 })]);
    const at = (labels: string[]) => plan(refined, observed({ labels }), T0 + MIN, { room: false });
    assert.equal(at([]).wait, "missing");
    assert.equal(at([research]).job, "research");
  });
});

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

  it("外し中の間だけ、付いている 3 つの合図を外す", () => {
    const { implement, refine, research, working } = LABELS;
    const all = [research, refine, implement, working];
    assert.deepEqual(new Set(takenNow(true, all)), new Set([research, refine, implement]));
    assert.deepEqual(takenNow(true, [research, working]), [research]);
    assert.deepEqual(takenNow(false, all), []);
  });

  it("外し中は、next:research の付いた Issue の調査を起動したときに始まり、無い姿を見たら終わる", () => {
    const { implement, research } = LABELS;
    assert.equal(takingNext(false, [research], true), true);
    assert.equal(takingNext(false, [implement], true), false);
    assert.equal(takingNext(true, [research, implement], false), true);
    assert.equal(takingNext(true, [implement], false), false);
    assert.equal(takingNext(false, [research], false), false);
  });

  it("外し終えた後の調査の終わりは、付いている next:research を外し残りに数えない", () => {
    assert.equal(handedBy("researched", true), "researched");
    assert.equal(handedBy("researched", false), "wrote");
    assert.equal(handedBy("refined-interactive", true), "wrote");
  });

  it("整えの終わりの控えに残った next:implement は、調査中だけ捨てる", () => {
    const adding = [LABELS.implement, LABELS.human];
    assert.deepEqual(addingNow("researching", adding, []), [LABELS.human]);
    assert.deepEqual(addingNow("research-wait", [LABELS.implement], []), [LABELS.implement]);
  });

  it("書き始めた next:implement が今の姿にまだ見えなくても、next:research より先に外す一覧に入れる", () => {
    const { implement, refine, research } = LABELS;
    const removing = (phase: "researching" | "refining") =>
      removingNow(phase, [implement, LABELS.human], [research, refine]);
    assert.deepEqual(removing("researching"), [refine, implement, research]);
    assert.deepEqual(removing("refining"), [refine, research]);
  });

  it("調査の始まりに next:implement を外し終えても、仕事のまとまりを閉じない", () => {
    const refine = run({ run: 1, job: "refine", end: "refined", endedAt: T0 });
    const research = run({ run: 2, job: "research", end: "researched", endedAt: T0 });
    const cleared = (l: ReturnType<typeof ledger>) =>
      readyCleared(l, [LABELS.implement], "human-driven", T0 + MIN).closedAt;
    assert.equal(cleared(ledger([refine, research])), null);
    assert.equal(cleared(ledger([research, { ...refine, run: 3 }])), T0 + MIN);
  });
});
