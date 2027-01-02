/**
 * 「レビューする対象」の読み方と、支払い先の確かめの要り方（src/console/core/merge-mode.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  needsLimitsCheck,
  parseTargetChange,
  savedTarget,
} from "../../src/console/core/merge-mode.ts";
import { chosenReviewScope } from "../../src/repository/repository.ts";

const TARGETS = ["all", "behavior", "high-risk", "irreversible"] as const;
const read = (settings: unknown) => savedTarget(JSON.stringify(settings));

describe("台帳の値から、当たる段を読む", () => {
  it("4 つの値は、そのままの段にする。残った支払い先の印は数えない", () => {
    for (const target of TARGETS) {
      const plain = { value: target, target, costs_wait: false, unread: false, malformed: false };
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

  it("選んでいなければ既定の段にし、読めないのと取り違えない", () => {
    const unset = { value: null, target: "behavior", costs_wait: false, unread: false };
    assert.deepEqual(read({}), { ...unset, malformed: false });
    assert.equal(chosenReviewScope({}), unset.target, "本体の Worker の既定と同じ");
    for (const settings of [{ MERGE_MODE: "hootl" }, { MERGE_MODE: 1 }, []]) {
      const { target, unread } = read(settings);
      assert.deepEqual([target, unread], [null, true], JSON.stringify(settings));
    }
    assert.equal(read([]).malformed, true);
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
    const asked = { repository: "acme/app", target: "all", shown: null, limits_checked: false };
    assert.deepEqual(parseTargetChange(asked), asked);
    assert.equal(parseTargetChange({ ...asked, limits_checked: undefined }), null);
    assert.equal(parseTargetChange({ ...asked, target: "hotl" }), null);
  });
});
