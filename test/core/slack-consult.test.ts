/** 「相談の文を出す」の押しの読み方と、貼る文の形。ID はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CONSULT_ACTION_ID, consultValue } from "../../src/slack/core/slack-action.ts";
import { consultPress, consultPrompt, consultText } from "../../src/slack/core/slack-consult.ts";

const RESPONSE_URL = "https://hooks.slack.com/actions/T0/1/abc";

const payload = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "block_actions",
    user: { id: "U0AAAAAAA" },
    actions: [{ action_id: CONSULT_ACTION_ID, value: consultValue({ issue: 12, entry: "e-12" }) }],
    response_url: RESPONSE_URL,
    ...over,
  });

describe("consultPress（押しの読み方）", () => {
  it("このボタンの押しを読む", () => {
    assert.deepEqual(consultPress(payload()), {
      user: "U0AAAAAAA",
      value: { issue: 12, entry: "e-12" },
      responseUrl: RESPONSE_URL,
    });
    assert.equal(consultPress(payload({ response_url: undefined }))?.responseUrl, null);
  });

  it("別の種類・別のボタン・読めない value・JSON でないもの・Slack の外の response_url は null", () => {
    assert.equal(consultPress(null), null);
    assert.equal(consultPress("{"), null);
    assert.equal(consultPress(payload({ type: "view_submission" })), null);
    assert.equal(consultPress(payload({ actions: [{ action_id: "other", value: "x" }] })), null);
    assert.equal(
      consultPress(payload({ actions: [{ action_id: CONSULT_ACTION_ID, value: "{}" }] })),
      null,
    );
    assert.equal(consultPress(payload({ response_url: "https://evil.example/x" })), null);
  });
});

describe("貼る文", () => {
  it("リポジトリの名前・Issue の番号・手順のファイルのパスだけを持つ", () => {
    assert.equal(
      consultPrompt("test-owner/test-repo", 12),
      "リポジトリ test-owner/test-repo の Issue #12 が人の答えを待っています。docs/jobs/consult.md の手順に従って、相談に乗ってください。",
    );
  });

  it("押した人に見せる文は、貼る文をコードの囲みに入れ、囲みの外に使い方を 1 行添える", () => {
    const lines = consultText("test-owner/test-repo", 12).split("\n");
    assert.deepEqual(lines.slice(0, 3), ["```", consultPrompt("test-owner/test-repo", 12), "```"]);
    assert.equal(lines.length, 4);
    assert.match(lines[3] ?? "", /test-owner\/test-repo を選んだ Claude のセッション/u);
  });
});
