import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { labelFlags, LABELS } from "../../src/flow/core/labels.ts";
import {
  assessed,
  autoRefinable,
  excluded,
  handsOver,
  heavier,
  inAutoScope,
  needsReview,
  autoPickedRank,
  queueRank,
  refineLaneOf,
} from "../../src/flow/core/triage.ts";

describe("自動の範囲に入るか（inAutoScope）", () => {
  it("危険度が minor・moderate かつ手間が low・medium なら内", () => {
    for (const risk of ["risk:minor", "risk:moderate"]) {
      for (const effort of ["effort:low", "effort:medium"]) {
        assert.equal(inAutoScope([risk, effort]), true, `${risk} ${effort}`);
      }
    }
  });

  it("手間が high・huge、危険度が severe・critical なら外", () => {
    for (const names of [
      ["risk:minor", "effort:high"],
      ["risk:minor", "effort:huge"],
      ["risk:severe", "effort:low"],
      ["risk:critical", "effort:low"],
    ]) {
      assert.equal(inAutoScope(names), false, names.join(" "));
    }
  });

  it("危険度か手間の見立てが無ければ外", () => {
    assert.equal(inAutoScope([]), false);
    assert.equal(inAutoScope(["risk:minor"]), false);
    assert.equal(inAutoScope(["effort:low"]), false);
  });

  it("同じ種類が 2 つ付いたら重い側で数える", () => {
    assert.equal(inAutoScope(["risk:minor", "risk:severe", "effort:low"]), false);
    assert.equal(inAutoScope(["risk:minor", "risk:moderate", "effort:low", "effort:medium"]), true);
  });
});

describe("整えの回が実装に回しても人に渡すか（handsOver）", () => {
  it("範囲の外なら渡し、内なら渡さない", () => {
    assert.equal(handsOver(["risk:severe", "effort:low"], "auto"), true);
    assert.equal(handsOver(["risk:minor", "effort:high"], "auto"), true);
    assert.equal(handsOver(["risk:moderate", "effort:medium"], "auto"), false);
  });

  it("人だけが付ける priority:p0 は、範囲の外でも渡さない", () => {
    assert.equal(handsOver(["risk:severe", "effort:low", "priority:p0"], "auto"), false);
    assert.equal(handsOver(["risk:severe", "effort:low", "priority:p1"], "auto"), true);
  });
});

describe("広い段階の上限（handsOver の wide）", () => {
  it("危険度は risk:severe まで、手間は effort:high まで進め、その先と見立ての無いものは渡す", () => {
    const passes = (...names: string[]) => !handsOver(names, "wide");
    assert.equal(passes("risk:severe", "effort:high"), true);
    assert.equal(passes("risk:critical", "effort:low"), false);
    assert.equal(passes("risk:minor", "effort:huge"), false);
    assert.equal(passes("risk:severe"), false);
  });

  it("リファインメントの枠は、上限を広げても標準の線で分ける", () => {
    assert.equal(refineLaneOf(["risk:severe", "effort:high"]), "priority");
  });
});

describe("自動のリファインメントで拾うか（autoRefinable）", () => {
  it("見立てによらず拾う（無くても、自動の範囲の外でも）", () => {
    for (const names of [[], ["priority:p3"], ["risk:critical"], ["priority:p1", "effort:huge"]]) {
      assert.equal(autoRefinable(names), true, names.join(","));
    }
  });

  it("実装しない種類（type:epic・spike・kaizen）・人待ち・人が進める・もう流れに乗ったものは拾わない", () => {
    for (const label of [
      "type:epic",
      "type:spike",
      "type:kaizen",
      LABELS.answer,
      LABELS.help,
      LABELS.human,
      LABELS.refine,
      LABELS.research,
      LABELS.implement,
      LABELS.working,
    ]) {
      assert.equal(autoRefinable(["priority:p1", label]), false, label);
    }
  });
});

describe("リファインメントの枠の列（refineLaneOf）", () => {
  it("自動の範囲に入れば scope。範囲の外と、見立ての無いものは priority", () => {
    assert.equal(refineLaneOf(["risk:moderate", "effort:medium"]), "scope");
    for (const names of [[], ["priority:p0"], ["risk:minor"], ["risk:severe", "effort:low"]]) {
      assert.equal(refineLaneOf(names), "priority", names.join(","));
    }
  });
});

describe("待ちの並びの順（queueRank）", () => {
  const order = (items: [string, readonly string[], boolean][]) =>
    items.toSorted((a, b) => queueRank(a[1], a[2]) - queueRank(b[1], b[2])).map(([n]) => n);

  it("人が頼んだもの・合図のそろったものは、自動で拾ったものより先。人だけが付ける priority:p0 は、自動で拾っても先頭", () => {
    assert.deepEqual(
      order([
        ["auto-first", ["priority:p1", "risk:minor", "effort:low"], true],
        ["auto-urgent", ["priority:p0", "risk:critical", "effort:high"], true],
        ["asked-none", [LABELS.refine, "risk:critical", "effort:high"], false],
      ]),
      ["auto-urgent", "asked-none", "auto-first"],
    );
  });

  it("優先度の高い順。同じ優先度なら、自動の実装に回りそうな順（危険度と難しさが低い順）", () => {
    assert.deepEqual(
      order([
        ["low", ["priority:p3", "risk:minor", "effort:low"], true],
        ["high-hard", ["priority:p1", "risk:moderate", "effort:high"], true],
        ["high-plain", ["priority:p1"], true],
        ["high-easy", ["priority:p1", "risk:minor", "effort:low"], true],
        ["urgent", ["priority:p0", "effort:high"], true],
      ]),
      ["urgent", "high-easy", "high-plain", "high-hard", "low"],
    );
  });

  it("同じ種類が 2 つ付いたら、優先度は急ぐ側、危険度と手間は重い側で数える", () => {
    assert.equal(
      queueRank(["priority:p1", "priority:p3", "risk:minor", "risk:moderate"], false),
      queueRank(["priority:p1", "risk:moderate"], false),
    );
    assert.equal(
      queueRank(["priority:p1", "effort:low", "effort:high"], false),
      queueRank(["priority:p1", "effort:high"], false),
    );
  });

  it("上限より重い危険度・手間は、その種類で最も重い値より後に並ぶ", () => {
    const asked = (...names: string[]) =>
      queueRank([LABELS.refine, "priority:p1", ...names], false);
    assert.ok(asked("effort:huge") > asked("effort:high"));
    assert.ok(asked("risk:severe") > asked("risk:moderate"));
    assert.ok(asked("risk:critical", "effort:huge") > asked("risk:moderate", "effort:high"));
  });

  it("上限より重い危険度は、severe と critical で並びを分けない", () => {
    assert.equal(
      queueRank(["priority:p1", "risk:severe", "effort:low"], true),
      queueRank(["priority:p1", "risk:critical", "effort:low"], true),
    );
  });

  it("優先度の無いものは、優先度のあるものの後", () => {
    assert.ok(queueRank([LABELS.refine], false) > queueRank([LABELS.refine, "priority:p3"], false));
  });

  it("自動で拾ったものは、並びの順だけから分かる（急がせたものは、人が頼んだものと同じ扱い）", () => {
    const heaviest = ["risk:severe", "effort:high"];
    for (const labels of [[], heaviest, ["priority:p1"], ["priority:p3", ...heaviest]]) {
      assert.equal(autoPickedRank(queueRank(labels, true)), true, labels.join(" "));
      assert.equal(autoPickedRank(queueRank(labels, false)), false, labels.join(" "));
    }
    assert.equal(autoPickedRank(queueRank(["priority:p0"], true)), false);
  });
});

describe("AI が作った PR に人のレビューを頼むか（needsReview）", () => {
  it("危険度が flow.json の review の線（risk:severe）以上なら頼む", () => {
    assert.equal(needsReview(["risk:severe"]), true);
    assert.equal(needsReview(["risk:critical", "priority:p2"]), true);
    assert.equal(needsReview(["risk:moderate"]), false);
    assert.equal(needsReview(["risk:minor", "effort:huge"]), false);
  });

  it("危険度の見立てが無ければ頼まない。2 つ付いたら重い側で数える", () => {
    assert.equal(needsReview([]), false);
    assert.equal(needsReview(["priority:p0"]), false);
    assert.equal(needsReview(["risk:minor", "risk:severe"]), true);
  });
});

describe("2 体で実装するかのラベル（pair:use・pair:skip）", () => {
  const judge = (names: readonly string[]) => ({
    flags: labelFlags(names),
    excluded: excluded(names),
    assessed: assessed(names),
    autoRefinable: autoRefinable(names),
    handsOver: [handsOver(names, "auto"), handsOver(names, "wide")],
    heavier: heavier(names, ["risk:minor", "effort:low"]),
    lane: refineLaneOf(names),
    ranks: [queueRank(names, true), queueRank(names, false)],
    review: needsReview(names),
  });

  it("付けても外しても、ラベルから決まる判定は変わらない", () => {
    for (const names of [
      [],
      [LABELS.implement, "priority:p1", "risk:moderate", "effort:medium"],
      [LABELS.refine, "priority:p3"],
      [LABELS.human, "risk:critical", "effort:high"],
      [LABELS.answer, LABELS.implement],
      ["type:epic"],
    ]) {
      for (const pair of [["pair:use"], ["pair:skip"], ["pair:use", "pair:skip"]]) {
        assert.deepEqual(judge([...names, ...pair]), judge(names), [...names, ...pair].join(" "));
      }
    }
  });
});
