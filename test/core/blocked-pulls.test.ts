/** 毎時のまとめの「マージに進めない PR」（src/slack/core/blocked-pulls.ts）。ログイン名と ID はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { digest, digestText, digestWanted, isSlackNotice } from "../../src/slack/core/slack.ts";

const HOUR = 3_600_000;
const T = Date.UTC(2031, 0, 6, 9, 0);
const REPO = "test-owner/test-repo";
const pull = { pr: 7, title: "<直す>", people: ["Alice", "bob"], createdAt: T - 5 * HOUR };
const withBlocked = (blocked: { items: (typeof pull)[]; unread: number }) =>
  digest([], [], [], undefined, { blocked });
const textOf = (blocked: { items: (typeof pull)[]; unread: number }) =>
  digestText(withBlocked(blocked), new Map([["alice", "U0AAAAAAA"]]), REPO, T).split("\n");

describe("まとめの、マージに進めない PR", () => {
  it("件数・リンク・題・知らせる人・時間と、理由・すること・作り直し方を出す", () => {
    const lines = textOf({ items: [pull], unread: 0 });
    assert.deepEqual(lines.slice(0, 3), [
      "マージに進めない PR（1 件）",
      `• <https://github.com/${REPO}/pull/7|#7> &lt;直す&gt;（<@U0AAAAAAA> bob・5 時間）`,
      "理由: 人の名義の PR は、既定のブランチに入りません",
    ]);
    assert.match(
      lines[3] ?? "",
      /^すること: bot の名義で作り直すか、閉じる.*docs\/runbooks\/setup\.md/u,
    );
    assert.equal(lines.length, 4);
  });

  it("確かめていない PR は、件数だけを出す", () => {
    assert.deepEqual(textOf({ items: [], unread: 3 }), [
      "人の名義の PR が 3 件（マージに進めるかは確かめていません）",
    ]);
    assert.equal(
      textOf({ items: [pull], unread: 3 })[2],
      "ほかに、人の名義の PR が 3 件（マージに進めるかは確かめていません）",
    );
  });

  it("この PR だけでもまとめを出し、キューの中身として受ける。無ければ何も増えない", () => {
    const notice = (d: object) => ({ kind: "digest", id: "digest:x", at: T, ...d });
    for (const blocked of [
      { items: [pull], unread: 0 },
      { items: [], unread: 1 },
    ]) {
      assert.equal(digestWanted(withBlocked(blocked)), true);
      assert.equal(isSlackNotice(notice(withBlocked(blocked))), true);
    }
    const none = withBlocked({ items: [], unread: 0 });
    assert.equal(digestWanted(none), false);
    assert.equal(isSlackNotice(notice(none)), false);
    assert.equal(digestText(none, new Map(), REPO, T), "");
  });
});
