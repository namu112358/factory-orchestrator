/**
 * 出来事の順番を変えて plan に流し、AI の仕事や PR が黙って止まる場面を見つける（Issue #2207）。
 * 落ちると、順番と破れた約束が出る。その順番だけを、途中の姿と一緒に流し直すには、出た PLAN_ORDER=… を付けてこのファイルを流す。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type Broken, everyOrder, longOrders, runOrder, shortest } from "./support/plan-orders.ts";

const SEPARATOR = " > ";

const told = ({ order, promise }: Broken): string =>
  `約束「${promise}」が破れました。流し直す: PLAN_ORDER="${order.join(SEPARATOR)}" node --experimental-strip-types --no-warnings --test test/core/plan-orders.test.ts`;

/** 約束ごとに、いちばん短い 1 つ（後に入れたものが残るので、長い順に入れる） */
function report(found: readonly Broken[]): string[] {
  const longestFirst = found.toSorted((a, b) => b.order.length - a.order.length);
  const shortestOf = new Map(longestFirst.map((b) => [b.promise, b]));
  return [...shortestOf.values()].map((b) => told(shortest(b)));
}

/** 1 つの順番を、途中の姿を出しながら流す */
function replay(order: readonly string[]): void {
  for (let n = 1; n <= order.length; n++) {
    const at = runOrder(order.slice(0, n));
    assert.ok(at, `当てられない出来事: ${order[n - 1]}`);
    const { labels, last } = at.w;
    console.log(order[n - 1], { labels, ...last });
    assert.deepEqual(at.broken.map(told), []);
  }
}

/** 流して、約束が破れないことを確かめ、最後の番を返す */
function endOf(order: string): string {
  const at = runOrder(order.split(SEPARATOR));
  assert.ok(at, `当てられない出来事がある: ${order}`);
  assert.deepEqual(at.broken.map(told), []);
  return [at.w.last?.phase, at.w.last?.wait].filter(Boolean).join(" ");
}

/** 総当たりでは届かないか、約束だけでは最後の番まで決まらない順番。名前の番号は、指摘のあった PR */
const FIXED: Readonly<Record<string, readonly [order: string, end: string]>> = {
  "#1719 知らせた後に閉じて開き直しても、同じ頭で知らせ直す": [
    "会話のPR > 次に見直す時刻になる > PRを閉じる > PRを開き直す > 次に見直す時刻になる",
    "human-wait expired",
  ],
  "#1811 会話の PR の取り消されたチェックは、限界として知らせない": [
    "会話のPR > レビューが通る > 検査が取り消される",
    "human-driven",
  ],
  "#1677 時間切れで知らせた頭でも、後の直しが空振りしたら、すぐ知らせる": [
    "AIのPRのApprove待ち > 時間切れで列から外れる > 人が列に入れ直す > 列のテストで落ちる > 回が着手する > 直しの回がpushせずに終わる",
    "human-wait reopened",
  ],
  "#1677 期限の過ぎた頭が列で落ちても、expired を先に知らせない": [
    "AIのPRの直しの途中 > 検査とレビューが通る > 直しの回がpushせずに終わる > 五時間たつ > 列のテストで落ちる",
    "human-wait reopened",
  ],
  "#1708 自動で解けた人待ちは、同じ頭で原因が戻れば知らせ直す": [
    "列で落ちて直しが空振りしたPR > 検査が落ちる > 検査が通る",
    "human-wait reopened",
  ],
  "#1925 直しの出し直しを待つ間に通った PR は、Approve 待ちに進む": [
    "AIのPRの直しの途中 > 担当者が外れる > 次に見直す時刻になる > 検査とレビューが通る > 担当者が付く",
    "approve-wait",
  ],
  "直しの出し直しを待つ間に通った PR で、衝突を計算し直しても、直しを起動しない": [
    "AIのPRの直しの途中 > 担当者が外れる > 次に見直す時刻になる > 検査とレビューが通る > 担当者が付く > 衝突を計算中になる",
    "approve-wait",
  ],
  "直しの出し直しを待つ間に通った PR に人が push しても、直しを起動しない": [
    "AIのPRの直しの途中 > 担当者が外れる > 次に見直す時刻になる > 検査とレビューが通る > 担当者が付く > 人がpushする",
    "review-wait",
  ],
  "直しの出し直しを待つ間に通った PR で、検査が流れ直しても、直しを起動しない": [
    "AIのPRの直しの途中 > 担当者が外れる > 次に見直す時刻になる > 検査とレビューが通る > 担当者が付く > 検査が流れ直す",
    "review-wait",
  ],
  "一度通った PR がまた落ちたら、直しを頼む": [
    "AIのPRの直しの途中 > 担当者が外れる > 次に見直す時刻になる > 検査とレビューが通る > 担当者が付く > 検査が落ちる",
    "fix-wait",
  ],
  "一度通った後の直しも、期限切れの上限に数え、1 回の期限切れで人に知らせる": [
    "AIのPRの直しの途中 > 担当者が外れる > 次に見直す時刻になる > 検査とレビューが通る > 担当者が付く > 検査が落ちる > 回が着手する > 次に見直す時刻になる",
    "human-wait expired",
  ],
  "直しが 2 回続けて期限切れになった PR は、間に一度通っていても、また落ちたら直しを頼まずに人に知らせる":
    [
      "AIのPRの直しの途中 > 次に見直す時刻になる > 回が着手する > 検査とレビューが通る > 次に見直す時刻になる > 検査が落ちる",
      "human-wait expired",
    ],
  "期限切れの直しが残る PR がマージされたら、直しを起動せず、マージを知らせる": [
    "AIのPRの直しの途中 > 検査とレビューが通る > 次に見直す時刻になる > PRがマージされる",
    "human-wait pr-merged",
  ],
  "一度も通らないまま期限切れの直しが残る PR でも、マージされたら、マージを知らせる": [
    "AIのPRの直しの途中 > 担当者が外れる > 次に見直す時刻になる > PRがマージされる",
    "human-wait pr-merged",
  ],
  "#1326 直しの起動を待つ間に衝突が消えたら、state:working を外す": [
    "会話のPR > 枠が埋まる > 衝突する > 次に見直す時刻になる > 衝突が消える",
    "human-driven",
  ],
  "会話の PR の直しの起動を待つ間に人が止めても、state:working を外す": [
    "会話のPR > 枠が埋まる > 衝突する > 次に見直す時刻になる > 人が止める",
    "human-wait human",
  ],
  "会話の PR で、チェックを待つ知らせが衝突で解けても、衝突が消えれば知らせ直す": [
    "会話のPR > 次に見直す時刻になる > 衝突する > 衝突が消える > 次に見直す時刻になる",
    "human-wait expired",
  ],
  "#1713 会話の Ready の PR で、残ったチェックの知らせが通って解けても、同じ頭でまた落ちたら知らせ直す":
    [
      "会話のPR > 人がReadyにする > 検査とレビューが通る > 検査が落ちる > 次に見直す時刻になる > 検査が通る > 検査が落ちる > 次に見直す時刻になる",
      "human-wait expired",
    ],
  "取り消されたチェックの知らせが自動で解けた後に、同じ頭でまた取り消されたら知らせ直す": [
    "AIのPRのレビュー待ち > 検査が取り消される > 検査とレビューが通る > 検査が取り消される",
    "human-wait check-halted",
  ],
  "人が知らせを解いた後に、同じ頭で別の原因が起きたら知らせる": [
    "AIのPRのレビュー待ち > 検査が取り消される > 人待ちのラベルを外す > 検査とレビューが通る > 時間切れで列から外れる",
    "human-wait reopened",
  ],
  "終わりを知らせない起こし直しの回があっても、欠けた門を待つ draft を見直す": [
    "AIのPRのレビュー待ち > 次に見直す時刻になる > 門が欠ける > 検査とレビューが通る > 次に見直す時刻になる",
    "review-wait",
  ],
  "期限切れで終えた見直しでも、欠けた門を待つ draft を見直す": [
    "AIのPRの直しの途中 > 門が欠ける > 検査とレビューが通る > 次に見直す時刻になる",
    "review-wait",
  ],
  "終わりを知らせない実装の回から引き取った見直しでも、欠けた門を待つ draft を見直す": [
    "実装の合図 > 回が着手する > 回がPRを作る > 門が欠ける > 検査とレビューが通る > 次に見直す時刻になる",
    "approve-wait",
  ],
  "実装の回が終わる前に検査が通っても、欠けた門を待つ draft を見直す": [
    "実装の合図 > 回が着手する > 回がPRを作る > 門が欠ける > 検査とレビューが通る > 実装の回がPRを作って終わる",
    "approve-wait",
  ],
  "ほかの回に結ばれた PR では、列から外れた知らせを出しては解かない": [
    "列で落ちて直しが空振りしたPR > PRを閉じる > 人待ちのラベルを外す > 回が着手する > PRを開き直す > 実装の回がPRを作って終わる",
    "review-wait",
  ],
};

const only = process.env["PLAN_ORDER"];
if (only !== undefined) {
  it(`指定した順番: ${only}`, () => {
    replay(only.split(SEPARATOR));
  });
} else {
  describe("出来事の順番を変えても、黙って止まらない", () => {
    it("3 つまでの出来事の、すべての順番", () => {
      const { broken, steps } = everyOrder(3);
      assert.deepEqual(report(broken), []);
      assert.ok(steps > 50_000, `流した順番が少なすぎる: ${steps}`);
    });

    it("固定した種から作る、15 の出来事の順番", () => {
      assert.deepEqual(report(longOrders(4000, 15)), []);
    });

    for (const [name, [order, end]] of Object.entries(FIXED)) {
      it(name, () => {
        assert.equal(endOf(order), end);
      });
    }
  });
}
