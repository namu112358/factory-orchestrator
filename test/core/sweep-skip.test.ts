import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  nextSeen,
  stampToKeep,
  type SweepRow,
  unchangedIssues,
} from "../../src/director/core/sweep-skip.ts";
import { issueStamp, openList, settledStamp } from "../../src/github/core/issue-stamp.ts";

const NOW = 1_000_000;
const json = (over: object = {}) => ({
  number: 7,
  updated_at: "2026-12-28T00:00:00Z",
  labels: [{ name: "next:implement" }, { name: "priority:p2" }],
  issue_dependencies_summary: { blocked_by: 2 },
  ...over,
});

describe("変わったかを比べる印（issueStamp）", () => {
  it("更新の時刻・ラベル・開いた前提の数のどれが替わっても、別の印になる", () => {
    const stamp = issueStamp(json());
    assert.notEqual(stamp, null);
    for (const over of [
      { updated_at: "2026-12-28T00:00:01Z" },
      { labels: [{ name: "next:implement" }] },
      { labels: [{ name: "next:implement" }, { name: "priority:p1" }] },
      { issue_dependencies_summary: { blocked_by: 1 } },
    ]) {
      assert.notEqual(issueStamp(json(over)), stamp, JSON.stringify(over));
    }
  });

  it("ラベルの並びと、比べない欄が違っても同じ印になる", () => {
    const other = { labels: json().labels.toReversed(), title: "題", body: "本文" };
    assert.equal(issueStamp(json(other)), issueStamp(json()));
  });

  it("更新の時刻か前提の数が無ければ、比べられない", () => {
    assert.equal(issueStamp(json({ updated_at: undefined })), null);
    assert.equal(issueStamp(json({ issue_dependencies_summary: undefined })), null);
    assert.equal(issueStamp(null), null);
  });

  it("替わった直後に読んだ答えは控えない（同じ秒のうちの次の変化が、同じ印に見える）", () => {
    const updated = Date.parse(json().updated_at);
    assert.equal(settledStamp(json(), updated), null);
    assert.equal(settledStamp(json(), updated + 1_999), null);
    for (const wait of [2_000, 2_001])
      assert.equal(settledStamp(json(), updated + wait), issueStamp(json()));
    assert.equal(settledStamp(null, updated), null);
  });

  it("一覧の行を、Issue の印と開いた PR に分ける。番号の無い行は捨てる", () => {
    const rows = [json(), json({ number: 8, updated_at: undefined }), {}, null];
    assert.deepEqual(openList([...rows, { number: 9, pull_request: {} }]), {
      stamps: [
        [7, issueStamp(json())],
        [8, null],
      ],
      pulls: [9],
    });
  });
});

describe("台帳に控える印（stampToKeep）", () => {
  const open = { open: true, pull: null };
  const pull = (state: "open" | "closed") => ({ state }) as never;

  it("開いていて、一覧に出ない続きが無ければ控える", () => {
    assert.equal(stampToKeep(open, "印", false), "印");
    assert.equal(stampToKeep({ ...open, authorTrust: "trusted" }, "印", true), "印");
    assert.equal(stampToKeep({ ...open, authorTrust: "outside" }, "印", false), "印");
    assert.equal(
      stampToKeep({ ...open, pull: pull("closed"), linkedPull: null }, "印", false),
      "印",
    );
  });

  it("読めない・閉じた・開いた PR がある・人の PR に止められている・書いた人の権限で拾わないなら控えない", () => {
    assert.equal(stampToKeep(null, "印", false), null);
    assert.equal(stampToKeep({ ...open, open: false }, "印", false), null);
    assert.equal(stampToKeep({ ...open, pull: pull("open") }, "印", false), null);
    assert.equal(stampToKeep({ ...open, linkedPull: 12 }, "印", false), null);
    assert.equal(stampToKeep({ ...open, authorTrust: "outside" }, "印", true), null);
    assert.equal(stampToKeep({ ...open, authorTrust: "unverified" }, "印", true), null);
    assert.equal(stampToKeep(open, null, false), null);
  });
});

describe("全部見直すか（nextSeen）", () => {
  const view = { basis: "版 1", pulls: [3] };
  const before = { ...view, fullAt: NOW };
  const later = NOW + 3_600_000;

  it("控えが無い・版か設定が替わった・知らない PR が新しく現れたら、全部見直し、その時刻を控える", () => {
    assert.deepEqual(nextSeen(null, view, later), { ...view, fullAt: later });
    for (const over of [{ basis: "版 2" }, { pulls: [3, 4] }]) {
      const changed = { ...view, ...over };
      assert.deepEqual(nextSeen(before, changed, later), { ...changed, fullAt: later });
    }
  });

  it("前からある知らない PR だけか、減っただけなら、比べる。全部見直した時刻は動かさない", () => {
    assert.deepEqual(nextSeen(before, view, later), before);
    assert.deepEqual(nextSeen(before, { ...view, pulls: [] }, later), { ...before, pulls: [] });
  });

  it("最後に全部見直してから 1 日たったら、全部見直す。毎時の起動が 30 分まで早まっても、次の毎時へずれない", () => {
    const early = NOW + 23.5 * 3_600_000;
    assert.equal(nextSeen(before, view, early - 1).fullAt, NOW);
    for (const at of [early, early + 1]) assert.equal(nextSeen(before, view, at).fullAt, at);
  });
});

describe("読み飛ばす Issue（unchangedIssues）", () => {
  const row: SweepRow = {
    issue: 7,
    stamp: "印",
    nextAt: null,
    running: false,
    unsettled: false,
    unasked: false,
    touchLive: false,
    pulled: false,
  };
  const skips = (over: Partial<SweepRow>, stamp: string | null = "印", net: number[] = []) =>
    unchangedIssues([{ ...row, ...over }], { stamps: [[7, stamp]], net }, NOW).has(7);

  it("印が一覧と同じで、台帳に続きが無ければ読み飛ばす", () => {
    assert.equal(skips({}), true);
    assert.equal(skips({ nextAt: NOW + 1 }), true);
  });

  it("印が違う・一覧で比べられない・一覧に無い・網の Issue は読み飛ばさない", () => {
    assert.equal(skips({}, "別の印"), false);
    assert.equal(skips({}, null), false);
    assert.equal(skips({}, "印", [7]), false);
    assert.equal(unchangedIssues([row], { stamps: [], net: [] }, NOW).size, 0);
  });

  it("期限を過ぎている・回が動いている・書き込みや問い合わせが残る・重なりで数えている・結ばれた PR が開いているものは読み飛ばさない", () => {
    for (const over of [
      { nextAt: NOW },
      { nextAt: NOW - 1 },
      { running: true },
      { unsettled: true },
      { unasked: true },
      { touchLive: true },
      { pulled: true },
    ]) {
      assert.equal(skips(over), false, JSON.stringify(over));
    }
  });
});
