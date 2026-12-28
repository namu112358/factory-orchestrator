import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type JudgeRun, judgeNotice } from "../../src/reconcile/core/judge-watch.ts";
import { type JudgeNotice, judgeText } from "../../src/slack/core/judge-notice.ts";
import { isSlackNotice } from "../../src/slack/core/slack.ts";

const HOUR = 3_600_000;
/** 日本時間の 9 時 */
const START = Date.UTC(2031, 0, 10);
const at = (hour: number) => START + hour * HOUR;
const run = (pr: number, hour: number, ok: boolean): JudgeRun => ({
  id: 1000 + hour,
  pr,
  ok,
  at: at(hour),
});
const bad = (pr: number, hour: number) => run(pr, hour, false);
const good = (pr: number, hour: number) => run(pr, hour, true);
const notice = (runs: JudgeRun[], hour: number) => judgeNotice("judge", runs, at(hour));

describe("止まったと読むとき（judgeNotice）", () => {
  it("違う PR が 2 つ続けて落ちたら、最初に落ちた時刻と PR を添えて知らせる", () => {
    assert.deepEqual(notice([good(1, 0), bad(3, 1), bad(2, 2)], 3), {
      kind: "judge",
      id: `judge:judge:stopped:${at(1)}`,
      check: "judge",
      since: at(1),
      recoveredAt: null,
      pulls: [2, 3],
      lastRun: 1002,
    });
  });

  it("1 つの PR だけが何度落ちても、離れた 2 日の失敗でも知らせない", () => {
    assert.equal(notice([bad(1, 0), bad(1, 1), bad(1, 2)], 3), null);
    assert.equal(notice([bad(1, 0), bad(2, 30)], 31), null);
  });

  it("ほかの PR の成功では、直ったと読まない", () => {
    assert.equal(notice([bad(1, 0), good(9, 1), bad(2, 2), good(8, 3)], 4)?.recoveredAt, null);
  });

  it("同じ日の失敗は同じ知らせのまま、次の日（日本時間）の失敗で新しい知らせにする", () => {
    const first = [bad(1, 0), bad(2, 1)];
    const ids = [
      notice(first, 2),
      notice([...first, bad(3, 14)], 15),
      notice([...first, bad(3, 16)], 17),
      notice([...first, bad(3, 16), bad(4, 18)], 19),
    ].map((n) => n?.id);
    assert.equal(ids[0], ids[1]);
    assert.notEqual(ids[1], ids[2]);
    assert.equal(ids[2], ids[3]);
  });

  it("新しい失敗が 1 日無ければ、もう出さない", () => {
    assert.equal(notice([bad(1, 0), bad(2, 1)], 26), null);
  });

  it("3 日より長く間が空いた失敗は、別の止まりとして数え始める", () => {
    const old = [bad(1, 0), bad(2, 1)];
    assert.equal(notice([...old, bad(3, 80)], 81), null);
    assert.equal(notice([...old, bad(3, 80), bad(4, 81)], 82)?.since, at(80));
  });
});

describe("直ったと読むとき（judgeNotice）", () => {
  const down = [bad(1, 0), bad(2, 1), bad(3, 2)];

  it("落ちていた PR で通ったら、残りの PR を添えて 1 度知らせる", () => {
    const first = notice([...down, good(2, 3)], 4);
    assert.deepEqual([first?.recoveredAt, first?.pulls], [at(3), [1, 3]]);
    const later = notice([...down, good(2, 3), good(1, 5)], 6);
    assert.deepEqual([later?.id, later?.pulls], [first?.id, [3]]);
  });

  it("止まったと読んでいない失敗が直っても、知らせない", () => {
    assert.equal(notice([bad(1, 0), good(1, 1)], 2), null);
  });

  it("直った同じ日にまた止まったら、別の知らせにする", () => {
    const again = notice([...down, good(2, 3), bad(4, 4), bad(5, 5)], 6);
    assert.equal(again?.since, at(4));
    assert.notEqual(again?.id, notice(down, 3)?.id);
  });

  it("1 日より前に直った話は、知らせない", () => {
    assert.equal(notice([...down, good(2, 3)], 28), null);
  });
});

describe("Slack の文（judgeText）", () => {
  const stopped = notice([bad(1, 0), bad(2, 1)], 2) as JudgeNotice;

  it("止まった知らせに、PR と最後に落ちた実行のリンクを入れる", () => {
    assert.ok(isSlackNotice(stopped));
    const text = judgeText(stopped, "their/app");
    assert.match(text, /^⚠️ their\/app の判定 `judge` が止まっています/u);
    assert.match(text, /<https:\/\/github\.com\/their\/app\/pull\/1\|#1>・<[^>]+\|#2>/u);
    assert.match(text, /<https:\/\/github\.com\/their\/app\/runs\/1001\|/u);
  });

  it("直った知らせは、残りの PR が無ければ 1 行にする", () => {
    const recovered = { ...stopped, recoveredAt: at(3) };
    assert.match(judgeText(recovered, "their/app"), /流し直していない PR.*#1/u);
    assert.equal(judgeText({ ...recovered, pulls: [] }, "their/app").split("\n").length, 1);
  });
});
