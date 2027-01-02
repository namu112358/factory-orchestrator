/**
 * 枝の形に合わない人の PR が、本文の閉じる言葉で Issue を指すときは、その Issue の実装の回を起動しない（Issue #868）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { linkedHoldOf, linkedStart, linkedWant } from "../../src/director/core/next-work.ts";
import { planOne } from "../../src/director/core/plan-ledger.ts";
import { gateState } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { needsLinkedRead } from "../../src/github/core/linked-read.ts";
import { bodyIssues, closingIssues, pickLinkedPull } from "../../src/github/core/linked.ts";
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
  run,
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

describe("本文が結んでいる Issue（bodyIssues）", () => {
  it("閉じる Issue があればそれだけ、無ければ行の頭の Refs", () => {
    assert.deepEqual(bodyIssues("Refs #2\n\nCloses #1", REPO), [1]);
    assert.deepEqual(bodyIssues("Closes #1, #2\nRefs #3", REPO), [1, 2]);
    assert.deepEqual(bodyIssues("Refs:#2", REPO), [2]);
    assert.deepEqual(bodyIssues("Closes other/repo#5 の続き #6", REPO), []);
    assert.deepEqual(bodyIssues(`Refs #2\nCloses ${REPO}#5`, REPO), [5]);
    assert.deepEqual(bodyIssues("本文\n\nRefs #2、#3\n- refs: #3", REPO), [2, 3]);
    assert.deepEqual(bodyIssues(null, REPO), []);
  });

  it("行の頭の結びの行を、文の途中の閉じる言葉より優先する", () => {
    assert.deepEqual(bodyIssues("前の PR が fixes #3 と書いていた\n\nRefs #2", REPO), [2]);
    assert.deepEqual(bodyIssues("この PR が fixes #3 する", REPO), [3]);
    assert.deepEqual(bodyIssues("Fix the bug\n\nThis fixes #3", REPO), [3]);
  });

  it("触れただけの番号・例・別のリポジトリは結ばない", () => {
    const body =
      "前は Refs #1\n原因: #2\n```\nRefs #3\n```\n<!-- Refs #4 -->\nRefs other/repo#5\nRefs #0";
    assert.deepEqual(bodyIssues(body, REPO), []);
  });

  it("箇条書きの結びの行と、並べた番号を読む", () => {
    assert.deepEqual(bodyIssues("- Closes #1\n* Fixes #2\n  - resolved: #3", REPO), [1, 2, 3]);
    assert.deepEqual(bodyIssues("Closes #1,#2 、 #3・#4", REPO), [1, 2, 3, 4]);
    assert.deepEqual(bodyIssues("* Ref : #5・#6", REPO), [5, 6]);
    assert.deepEqual(bodyIssues("Refs #1 と #2", REPO), [1], "並びが切れた後の番号");
  });

  it("行の頭が結びの形でない行は、結びの行にしない", () => {
    for (const line of ["-Refs #1", "+ Refs #1", "1. Refs #1", "> Refs #1", "Refs#1", "Refs #a"]) {
      assert.deepEqual(bodyIssues(line, REPO), [], line);
    }
  });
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

  it("例として書いたもの（文中のコード・隠しコメント・コードの囲み）は数えない", () => {
    for (const body of [
      "`Closes #12` と書く",
      "<!-- Closes #12 -->",
      "<!--\nCloses #12\n-->",
      "```\nCloses #12\n```",
      "~~~text\r\nCloses #12\r\n~~~",
    ]) {
      assert.deepEqual(closingIssues(body, REPO), [], body);
    }
  });

  it("例の外に書いたものは、同じ本文に例があっても数える", () => {
    const body = [
      "`Closes #12` と書く",
      "<!-- Closes #13 -->",
      "```",
      "Closes #14",
      "```",
      "Closes #15",
    ].join("\n");
    assert.deepEqual(closingIssues(body, REPO), [15]);
    assert.deepEqual(closingIssues("> Closes #15", REPO), [15], "引用");
  });

  it("囲みの中の閉じていない <!-- と、隠しコメントの中の囲みの印は、後ろの本文を消さない", () => {
    for (const body of [
      "```html\n<!-- 例\nCloses #12\n```\nCloses #15",
      "``` <!--\nCloses #12\n```\nCloses #15",
      "<!--\n```\nCloses #12\n-->\nCloses #15",
      "<!-- ``` -->\nCloses #15",
      "```\n<!--\n```\n<!-- Closes #12 -->\nCloses #15",
    ]) {
      assert.deepEqual(closingIssues(body, REPO), [15], body);
    }
  });

  it("閉じる言葉と番号が改行で分かれていても数える", () => {
    assert.deepEqual(closingIssues("Closes\n#12", REPO), [12]);
    assert.deepEqual(closingIssues("Closes\r\n#12", REPO), [12]);
  });

  it("`:` の前後の空白と改行を読む", () => {
    for (const body of ["Closes:#12", "Closes :#12", "Closes \t: \t#12", "Closes\n:\n\n#12"]) {
      assert.deepEqual(closingIssues(body, REPO), [12], body);
    }
  });

  it("大文字と `_`・`.`・`-` の入ったリポジトリの名前を読む", () => {
    const repository = "My-Org_1/App.web_v2-X";
    assert.deepEqual(closingIssues(`Closes ${repository}#12`, repository), [12]);
    assert.deepEqual(closingIssues("fixes: MY-ORG_1/app.WEB_v2-x#12", repository), [12]);
    assert.deepEqual(closingIssues("Closes My-Org_1/App.web_v2#12", repository), []);
  });

  it("形の近い、当たらない文は読まない", () => {
    for (const body of [
      "closing #1",
      "fixs #1",
      "resolver #1",
      "Closes#1",
      "Closes #1a",
      "Closes #1_",
      "Closes # 1",
      "Closes :: #1",
      "Closes the #1",
      "Closes app#1",
      "Closes acme/app/x#1",
      "Closes acme/app #1",
    ]) {
      assert.deepEqual(closingIssues(body, REPO), [], body);
    }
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
    assert.equal(needsLinkedRead(issue(GO), null, "signal", false), true);
    assert.equal(needsLinkedRead(issue([LABELS.refine]), null, "signal", false), true);
    assert.equal(needsLinkedRead(issue([LABELS.research]), null, "signal", false), true);
    assert.equal(needsLinkedRead(issue(GO), { state: "closed" }, "signal", false), true);
    assert.equal(needsLinkedRead(issue(GO), { state: "open" }, "signal", false), false);
    assert.equal(needsLinkedRead(issue(GO, false), null, "signal", false), false);
    assert.equal(needsLinkedRead(null, null, "signal", false), false);
    assert.equal(needsLinkedRead(issue([]), null, "signal", false), false);
  });

  it("このまとまりに AI の回があれば、合図のラベルが無くても読む（整えの後の実装・答えの後の整えの出し直し）", () => {
    assert.equal(needsLinkedRead(issue([]), null, "any", false), true);
    assert.equal(needsLinkedRead(issue([LABELS.working]), null, "any", false), true);
    assert.equal(needsLinkedRead(issue([]), { state: "open" }, "any", false), false);
  });

  it("next:human があれば読まない", () => {
    for (const want of ["signal", "any"] as const) {
      assert.equal(needsLinkedRead(issue([LABELS.human]), null, want, false), false);
      assert.equal(needsLinkedRead(issue([...GO, LABELS.human]), null, want, false), false);
      assert.equal(needsLinkedRead(issue([LABELS.refine, LABELS.human]), null, want, false), false);
    }
  });

  it("人待ちのラベルは、AI の回が無いまとまりでだけ読まない（答えのコメントで解ける見直しは、ラベルが付いたまま起動する）", () => {
    assert.equal(needsLinkedRead(issue([...GO, LABELS.answer]), null, "signal", false), false);
    assert.equal(needsLinkedRead(issue([LABELS.answer]), null, "any", false), true);
  });

  it("自動で拾いうる Issue は、自動で拾うときだけ読む", () => {
    assert.equal(needsLinkedRead(issue(["priority:p1"]), null, "signal", true), true);
    assert.equal(needsLinkedRead(issue(["priority:p1"]), null, "signal", false), false);
  });
});

describe("読むかのオーケストレーターの側（linkedWant）", () => {
  it("AI の回が無ければ signal・整えの回だけなら any・実装の回があれば読まない", () => {
    assert.equal(linkedWant(ledger()), "signal");
    assert.equal(linkedWant(ledger([run({ run: 1, job: "refine", requestedAt: T0 })])), "any");
    assert.equal(linkedWant(ledger([implemented()])), null);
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
    planOne(l, o, NOW, { others: [], waitingSince: NOW });

  it("next:implement があっても起動せず、実装の待ちのまま job を持たず、止めた PR が linkedHold に出る", () => {
    const p = plan1();
    assert.equal(p.phase, "implement-wait");
    assert.equal(p.job, null);
    assert.equal(fires(p).length, 0);
    assert.equal(p.linkedHold, 50);
    assert.equal(gateState(p, ledger()).turn, "human", "関門の待ちに入れない");
    assert.ok(!p.actions.some((a) => a.type === "ready"), "人の PR を Ready にしない");
    assert.ok(!p.actions.some((a) => a.type === "wait"), "人待ちにしない");
  });

  it("next:refine も起動しない", () => {
    const p = plan1(ledger(), observed({ labels: [LABELS.refine], linkedPull: 50 }));
    assert.equal(p.phase, "refine-wait");
    assert.equal(p.job, null);
    assert.equal(p.linkedHold, 50);
  });

  it("next:research も起動しない", () => {
    const p = plan1(ledger(), observed({ labels: [LABELS.research], linkedPull: 50 }));
    assert.deepEqual([p.phase, p.job, p.linkedHold], ["research-wait", null, 50]);
  });

  it("自動で拾いうる Issue も拾わない", () => {
    const o = observed({ labels: ["priority:p1"], linkedPull: 50, authorTrust: "trusted" });
    const p = planOne(ledger(), o, NOW, {
      others: [],
      waitingSince: NOW,
      options: { autoRefine: true },
    });
    assert.equal(p.job, null);
    assert.equal(p.linkedHold, 50);
  });

  it("人の PR が無ければ今までどおり起動する", () => {
    const p = plan1(ledger(), observed({ labels: GO, linkedPull: null }));
    assert.equal(p.job, "implement");
    assert.equal(p.linkedHold, null);
  });

  it("前提の Issue で止めたときは、そちらを理由にする", () => {
    const p = plan1(ledger(), observed({ labels: GO, linkedPull: 50, blockedBy: 1 }));
    assert.equal(p.job, null);
    assert.equal(p.blockedBy, 1);
    assert.equal(p.linkedHold, null);
  });

  it("ラベルを書かない（人が付けた state:working を保つ）", () => {
    const labels = [...GO, LABELS.working];
    const p = plan1(ledger(), observed({ labels, linkedPull: 50 }));
    assert.equal(p.phase, "implement-wait", "再開のための待ちの状態は保つ");
    assert.deepEqual(
      p.actions.filter((a) => a.type === "labels"),
      [],
    );
    const free = plan1(ledger(), observed({ labels, linkedPull: null }));
    assert.ok(
      free.actions.some((a) => a.type === "labels"),
      "比べ: 人の PR が無ければ書く",
    );
  });

  it("整えの回の後でも止める", () => {
    const o = observed({ labels: GO, linkedPull: 50 });
    const p = plan1(ledger([run({ run: 1, job: "refine", end: "refined", endedAt: T0 })]), o);
    assert.equal(p.phase, "implement-wait");
    assert.equal(p.linkedHold, 50);
  });

  it("AI の実装の回があれば、人の PR が指していても今までどおり AI が作った PR を進める", () => {
    const o = observed({ labels: GO, pull: pull(), linkedPull: 50 });
    const p = plan1(ledger([implemented()]), o);
    assert.notEqual(p.phase, "human-driven");
    assert.equal(p.linkedHold, null);
  });
});

describe("止めた理由（linkedHoldOf）", () => {
  const held = {
    phase: "implement-wait" as const,
    job: null,
    wait: null,
    blockedBy: 0,
    excluded: false,
  };
  const linked = { pull: null, linkedPull: 50, labels: GO };

  it("待ちのまま job を持たず、人の PR があり、AI の実装の回が無いときだけ答える", () => {
    assert.equal(linkedHoldOf(held, linked, ledger()), 50);
    assert.equal(linkedHoldOf({ ...held, phase: "refine-wait" }, linked, ledger()), 50);
    assert.equal(linkedHoldOf(held, { ...linked, linkedPull: null }, ledger()), null);
    assert.equal(linkedHoldOf(held, { pull: null, labels: GO }, ledger()), null);
    assert.equal(linkedHoldOf(held, { ...linked, pull: { state: "open" } }, ledger()), null);
    assert.equal(linkedHoldOf(held, linked, ledger([implemented()])), null);
    assert.equal(linkedHoldOf({ ...held, job: "implement" }, linked, ledger()), null);
    assert.equal(linkedHoldOf({ ...held, phase: "human-driven" }, linked, ledger()), null);
    assert.equal(linkedHoldOf({ ...held, wait: "answer" }, linked, ledger()), null);
    assert.equal(linkedHoldOf({ ...held, blockedBy: 1 }, linked, ledger()), null);
    assert.equal(linkedHoldOf({ ...held, excluded: true }, linked, ledger()), null);
  });

  it("next:human で止まっている Issue には出さない", () => {
    const labels = [LABELS.refine, LABELS.human];
    assert.equal(linkedHoldOf(held, { ...linked, labels }, ledger()), null);
  });

  it("閉じた後の AI の回は数えない（開き直した Issue は、新しいまとまり）", () => {
    const l = ledger([implemented(T0 - 2 * HOUR)], [], { closedAt: T0 - HOUR });
    assert.equal(linkedHoldOf(held, linked, l), 50);
  });
});

describe("新しい着手だけを止める（linkedStart）", () => {
  const d = (
    o: { job?: "refine" | "implement" | "fix" | null; reissue?: "refine" | null } = {},
  ) => ({
    phase: "implement-wait" as const,
    job: o.job === undefined ? ("implement" as const) : o.job,
    reissue: o.reissue ?? null,
  });
  const linked = { pull: null, linkedPull: 50, labels: GO };

  it("整え・実装の着手は、状態を変えずに job を持たせない", () => {
    assert.deepEqual(linkedStart(d(), linked, ledger()), { ...d(), job: null });
    assert.equal(linkedStart(d({ job: "refine" }), linked, ledger()).job, null);
  });

  it("出し直し・直し・人の PR が無いとき・枝の形の開いた PR があるとき・next:human・AI の実装の回があるときは変えない", () => {
    const again = d({ job: null, reissue: "refine" });
    assert.equal(linkedStart(again, linked, ledger()), again);
    const fix = d({ job: "fix" });
    assert.equal(linkedStart(fix, linked, ledger()), fix);
    const start = d();
    assert.equal(linkedStart(start, { ...linked, linkedPull: null }, ledger()), start);
    assert.equal(linkedStart(start, { ...linked, pull: { state: "open" } }, ledger()), start);
    assert.equal(linkedStart(start, { ...linked, labels: [LABELS.human] }, ledger()), start);
    assert.equal(linkedStart(start, linked, ledger([implemented()])), start);
  });
});
