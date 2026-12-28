import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { jstDay } from "../../src/flow/core/jst-day.ts";
import { type JudgeRun, judgeNotices } from "../../src/reconcile/core/judge-watch.ts";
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
const notices = (runs: JudgeRun[], hour: number) => judgeNotices("judge", runs, at(hour));
/** 1 通まで出る場面用 */
function notice(runs: JudgeRun[], hour: number): JudgeNotice | null {
  const all = notices(runs, hour);
  assert.ok(all.length <= 1);
  return all[0] ?? null;
}

describe("止まったと読むとき（judgeNotices）", () => {
  it("違う PR が 2 つ続けて落ちたら、最初に落ちた時刻と PR を添えて知らせる", () => {
    assert.deepEqual(notice([good(1, 0), bad(3, 1), bad(2, 2)], 3), {
      kind: "judge",
      id: `judge:judge:stopped:${jstDay(at(2))}:0`,
      check: "judge",
      since: at(1),
      recoveredAt: null,
      pulls: [2, 3],
      lastRun: 1002,
    });
  });

  it("1 つの PR だけが何度落ちても知らせない", () => {
    assert.equal(notice([bad(1, 0), bad(1, 1), bad(1, 2)], 3), null);
  });

  it("PR の少ないリポジトリで、失敗が 1 日より離れて続いても知らせる", () => {
    const runs = [bad(1, 0), bad(2, 26), bad(3, 52)];
    assert.deepEqual(notice(runs.slice(0, 2), 27)?.pulls, [1, 2]);
    assert.deepEqual(notice(runs, 53)?.pulls, [1, 2, 3]);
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

  it("早い失敗が後から届いても、同じ知らせのままにする", () => {
    const seen = [bad(1, 1), bad(2, 2)];
    assert.equal(notice([bad(3, 0), ...seen], 3)?.id, notice(seen, 3)?.id);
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

describe("直ったと読むとき（judgeNotices）", () => {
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
    const [recovered, again] = notices([...down, good(2, 3), bad(4, 4), bad(5, 5)], 6);
    assert.equal(recovered?.recoveredAt, at(3));
    assert.deepEqual([again?.since, again?.recoveredAt], [at(4), null]);
    assert.notEqual(again?.id, notice(down, 3)?.id);
  });

  it("直った後に別の PR が 1 つ落ちても、直った知らせは消えない", () => {
    assert.equal(notice([...down, good(2, 3), bad(4, 4)], 5)?.recoveredAt, at(3));
  });

  it("3 日より長く空いて別の PR が落ちた後でも、前に落ちた PR で通れば直ったと知らせる", () => {
    assert.equal(notice([...down, bad(4, 80), good(1, 81)], 82)?.recoveredAt, at(81));
  });

  it("前の止まりから残っていた PR で通っても、今の止まりが直ったと読む", () => {
    const again = [...down, good(2, 3), bad(4, 4), bad(5, 5), good(1, 6)];
    assert.deepEqual(
      notices(again, 7).map((n) => [n.since, n.recoveredAt, n.pulls]),
      [
        [at(0), at(3), [3]],
        [at(4), at(6), [4, 5]],
      ],
    );
  });

  it("間が空いて止まりが 2 つに分かれても、直った知らせは 1 通にまとめる", () => {
    const split = [...down, bad(1, 100), bad(4, 101)];
    assert.equal(notice(split, 102)?.since, at(100));
    const [first, ...rest] = notices([...split, good(1, 102)], 103);
    assert.deepEqual([first?.since, first?.pulls, rest], [at(0), [2, 3, 4], []]);
    assert.equal(notice([...split, good(1, 102), good(2, 103)], 104)?.id, first?.id);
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
