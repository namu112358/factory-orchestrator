import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  hasPreToolUseHook,
  hookNotices,
  type HookRun,
} from "../../src/reconcile/core/hook-watch.ts";
import { type HookNotice, hookText } from "../../src/slack/core/hook-notice.ts";
import { isSlackNotice } from "../../src/slack/core/slack.ts";

const HOUR = 3_600_000;
const START = Date.UTC(2031, 0, 10);
const at = (hour: number) => START + hour * HOUR;

/** 回は Issue の番号で見分ける */
const run = (issue: number, hour: number, loaded: boolean | null, port: string | null = "p") =>
  ({ issue, run: 1, port, at: at(hour), loaded }) satisfies HookRun;
const ids = (runs: HookRun[], hour: number) => {
  const { stops, recoveries } = hookNotices(runs, at(hour));
  return [...stops, ...recoveries].map((n) => n.id);
};

describe("フックの見張り（hookNotices）", () => {
  it("動いていない回が続いても、最初の回の知らせのまま", () => {
    const runs = [run(1, 0, true), run(2, 1, false), run(3, 2, false)];
    assert.deepEqual(hookNotices(runs.slice(0, 2), at(3)).stops, [
      {
        kind: "hooks",
        id: "hooks:p:stopped:2:1",
        port: "p",
        issue: 2,
        run: 1,
        since: at(1),
        runs: 1,
        recoveredAt: null,
      },
    ]);
    assert.deepEqual(ids(runs, 4), ["hooks:p:stopped:2:1"]);
  });

  it("読む期間の端から最初の回が外れても、新しい知らせを出さない", () => {
    const daily = Array.from({ length: 40 }, (_, day) => run(day + 1, day * 24, false));
    assert.deepEqual(ids(daily.slice(0, 3), 49), ["hooks:p:stopped:1:1"]);
    assert.deepEqual(ids(daily.slice(9), 39 * 24 + 1), []);
  });

  it("同じ口の回で動いたら直ったと読み、別の口の回では読まない", () => {
    const down = [run(1, 0, false), run(2, 1, true, "q")];
    assert.deepEqual(ids(down, 2), ["hooks:p:stopped:1:1"]);
    assert.deepEqual(ids([...down, run(3, 3, true)], 4), ["hooks:p:recovered:3:1"]);
  });

  it("3 日より長い止まりから直っても知らせ、1 日より前に直った話は知らせない", () => {
    const runs = [run(1, 0, false), run(2, 100, true)];
    assert.deepEqual(ids(runs.slice(0, 1), 99), []);
    assert.deepEqual(ids(runs, 101), ["hooks:p:recovered:2:1"]);
    assert.deepEqual(ids(runs, 125), []);
  });

  it("分からない回では、知らせも、直った扱いもしない", () => {
    assert.deepEqual(ids([run(1, 0, null), run(2, 1, false, null)], 2), []);
    const down = [run(1, 0, false), run(2, 1, null), run(3, 2, true, null)];
    assert.deepEqual(ids(down, 3), ["hooks:p:stopped:1:1"]);
  });

  it("直った後にまた動かなくなったら、別の止まりとして知らせる", () => {
    const runs = [run(1, 0, false), run(2, 1, true), run(3, 2, false)];
    assert.deepEqual(ids(runs, 3), ["hooks:p:stopped:3:1", "hooks:p:recovered:2:1"]);
  });
});

describe("リポジトリの設定の読み（hasPreToolUseHook）", () => {
  it("PreToolUse に中身のあるときだけ、あると読む", () => {
    const settings = (hooks: unknown) => JSON.stringify({ hooks });
    const hook = { type: "command", command: "node a.mjs" };
    assert.equal(
      hasPreToolUseHook(settings({ PreToolUse: [{ matcher: "Bash", hooks: [hook] }] })),
      true,
    );
    for (const text of [
      settings({ PreToolUse: [{ matcher: "Bash", hooks: [] }] }),
      settings({ PreToolUse: [] }),
      settings({ Stop: [{ hooks: [hook] }] }),
      "{}",
      "null",
      "{ 壊れた",
    ])
      assert.equal(hasPreToolUseHook(text), false, text);
  });
});

describe("Slack の文（hookText）", () => {
  const [stopped] = hookNotices([run(7, 0, false, "login:dev-a#2")], at(2)).stops as [HookNotice];

  it("動いていない知らせに、口の名前・最初の回・直し方を入れる", () => {
    assert.ok(isSlackNotice(stopped));
    const text = hookText(stopped, "their/app");
    assert.match(text, /^⚠️ their\/app の起動の口 `login:dev-a#2` /u);
    assert.match(text, /<https:\/\/github\.com\/their\/app\/issues\/7\|#7> の 1 回め/u);
    assert.match(text, /付けるリポジトリを their\/app の 1 つだけにし/u);
  });

  it("また動いた知らせは 1 行にする", () => {
    const text = hookText({ ...stopped, recoveredAt: at(3) }, "their/app");
    assert.match(
      text,
      /^✅ their\/app の起動の口 `login:dev-a#2` で、[^\n]+また動きました[^\n]+$/u,
    );
  });
});
