/**
 * Approve 待ちの番・外の番の期限・期限切れの人の番からの戻り。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { APPROVAL_REMIND_MS, OUTSIDE_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import {
  APPROVAL_DM_LINE,
  digest,
  digestCount,
  digestId,
  digestText,
  dmBlocks,
  dmText,
  isSlackNotice,
  type IssueMeta,
} from "../../src/slack/core/slack.ts";

const T = Date.UTC(2031, 0, 6, 9, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const REPO = "test-owner/test-repo";

describe("外の番の期限", () => {
  it("4 時間（実測の最初のレビューまでの最大 182 分を 1 回で待てる）", () => {
    assert.equal(OUTSIDE_DEADLINE_MS, 4 * HOUR);
    assert.ok(OUTSIDE_DEADLINE_MS > 182 * MIN);
  });
});

describe("Approve 待ちの Slack の知らせ", () => {
  const metas: IssueMeta[] = [
    { issue: 1, title: "一", people: ["alice"], open: true },
    { issue: 2, title: "二", people: ["alice"], open: true },
    { issue: 3, title: "三", people: ["bob"], open: false },
  ];

  it("毎時のまとめに、人の番とは別の見出しで出す（閉じた Issue は入れない）", () => {
    const d = digest([{ issue: 1, reason: "help", since: T - 2 * HOUR }], metas, [
      { issue: 2, pr: 40, since: T - 3 * HOUR },
      { issue: 3, pr: 41, since: T - 3 * HOUR },
    ]);
    assert.equal(d.count, 1);
    assert.equal(d.approvals?.count, 1);
    assert.equal(digestCount(d), 2);
    const lines = digestText(d, new Map(), REPO, T).split("\n");
    assert.equal(lines[0], "人の番の Issue（1 件）");
    const heading = lines.indexOf("Approve を待っている PR（1 件）");
    assert.ok(heading > 0);
    assert.ok(
      lines
        .slice(heading)
        .includes(
          `• <https://github.com/${REPO}/issues/2|#2> 二（<https://github.com/${REPO}/pull/40|PR #40>・3 時間）`,
        ),
    );
  });

  it("人の番が 0 件でも、Approve 待ちだけのまとめを出せる", () => {
    const d = digest([], metas, [{ issue: 2, pr: null, since: T }]);
    assert.equal(d.count, 0);
    assert.equal(
      digestText(d, new Map(), REPO, T).split("\n")[0],
      "Approve を待っている PR（1 件）",
    );
    assert.ok(isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...d }));
    const empty = digest([], metas, []);
    assert.ok(!isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...empty }));
  });

  it("この形より前に積んだまとめ（approvals が無い）も読める", () => {
    const d = digest([{ issue: 1, reason: "help", since: T }], metas);
    const { approvals: _, ...old } = d;
    assert.ok(isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...old }));
  });

  it("24 時間動かないときの DM は、人の番とは別の文にする", () => {
    assert.equal(APPROVAL_REMIND_MS, 24 * HOUR);
    const input = { repository: REPO, issue: 2, title: "二", reason: "approval", pr: 40 } as const;
    assert.equal(dmText(input).split("\n")[1], APPROVAL_DM_LINE);
    assert.ok(JSON.stringify(dmBlocks(input)).includes(`https://github.com/${REPO}/pull/40`));
    const [head, reason] = dmBlocks(input);
    assert.ok(head.type === "section" && reason.type === "context");
    assert.equal(head.text.text, `*<https://github.com/${REPO}/issues/2|#2> 二*`);
    assert.equal(reason.elements[0].text, APPROVAL_DM_LINE);
    assert.equal(dmText(input).split("\n")[0], "#2 二");
    assert.ok(isSlackNotice({ kind: "dm", id: "x", issue: 2, reason: "approval", pr: 40 }));
  });
});
