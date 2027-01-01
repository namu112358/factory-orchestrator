/**
 * 「レビューする対象」の読み方と、支払い先の確かめの要り方（src/console/core/merge-mode.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  missingCheck,
  needsLimitsCheck,
  parseTargetChange,
  savedTarget,
  startsMore,
} from "../../src/console/core/merge-mode.ts";

const TARGETS = ["all", "behavior", "high-risk", "irreversible"] as const;
const read = (settings: unknown) => savedTarget(JSON.stringify(settings));

describe("台帳の値から、当たる段を読む", () => {
  it("4 つの値は、そのままの段にする。残った支払い先の印は数えない", () => {
    for (const target of TARGETS) {
      const plain = {
        value: target,
        target,
        costs_wait: false,
        per_day: null,
        auto_start: "standard",
        unread: false,
        malformed: false,
      };
      assert.deepEqual(read({ MERGE_MODE: target }), plain);
      assert.deepEqual(read({ MERGE_MODE: target, COSTS_CAPPED: "false" }), plain);
    }
  });

  it("前の値は当たる段にし、上限を確かめていない自律型だけ、費用が増える PR が待つとする", () => {
    const seen = (settings: unknown) => {
      const { target, costs_wait: waits, unread } = read(settings);
      return [target, waits, unread];
    };
    assert.deepEqual(seen({ MERGE_MODE: "hitl" }), ["behavior", false, false]);
    assert.deepEqual(seen({ MERGE_MODE: "hotl" }), ["high-risk", true, false]);
    assert.deepEqual(seen({ MERGE_MODE: "hotl", COSTS_CAPPED: "True" }), [
      "high-risk",
      true,
      false,
    ]);
    assert.deepEqual(seen({ MERGE_MODE: "hotl", COSTS_CAPPED: "true" }), [
      "high-risk",
      false,
      false,
    ]);
  });

  it("選んでいないのと、読めないのを取り違えない", () => {
    assert.deepEqual([read({}).target, read({}).unread], [null, false]);
    for (const settings of [{ MERGE_MODE: "hootl" }, { MERGE_MODE: 1 }, []]) {
      const { target, unread } = read(settings);
      assert.deepEqual([target, unread], [null, true], JSON.stringify(settings));
    }
    assert.equal(read([]).malformed, true);
  });
});

const ASKED = {
  repository: "acme/app",
  target: "high-risk",
  shown: null,
  limits_checked: true,
  per_day: 20,
  shown_per_day: null,
} as const;

describe("1 日に自動で始める数の上限", () => {
  it("段と上限がそろったときだけ「広い」と読む。確かめていない前の自律型では広げない", () => {
    const seen = (settings: unknown) => [read(settings).per_day, read(settings).auto_start];
    for (const target of TARGETS) {
      const stage = target === "high-risk" || target === "irreversible" ? "wide" : "standard";
      assert.deepEqual(seen({ MERGE_MODE: target, AUTO_START_PER_DAY: "5" }), [5, stage]);
    }
    const capped = { MERGE_MODE: "hotl", AUTO_START_PER_DAY: "5" };
    assert.deepEqual(seen(capped), [5, "standard"]);
    assert.deepEqual(seen({ ...capped, COSTS_CAPPED: "true" }), [5, "wide"]);
    for (const value of ["", "0", "1.5", "-1", 5]) {
      assert.deepEqual(seen({ MERGE_MODE: "high-risk", AUTO_START_PER_DAY: value }), [
        null,
        "standard",
      ]);
    }
    assert.deepEqual(seen({ AUTO_START_PER_DAY: "5" }), [5, "standard"]);
  });

  it("1 以上の整数だけを、上限の効く段でだけ受ける", () => {
    assert.deepEqual(parseTargetChange(ASKED), ASKED);
    assert.equal(parseTargetChange({ ...ASKED, per_day: 1 })?.per_day, 1);
    for (const bad of ["", "20", 0, -1, 1.5, 2 ** 53, undefined]) {
      assert.equal(parseTargetChange({ ...ASKED, per_day: bad }), null, String(bad));
    }
    assert.equal(parseTargetChange({ ...ASKED, shown_per_day: undefined }), null);
    for (const target of ["all", "behavior"]) {
      assert.equal(parseTargetChange({ ...ASKED, target }), null, target);
    }
  });

  it("段を替えるときは上限が要る。支払い先の確かめは、増やすときに要り、減らすときは要らない", () => {
    const check = (value: string | null, now: number | null, asked: object) =>
      missingCheck({ value, per_day: now }, { ...ASKED, ...asked });
    assert.match(check("behavior", 20, { per_day: null }) ?? "", /1 以上の整数/u);
    assert.match(check("hotl", null, { per_day: null }) ?? "", /1 以上の整数/u);
    assert.equal(check("behavior", null, {}), null);

    const unchecked = { limits_checked: false };
    for (const [value, now] of [
      ["behavior", 20],
      ["high-risk", null],
      ["high-risk", 19],
      ["irreversible", 19],
    ] as const) {
      assert.match(check(value, now, unchecked) ?? "", /支払い先/u, `${value} ${now}`);
    }
    assert.equal(check("high-risk", 21, unchecked), null, "減らす");
    assert.equal(check("irreversible", 20, unchecked), null, "同じ数");
    assert.equal(
      check("irreversible", 20, { ...unchecked, per_day: null }),
      null,
      "確認が増える段",
    );
  });
});

describe("たまっている Issue を、すぐに見直させるか", () => {
  const more = (now: number | null, stage: "standard" | "wide", asked: object) =>
    startsMore({ per_day: now, auto_start: stage }, { ...ASKED, ...asked });

  it("「広い」になったときと、上限を増やしたときだけ", () => {
    assert.equal(more(null, "standard", {}), true);
    assert.equal(more(20, "standard", {}), true, "前の上限のまま、段を選んだ");
    assert.equal(more(19, "wide", {}), true);
    assert.equal(more(20, "wide", {}), false);
    assert.equal(more(21, "wide", {}), false);
    assert.equal(more(20, "wide", { per_day: null }), false);
    assert.equal(more(null, "standard", { per_day: null }), false, "上限が無い");
    assert.equal(more(20, "standard", { target: "behavior", per_day: null }), false);
  });
});

describe("支払い先の確かめ", () => {
  it("確認が少ない 2 つの段には要り、新しい値から確認が増えるときだけ要らない", () => {
    const froms = [null, "hitl", "hotl", "hootl", ...TARGETS];
    for (const from of froms) {
      assert.equal(needsLimitsCheck(from, "all"), false);
      assert.equal(needsLimitsCheck(from, "behavior"), false);
      assert.equal(needsLimitsCheck(from, "high-risk"), from !== "irreversible", String(from));
      assert.equal(needsLimitsCheck(from, "irreversible"), true, String(from));
    }
  });

  it("確かめたかを書かない要求と、前の値を選ぶ要求は読まない", () => {
    const asked = { ...ASKED, target: "all", per_day: null, limits_checked: false };
    assert.deepEqual(parseTargetChange(asked), asked);
    assert.equal(parseTargetChange({ ...asked, limits_checked: undefined }), null);
    assert.equal(parseTargetChange({ ...asked, target: "hotl" }), null);
  });
});
