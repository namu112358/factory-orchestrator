/**
 * AFK かどうかと、Issue に効くか（src/flow/core/afk.ts）。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type Afk, afkAmong, afkApplies, afkByLogin, isAfk } from "../../src/flow/core/afk.ts";

const T = Date.UTC(2027, 0, 1);
const HOUR = 60 * 60_000;

const row = (login: string, more: Partial<Afk> = {}): Afk => ({
  login,
  since: T,
  until: null,
  endedAt: null,
  ...more,
});

describe("今 AFK か", () => {
  it("終わりの予定の時刻になると、行を書き換えなくても AFK でない", () => {
    const planned = row("dev-a", { until: T + HOUR });
    assert.equal(isAfk(planned, T), true);
    assert.equal(isAfk(planned, T + HOUR - 1), true);
    assert.equal(isAfk(planned, T + HOUR), false, "ちょうど");
  });

  it("終わりの予定が無ければ続き、終わったと伝えた行は、予定の前でも AFK でない", () => {
    assert.equal(isAfk(row("dev-a"), T + 365 * 24 * HOUR), true);
    assert.equal(isAfk(row("dev-a", { endedAt: T + 1 }), T + 2), false);
    assert.equal(isAfk(row("dev-a", { until: T + HOUR, endedAt: T + 1 }), T + 2), false);
    assert.equal(isAfk(undefined, T), false, "行の無い人");
  });
});

describe("Issue に AFK が効くか", () => {
  const known = afkByLogin([row("dev-a"), row("dev-b"), row("dev-c", { until: T + HOUR })]);

  it("人の担当者の全員が AFK のときだけ効く", () => {
    assert.equal(afkApplies(["dev-a"], known, T), true);
    assert.equal(afkApplies(["dev-a", "dev-b"], known, T), true);
    assert.equal(afkApplies(["dev-a", "dev-z"], known, T), false, "1 人だけが AFK");
    assert.equal(afkApplies(["dev-a", "dev-c"], known, T + HOUR), false, "1 人の予定が過ぎた");
  });

  it("人の担当者がいない・分からない Issue には効かない。bot は数えない", () => {
    assert.equal(afkApplies([], known, T), false);
    assert.equal(afkApplies(["helper[bot]"], known, T), false);
    assert.equal(afkApplies(null, known, T), false);
    assert.equal(afkApplies(["helper[bot]", "dev-a"], known, T), true);
  });

  it("大文字と小文字を区別しない", () => {
    assert.equal(afkApplies(["Dev-A"], known, T), true);
    assert.equal(afkApplies(["dev-a"], afkByLogin([row("Dev-A")]), T), true);
  });

  it("表が空なら、だれにも効かない", () => {
    assert.equal(afkApplies(["dev-a"], afkByLogin([]), T), false);
  });
});

describe("今 AFK の人", () => {
  it("担当者のうち AFK の人だけを、重ねずに名前の順で出す", () => {
    const known = afkByLogin([
      row("dev-b", { until: T + HOUR }),
      row("dev-a"),
      row("dev-c", { endedAt: T }),
      row("dev-x"),
    ]);
    assert.deepEqual(afkAmong(["Dev-B", "dev-c", "dev-a", "dev-b", "helper[bot]"], known, T + 1), [
      { login: "dev-a", since: T, until: null },
      { login: "dev-b", since: T, until: T + HOUR },
    ]);
  });
});
