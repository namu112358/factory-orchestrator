import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type DeployWatch,
  isWatching,
  nextWatch,
  type Tally,
  WATCH_MS,
  worsenedChecks,
} from "../../src/reconcile/core/deploy-watch.ts";
import { type DeployNotice, deployText } from "../../src/slack/core/deploy-notice.ts";
import { isSlackNotice } from "../../src/slack/core/slack.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2031, 0, 10, 12);
const watch: DeployWatch = {
  version: "v1",
  deployedAt: NOW - 30 * HOUR,
  checkedAt: NOW - HOUR,
  notifiedAt: NOW - 20 * HOUR,
};

describe("今動いている版の見張り（nextWatch）", () => {
  it("版が同じなら、動き始めた時刻と知らせた印を残す", () => {
    const next = nextWatch(watch, { version: "v1", createdAt: NOW - 30 * HOUR }, NOW);
    assert.deepEqual(next, { ...watch, checkedAt: NOW });
  });

  it("版が変わったら、版を作った時刻から新しく見張る", () => {
    const next = nextWatch(watch, { version: "v2", createdAt: NOW - HOUR / 2 }, NOW);
    assert.deepEqual(next, {
      version: "v2",
      deployedAt: NOW - HOUR / 2,
      checkedAt: NOW,
      notifiedAt: null,
    });
  });

  it("前の版に戻したときは、版が古くても、戻す前に見た時刻より前にしない", () => {
    const next = nextWatch(watch, { version: "v0", createdAt: NOW - 90 * HOUR }, NOW);
    assert.equal(next.deployedAt, watch.checkedAt);
  });

  it("作った時刻が読めない・先の時刻なら、今にする", () => {
    for (const createdAt of [Number.NaN, NOW + HOUR])
      assert.equal(nextWatch(null, { version: "v1", createdAt }, NOW).deployedAt, NOW);
  });

  it("見張るのは、知らせるまでか 24 時間まで", () => {
    const fresh = { ...watch, deployedAt: NOW - WATCH_MS, notifiedAt: null };
    assert.equal(isWatching(fresh, NOW), true);
    assert.equal(isWatching(fresh, NOW + 1), false);
    assert.equal(isWatching({ ...fresh, notifiedAt: NOW }, NOW), false);
  });
});

const tally = (over: Partial<Tally>): Tally => ({
  check: "fire",
  after: true,
  total: 5,
  bad: 4,
  badHours: 2,
  badSubjects: 2,
  ...over,
});
const before = (over: Partial<Tally>): Tally =>
  tally({ after: false, total: 40, bad: 1, badHours: 1, badSubjects: 1, ...over });

describe("はっきり悪くなったか（worsenedChecks）", () => {
  const since = { deployedAt: NOW - 10 * HOUR };
  const checks = (...tallies: Tally[]) => worsenedChecks(tallies, since, NOW).map((w) => w.check);

  it("失敗の割合が大きく上がったら、前と後の数を返す", () => {
    assert.deepEqual(worsenedChecks([before({}), tally({})], since, NOW), [
      { check: "fire", before: { total: 40, bad: 1 }, after: { total: 5, bad: 4 } },
    ]);
  });

  it("失敗が 2 件・1 時間だけ・1 つの Issue だけなら返さない", () => {
    assert.deepEqual(checks(before({}), tally({ total: 2, bad: 2 })), []);
    assert.deepEqual(checks(before({}), tally({ badHours: 1 })), []);
    assert.deepEqual(checks(before({}), tally({ badSubjects: 1 })), []);
  });

  it("配る前の記録が無い・5 件に足りないなら返さない", () => {
    assert.deepEqual(checks(tally({})), []);
    assert.deepEqual(checks(before({ total: 4, bad: 0 }), tally({})), []);
    assert.deepEqual(checks(before({ total: 5, bad: 0 }), tally({})), ["fire"]);
  });

  it("前から同じくらい失敗していた・少し増えただけなら返さない", () => {
    assert.deepEqual(checks(before({ bad: 30 }), tally({})), []);
    assert.deepEqual(checks(before({}), tally({ total: 20 })), []);
  });

  it("渡せなかった出来事は、1 時間あたりの数が 3 倍になったら返す。配る前に動いた記録が無ければ返さない", () => {
    const inbox = tally({ check: "inbox", total: 4 });
    const ran = before({ check: "reconcile" });
    const earlier = (bad: number) => before({ check: "inbox", total: bad, bad });
    assert.deepEqual(checks(inbox), []);
    assert.deepEqual(checks(inbox, ran), ["inbox"]);
    // 10 時間で 4 件。7 日で 22 件ならちょうど 3 倍を超え、23 件なら届かない
    assert.deepEqual(checks(inbox, ran, earlier(22)), ["inbox"]);
    assert.deepEqual(checks(inbox, ran, earlier(23)), []);
  });
});

describe("知らせの文（deployText）", () => {
  const notice: DeployNotice = {
    kind: "deploy",
    id: "deploy:v1:0",
    sha: "a".repeat(40),
    deployedAt: Date.UTC(2031, 0, 10, 2),
    baselineDays: 7,
    worsened: [
      { check: "fire", before: { total: 40, bad: 1 }, after: { total: 5, bad: 4 } },
      { check: "inbox", before: { total: 0, bad: 0 }, after: { total: 6, bad: 6 } },
    ],
  };

  it("配った時刻・commit・悪くなったものの前と後を並べる", () => {
    assert.equal(
      deployText(notice),
      [
        "⚠️ Worker を配った後に、失敗が増えています（配った時刻 <!date^1925776800^{date_num} {time}|2031-01-10T02:00:00.000Z>・commit aaaaaaa）",
        "• Claude の起動: 5 件のうち 4 件が失敗（配る前の 7 日は 40 件のうち 1 件）",
        "• オーケストレーターにすぐ渡せなかった出来事: 6 件（配る前の 7 日は 0 件）",
        "GitHub や Claude の側の障害のこともあります。自動では戻しません。戻すときの手順: docs/runbooks/deploy.md の「戻す」",
      ].join("\n"),
    );
    assert.doesNotMatch(deployText({ ...notice, sha: null }), /commit/u);
  });

  it("キューの中身として受ける。悪くなったものが無ければ受けない", () => {
    assert.equal(isSlackNotice(notice), true);
    assert.equal(isSlackNotice({ ...notice, worsened: [] }), false);
  });
});
