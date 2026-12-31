/** Slack のボタンの判定（署名・ボタン・押しの読み方）。秘密の値・ID はすべて作り物 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";

import { parseSlackUsers } from "../../src/flow/core/slack-target.ts";
import { HUMAN_REASONS } from "../../src/flow/core/types.ts";
import {
  CONSULT_ACTION_ID,
  retiredMessage,
  loginOfSlackId,
  parseConsultValue,
  RETIRED_TEXT,
  retiredPress,
  retiredView,
  verifySlackSignature,
  type ActionButton,
  type DmInput,
} from "../../src/slack/core/slack-action.ts";
import { dmBlocks } from "../../src/slack/core/slack.ts";

const SIGNING_KEY = "test-slack-signing-secret";
const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const BODY = "payload=%7B%7D";

const sign = (body: string, timestamp: string, secret = SIGNING_KEY) =>
  `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

const hmac = (secret: string, message: string) =>
  Promise.resolve(createHmac("sha256", secret).update(message).digest("hex"));

const verify = (over: Partial<Parameters<typeof verifySlackSignature>[0]> = {}) =>
  verifySlackSignature({
    hmac,
    secret: SIGNING_KEY,
    timestamp: TS,
    signature: sign(BODY, TS),
    body: BODY,
    now: NOW,
    ...over,
  });

describe("verifySlackSignature（Slack の署名）", () => {
  it("合っている署名を通す", async () => {
    assert.equal(await verify(), true);
  });

  it("秘密の値が無い・ヘッダが無いと断る", async () => {
    assert.equal(await verify({ secret: undefined }), false);
    assert.equal(await verify({ secret: "" }), false);
    assert.equal(await verify({ timestamp: null }), false);
    assert.equal(await verify({ signature: null }), false);
  });

  it("違う秘密の値・違う本文・形の違う署名を断る", async () => {
    assert.equal(await verify({ signature: sign(BODY, TS, "other-secret") }), false);
    assert.equal(await verify({ body: `${BODY}x` }), false);
    assert.equal(await verify({ signature: sign(BODY, TS).toUpperCase() }), false);
    assert.equal(await verify({ signature: "v1=00" }), false);
  });

  it("時刻が 5 分より離れていれば（前でも後でも）断り、5 分ちょうどまでは通す", async () => {
    const at = (offsetSeconds: number) => {
      const ts = String(NOW / 1000 + offsetSeconds);
      return verify({ timestamp: ts, signature: sign(BODY, ts) });
    };
    assert.equal(await at(-300), true);
    assert.equal(await at(300), true);
    assert.equal(await at(-301), false);
    assert.equal(await at(301), false);
    assert.equal(await verify({ timestamp: "abc", signature: sign(BODY, "abc") }), false);
  });
});

const REPO = "test-owner/test-repo";
const base: DmInput = {
  repository: REPO,
  issue: 12,
  title: "直す",
  reason: "help",
  pr: null,
  entry: "e-12",
};

const actionIds = (input: DmInput) =>
  dmBlocks(input).flatMap((b) =>
    b.type === "actions" ? b.elements.flatMap((e) => ("action_id" in e ? [e.action_id] : [])) : [],
  );

describe("dmBlocks の押すボタン", () => {
  it("どの理由の DM（再通知も）にも、「相談の文を出す」のほかは出さない", () => {
    for (const reason of HUMAN_REASONS) {
      for (const remind of [false, true]) {
        for (const id of actionIds({ ...base, reason, pr: 34, remind })) {
          assert.equal(id, CONSULT_ACTION_ID);
        }
      }
    }
  });
});

const consultButtons = (input: DmInput) =>
  dmBlocks(input).flatMap((b) =>
    b.type === "actions"
      ? b.elements.filter(
          (e): e is ActionButton => "action_id" in e && e.action_id === CONSULT_ACTION_ID,
        )
      : [],
  );

describe("dmBlocks の「相談の文を出す」のボタン", () => {
  it("答え待ちの DM と再通知には、Issue と入りの id を value に入れたボタンがある", () => {
    for (const remind of [false, true]) {
      const [button, ...rest] = consultButtons({ ...base, reason: "answer", remind });
      assert.equal(rest.length, 0);
      assert.equal(button?.text.text, "相談の文を出す");
      assert.deepEqual(parseConsultValue(button?.value ?? ""), { issue: 12, entry: "e-12" });
    }
  });

  it("ほかの理由・Approve 待ち・入りの id が無い DM には無い", () => {
    for (const reason of HUMAN_REASONS.filter((r) => r !== "answer")) {
      assert.deepEqual(consultButtons({ ...base, reason }), []);
    }
    assert.deepEqual(consultButtons({ ...base, reason: "approval", pr: 34, remind: true }), []);
    const { entry: _entry, ...noEntry } = base;
    assert.deepEqual(consultButtons({ ...noEntry, reason: "answer" }), []);
  });

  it("台帳のリポジトリの知らせは、ボタンの値にリポジトリを載せる（環境変数のリポジトリは載せない）", () => {
    const [scoped] = consultButtons({ ...base, reason: "answer", scoped: true });
    assert.deepEqual(parseConsultValue(scoped?.value ?? ""), {
      issue: base.issue,
      entry: base.entry,
      repository: base.repository,
    });
    const [own] = consultButtons({ ...base, reason: "answer" });
    assert.equal(parseConsultValue(own?.value ?? "")?.repository, undefined);
    assert.equal(
      parseConsultValue(JSON.stringify({ issue: 1, entry: "e", repository: "x".repeat(141) })),
      null,
    );
  });

  it("value は Slack の上限（2000 字）に収まり、長すぎる入りの id は読まない", () => {
    const [button] = consultButtons({ ...base, reason: "answer", entry: "x".repeat(200) });
    assert.ok((button?.value.length ?? Infinity) <= 2000);
    assert.equal(parseConsultValue(JSON.stringify({ issue: 12, entry: "x".repeat(201) })), null);
  });
});

const RESPONSE_URL = "https://hooks.slack.com/actions/T0/1/abc";

const blockActions = (actionId: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "block_actions",
    user: { id: "U0AAAAAAA" },
    actions: [{ action_id: actionId, value: JSON.stringify({ issue: 12, entry: "e-12" }) }],
    response_url: RESPONSE_URL,
    ...over,
  });

const submission = (callbackId: string) =>
  JSON.stringify({
    type: "view_submission",
    user: { id: "U0AAAAAAA" },
    view: { id: "V0AAAAAAA", callback_id: callbackId, private_metadata: "{}", state: {} },
  });

describe("retiredPress（使わなくなったボタンと入力欄）", () => {
  it("「答えた・続ける」「答える」の押しは、value を読まずに断る側にする", () => {
    for (const id of ["factory-continue", "factory-answer"]) {
      assert.deepEqual(retiredPress(blockActions(id)), {
        kind: "action",
        responseUrl: RESPONSE_URL,
      });
      assert.deepEqual(retiredPress(blockActions(id, { response_url: undefined })), {
        kind: "action",
        responseUrl: null,
      });
    }
  });

  it("「答える」の入力欄の送りは view", () => {
    assert.deepEqual(retiredPress(submission("factory-answer")), { kind: "view" });
  });

  it("「相談の文を出す」・リンクのボタン・ほかの入力欄・JSON でないものは null", () => {
    assert.equal(retiredPress(blockActions(CONSULT_ACTION_ID)), null);
    assert.equal(retiredPress(blockActions("other")), null);
    assert.equal(retiredPress(submission("other")), null);
    assert.equal(retiredPress(null), null);
    assert.equal(retiredPress("{"), null);
  });

  it("入力欄の答えは、断りの文だけの中身に置き換える", () => {
    const answer = retiredView();
    assert.equal(answer.response_action, "update");
    assert.deepEqual(answer.view.blocks, [
      { type: "section", text: { type: "plain_text", text: RETIRED_TEXT } },
    ]);
  });
});

describe("retiredMessage（キューに残った古い伝言）", () => {
  it("「答えた・続ける」の押し・「答える」の送りだけを古い伝言とし、種類と Issue だけを返す（打った文は返さない）", () => {
    assert.deepEqual(retiredMessage({ kind: "slack-continue", issue: 7 }), {
      kind: "slack-continue",
      issue: 7,
    });
    assert.deepEqual(
      retiredMessage({ kind: "slack-answer", issue: 9, answers: [{ text: "答え" }] }),
      { kind: "slack-answer", issue: 9 },
    );
    assert.deepEqual(retiredMessage({ kind: "slack-answer" }), {
      kind: "slack-answer",
      issue: null,
    });
    for (const x of [{ kind: "other" }, { kind: 1 }, null, "slack-answer", {}]) {
      assert.equal(retiredMessage(x), null, JSON.stringify(x));
    }
  });
});

describe("loginOfSlackId（押した人の逆引き）", () => {
  it("SLACK_USERS を逆に引く。無い・何人にも当たる ID は null", () => {
    const users = parseSlackUsers(
      JSON.stringify({ Alice: "U0AAAAAAA", bob: "U0BBBBBBB", carol: "U0BBBBBBB" }),
    );
    assert.equal(loginOfSlackId(users, "U0AAAAAAA"), "alice");
    assert.equal(loginOfSlackId(users, "U0BBBBBBB"), null);
    assert.equal(loginOfSlackId(users, "U0ZZZZZZZ"), null);
  });
});
