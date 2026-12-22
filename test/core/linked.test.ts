/**
 * 枝の形に合わない人の PR が、本文の閉じる言葉で Issue を指すときは、その Issue の実装の回を起動しない（Issue #868）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { linkedHoldOf, linkedStart } from "../../src/director/core/next-work.ts";
import { planOne } from "../../src/director/core/plan-ledger.ts";
import { gateState } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { closingIssues, needsLinkedRead, pickLinkedPull } from "../../src/github/core/linked.ts";
import { observe } from "../../src/github/core/observe.ts";
import {
  GO,
  HOUR,
  ISSUE,
  T0,
  fires,
  implemented,
  ledger,
  observed,
  pull,
} from "./support/plan-fixtures.ts";

const REPO = "acme/app";
const NOW = T0 + HOUR;

const openPull = (
  o: { number?: number; body?: string | null; head?: string; ref?: string; state?: string } = {},
) => ({
  number: o.number ?? 50,
  state: o.state ?? "open",
  body: o.body === undefined ? `Closes #${ISSUE}` : o.body,
  head: { ref: o.ref ?? "someone/work", sha: "h1", repo: { full_name: o.head ?? REPO, id: 1 } },
  base: { ref: "main", sha: "b1", repo: { full_name: REPO, id: 1 } },
});

describe("閉じる言葉（closingIssues）", () => {
  it("GitHub の 9 つの言葉を、大文字と小文字を問わず読む", () => {
    for (const word of [
      "close",
      "closes",
      "closed",
      "fix",
      "fixes",
      "fixed",
      "resolve",
      "resolves",
      "resolved",
    ]) {
      assert.deepEqual(closingIssues(`${word} #12`, REPO), [12], word);
      assert.deepEqual(closingIssues(`${word.toUpperCase()} #12`, REPO), [12], word);
    }
  });

  it("`:` を挟んだ形・複数の Issue・同じリポジトリの owner/name#N を読む", () => {
    assert.deepEqual(closingIssues("Closes: #3", REPO), [3]);
    assert.deepEqual(closingIssues("Fixes #3, fixes #4\nresolves Acme/App#5", REPO), [3, 4, 5]);
  });

  it("閉じる言葉の無い参照・ほかのリポジトリの Issue・語の途中は読まない", () => {
    assert.deepEqual(closingIssues("Refs #3", REPO), []);
    assert.deepEqual(closingIssues("See #3", REPO), []);
    assert.deepEqual(closingIssues("Closes other/repo#3", REPO), []);
    assert.deepEqual(closingIssues("prefixes #3", REPO), []);
    assert.deepEqual(closingIssues("Closes #3abc", REPO), []);
    assert.deepEqual(closingIssues(null, REPO), []);
  });
});

describe("閉じる言葉で Issue を指す PR（pickLinkedPull）", () => {
  it("同じリポジトリの枝の開いた PR のうち、いちばん新しいもの", () => {
    const json = [openPull({ number: 50 }), openPull({ number: 61 }), openPull({ number: 55 })];
    assert.equal(pickLinkedPull(json, ISSUE), 61);
  });

  it("fork から出た PR は数えない", () => {
    assert.equal(pickLinkedPull([openPull({ head: "outsider/app" })], ISSUE), null);
    const gone = { ...openPull(), head: { ref: "x", sha: "h", repo: null } };
    assert.equal(pickLinkedPull([gone], ISSUE), null);
  });

  it("ほかの Issue を指す・本文が無い・閉じた PR は数えない", () => {
    assert.equal(pickLinkedPull([openPull({ body: "Closes #999" })], ISSUE), null);
    assert.equal(pickLinkedPull([openPull({ body: null })], ISSUE), null);
    assert.equal(pickLinkedPull([openPull({ state: "closed" })], ISSUE), null);
  });

  it("形の合わない行は飛ばし、並びをずらさない", () => {
    assert.equal(pickLinkedPull(["x", openPull({ number: 70 })], ISSUE), 70);
    assert.equal(pickLinkedPull([openPull({ body: "no" }), "x", openPull({ number: 71 })], 7), 71);
    assert.equal(pickLinkedPull({ not: "rows" }, ISSUE), null);
  });
});

describe("開いた PR の一覧を読むか（needsLinkedRead）", () => {
  const issue = (labels: string[], open = true) => ({ open, labels });

  it("着手の合図か next:refine があり、枝の形の開いた PR が無いときだけ読む", () => {
    assert.equal(needsLinkedRead(issue(GO), null, false), true);
    assert.equal(needsLinkedRead(issue([LABELS.refine]), null, false), true);
    assert.equal(needsLinkedRead(issue(GO), { state: "closed" }, false), true);
    assert.equal(needsLinkedRead(issue(GO), { state: "open" }, false), false);
    assert.equal(needsLinkedRead(issue(GO, false), null, false), false);
    assert.equal(needsLinkedRead(null, null, false), false);
  });

  it("人が進める・止めた合図だけでは読まない", () => {
    assert.equal(needsLinkedRead(issue([LABELS.human]), null, false), false);
    assert.equal(needsLinkedRead(issue([...GO, LABELS.human]), null, false), false);
    assert.equal(needsLinkedRead(issue([]), null, false), false);
  });

  it("自動で拾いうる Issue は、自動で拾うときだけ読む", () => {
    assert.equal(needsLinkedRead(issue(["priority:p1"]), null, true), true);
    assert.equal(needsLinkedRead(issue(["priority:p1"]), null, false), false);
  });
});

describe("observe が linkedPull を入れる", () => {
  const issueJson = { number: ISSUE, state: "open", labels: GO.map((name) => ({ name })) };

  it("読んだときだけ入れる", () => {
    assert.equal(observe({ issue: issueJson, pulls: [] })?.linkedPull, null);
    assert.equal(observe({ issue: issueJson, pulls: [], linked: [openPull()] })?.linkedPull, 50);
  });
});

describe("人の PR が閉じる言葉で指す Issue は起動しない", () => {
  const plan1 = (l = ledger(), o = observed({ labels: GO, linkedPull: 50 })) =>
    planOne(l, o, NOW, [], NOW, undefined, undefined, {});

  it("next:implement があっても起動せず、人の番にいて、止めた PR が linkedHold に出る", () => {
    const p = plan1();
    assert.equal(p.phase, "human-driven");
    assert.equal(p.job, null);
    assert.equal(fires(p).length, 0);
    assert.equal(p.linkedHold, 50);
    assert.equal(gateState(p, ledger()).turn, "human", "関門の待ちに入れない");
    assert.ok(!p.actions.some((a) => a.type === "ready"), "人の PR を Ready にしない");
  });

  it("next:refine も起動しない", () => {
    const p = plan1(ledger(), observed({ labels: [LABELS.refine], linkedPull: 50 }));
    assert.equal(p.job, null);
    assert.equal(p.linkedHold, 50);
  });

  it("自動で拾いうる Issue も拾わない", () => {
    const o = observed({ labels: ["priority:p1"], linkedPull: 50, authorTrust: "trusted" });
    const p = planOne(ledger(), o, NOW, [], NOW, undefined, undefined, { autoRefine: true });
    assert.equal(p.job, null);
    assert.equal(p.linkedHold, 50);
  });

  it("人の PR が無ければ今までどおり起動する", () => {
    const p = plan1(ledger(), observed({ labels: GO, linkedPull: null }));
    assert.equal(p.job, "implement");
    assert.equal(p.linkedHold, null);
  });

  it("係の実装の回があれば、人の PR が指していても今までどおり係の PR を進める", () => {
    const o = observed({ labels: GO, pull: pull(), linkedPull: 50 });
    const p = plan1(ledger([implemented()]), o);
    assert.notEqual(p.phase, "human-driven");
    assert.equal(p.linkedHold, null);
  });
});

describe("止めた理由（linkedHoldOf）", () => {
  const idle = { phase: "human-driven" as const, job: null, wait: null };

  it("人の PR があり、何もせず人の番にいて、係の実装の回が無いときだけ答える", () => {
    assert.equal(linkedHoldOf(idle, { pull: null, linkedPull: 50 }, ledger()), 50);
    assert.equal(linkedHoldOf(idle, { pull: null, linkedPull: null }, ledger()), null);
    assert.equal(linkedHoldOf(idle, { pull: null }, ledger()), null);
    assert.equal(linkedHoldOf(idle, { pull: { state: "open" }, linkedPull: 50 }, ledger()), null);
    assert.equal(linkedHoldOf(idle, { pull: null, linkedPull: 50 }, ledger([implemented()])), null);
    const busy = { ...idle, job: "implement" as const };
    assert.equal(linkedHoldOf(busy, { pull: null, linkedPull: 50 }, ledger()), null);
  });

  it("閉じた後の係の回は数えない（開き直した Issue は、新しいまとまり）", () => {
    const l = ledger([implemented(T0 - 2 * HOUR)], [], { closedAt: T0 - HOUR });
    assert.equal(linkedHoldOf(idle, { pull: null, linkedPull: 50 }, l), 50);
  });
});

describe("新しい着手だけを止める（linkedStart）", () => {
  const d = (
    o: { job?: "refine" | "implement" | "fix" | null; reissue?: "refine" | null } = {},
  ) => ({
    phase: "implement-wait" as const,
    job: o.job === undefined ? ("implement" as const) : o.job,
    reissue: o.reissue ?? null,
    nextAt: null,
  });
  const linked = { pull: null, linkedPull: 50 };

  it("整え・実装の着手は人が進めているにする", () => {
    assert.deepEqual(linkedStart(d(), linked, ledger()), {
      ...d(),
      phase: "human-driven",
      job: null,
    });
    assert.equal(linkedStart(d({ job: "refine" }), linked, ledger()).job, null);
  });

  it("出し直し・直し・人の PR が無いとき・枝の形の開いた PR があるとき・係の実装の回があるときは変えない", () => {
    const again = d({ job: null, reissue: "refine" });
    assert.equal(linkedStart(again, linked, ledger()), again);
    const fix = d({ job: "fix" });
    assert.equal(linkedStart(fix, linked, ledger()), fix);
    const start = d();
    assert.equal(linkedStart(start, { pull: null, linkedPull: null }, ledger()), start);
    assert.equal(linkedStart(start, { pull: { state: "open" }, linkedPull: 50 }, ledger()), start);
    assert.equal(linkedStart(start, linked, ledger([implemented()])), start);
  });
});
