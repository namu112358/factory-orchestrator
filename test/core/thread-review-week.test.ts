/** 第三者役の判定の見直しの、週ごとの知らせ（いつ送るか・数え方・文）。値はすべて作り物。 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { lastWeek } from "../../src/dispatch/core/thread-review.ts";
import { isSlackNotice } from "../../src/slack/core/slack.ts";
import { threadReviewText } from "../../src/slack/core/thread-review-notice.ts";
import { type ReviewedRow, weekNotices } from "../../src/slack/core/thread-review-week.ts";

const MIN = 60_000;
const WEEK = 7 * 24 * 60 * MIN;
/** 2031-01-06（月）の日本時間の 0 時 */
const FROM = Date.UTC(2031, 0, 5, 15);
/** 選ぶ週が終わった時刻 */
const PICKED = FROM + 2 * WEEK;

const row = (over: Partial<ReviewedRow> = {}): ReviewedRow => ({
  week: FROM,
  closed: true,
  outcome: "concluded",
  conclusion: "valid",
  judgingMs: 10 * MIN,
  pr: 7,
  url: "https://example.test/pull/7#r1",
  ...over,
});
const waiting = row({ outcome: "waiting", conclusion: null });

describe("見直しの結果を送る時期（weekNotices）", () => {
  it("週の始まりは、選ぶ側の週と同じ", () => {
    assert.equal(lastWeek(FROM + WEEK).from, FROM);
  });

  it("まだ選び足されうる週と、対象の無い週は送らない", () => {
    assert.deepEqual(weekNotices([row()], PICKED - 1), []);
    assert.equal(weekNotices([row()], PICKED).length, 1);
    assert.deepEqual(weekNotices([], PICKED), []);
  });

  it("出そろうまで送らず、期限を過ぎたら、残りを判定できなかったと数えて送る", () => {
    const rows = [row(), waiting, row({ outcome: "undecided", conclusion: null })];
    assert.deepEqual(weekNotices(rows, PICKED + WEEK - 1), []);
    const [late] = weekNotices(rows, PICKED + WEEK);
    assert.deepEqual([late?.undecided, late?.late, late?.closed.valid], [2, 1, 1]);
    assert.equal(weekNotices(rows, PICKED + 3 * WEEK).length, 1);
  });

  it("週ごとに 1 つで、新しい週が止まっていても、出そろった古い週は送る", () => {
    const next = row({ week: FROM + WEEK });
    const ids = weekNotices([next, waiting, row()], PICKED + WEEK - 1).map(({ id }) => id);
    assert.deepEqual(ids, []);
    const both = weekNotices([next, row()], PICKED + WEEK).map(({ id }) => id);
    assert.deepEqual(both, [`thread-review:${FROM}`, `thread-review:${FROM + WEEK}`]);
    const later = weekNotices([row(), { ...waiting, week: FROM + WEEK }], PICKED + WEEK);
    assert.deepEqual(
      later.map(({ id }) => id),
      [`thread-review:${FROM}`],
    );
  });
});

describe("見直しの結果の数え方と文", () => {
  const noticeOf = (rows: ReviewedRow[]) => {
    const [notice] = weekNotices(rows, PICKED);
    assert.ok(notice !== undefined && isSlackNotice(notice));
    return notice;
  };

  it("閉じた判定と閉じなかった判定を分け、判断できないものも割合の分母に入れる", () => {
    const url = "https://example.test/pull/8#r2";
    const notice = noticeOf([
      row(),
      row({ judgingMs: 20 * MIN }),
      row({ conclusion: "unknown", judgingMs: 40 * MIN }),
      row({ conclusion: "doubtful", pr: 8, url, judgingMs: 90 * MIN }),
      row({ closed: false, conclusion: "doubtful", judgingMs: null }),
      row({ outcome: "undecided", conclusion: null, judgingMs: null }),
    ]);
    assert.equal(
      threadReviewText(notice, "acme/app"),
      [
        "📋 acme/app のレビューのスレッドの判定を、別の AI が見直しました（2031-01-06〜2031-01-12 の判定）",
        "• 閉じた判定: 見直した 4 件・妥当 50%（2 件）・疑わしい 1 件・判断できない 1 件",
        "• 閉じなかった判定: 見直した 1 件・妥当 0%（0 件）・疑わしい 1 件・判断できない 0 件",
        "• 判定できなかった: 1 件",
        "• 第三者役の判定にかかった時間の中央値: 30 分",
        "疑わしい閉じた判定: <https://example.test/pull/8#r2|#8>",
        "疑わしい閉じなかった判定: <https://example.test/pull/7#r1|#7>",
      ].join("\n"),
    );
  });

  it("中央値は、件数が奇数なら真ん中。1 つも分からなければ出さない", () => {
    const of = (minutes: (number | null)[]) =>
      noticeOf(minutes.map((m) => row({ judgingMs: m === null ? null : m * MIN }))).medianMs;
    assert.equal(of([90, 5, 20]), 20 * MIN);
    assert.equal(of([null, 5]), 5 * MIN);
    assert.equal(of([null]), null);
    const text = threadReviewText(noticeOf([row({ judgingMs: null })]), "acme/app");
    assert.doesNotMatch(text, /中央値|疑わしい閉じ/u);
    assert.match(text, /閉じなかった判定: 見直した 0 件$/mu);
  });

  it("疑わしいものが続けば並べ、控えが消えていれば、リンクを出さずに数だけ入れる", () => {
    const doubtful = { conclusion: "doubtful" };
    const gone = { ...doubtful, pr: null, url: null };
    const { closed, ...rest } = noticeOf([row(doubtful), row(doubtful), row(gone)]);
    assert.deepEqual([closed.doubtful, closed.links.length], [3, 2]);
    assert.match(threadReviewText({ closed, ...rest }, "acme/app"), /\|#7>・<https/u);
  });

  it("期限までに終わらなかった数を書く", () => {
    const [notice] = weekNotices([waiting], PICKED + WEEK);
    assert.match(
      threadReviewText(notice!, "acme/app"),
      /判定できなかった: 1 件（うち 1 件は、期限/u,
    );
  });
});
