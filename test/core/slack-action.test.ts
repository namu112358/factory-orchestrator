/** 「答えた・続ける」のボタンの判定（署名・ボタン・押しの読み方）。秘密の値・ID はすべて作り物 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";

import { HUMAN_REASONS } from "../../src/flow/core/types.ts";
import {
  actionKey,
  CONSULT_ACTION_ID,
  CONTINUE_ACTION_ID,
  continuePress,
  continueValue,
  isSlackContinue,
  loginOfSlackId,
  parseConsultValue,
  parseContinueValue,
  releaseKindOf,
  slackContinue,
  verifySlackSignature,
  type ActionButton,
  type DmInput,
} from "../../src/slack/core/slack-action.ts";
import { dmBlocks, parseSlackUsers } from "../../src/slack/core/slack.ts";

const SECRET = "test-slack-signing-secret";
const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const BODY = "payload=%7B%7D";

const sign = (body: string, timestamp: string, secret = SECRET) =>
  `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

const hmac = (secret: string, message: string) =>
  Promise.resolve(createHmac("sha256", secret).update(message).digest("hex"));

const verify = (over: Partial<Parameters<typeof verifySlackSignature>[0]> = {}) =>
  verifySlackSignature({
    hmac,
    secret: SECRET,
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

describe("releaseKindOf（外すと続く待ちの種類）", () => {
  it("答え待ちは needs:answer・助けが要るほうは needs:help。外して続かない理由は null", () => {
    assert.equal(releaseKindOf("answer"), "answer");
    for (const r of ["help", "expired", "fire", "pr-closed", "reopened", "pr-merged"] as const) {
      assert.equal(releaseKindOf(r), "help", r);
    }
    for (const r of ["approval", "approve", "interactive", "missing", "other"] as const) {
      assert.equal(releaseKindOf(r), null, r);
    }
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

const continueButtons = (input: DmInput) =>
  dmBlocks(input).flatMap((b) =>
    b.type === "actions"
      ? b.elements.filter(
          (e): e is ActionButton => "action_id" in e && e.action_id === CONTINUE_ACTION_ID,
        )
      : [],
  );

describe("dmBlocks の「答えた・続ける」のボタン", () => {
  it("人の番の DM と再通知には、Issue・入りの id・待ちの種類を value に入れたボタンがある", () => {
    for (const remind of [false, true]) {
      const [button, ...rest] = continueButtons({ ...base, remind });
      assert.equal(rest.length, 0);
      assert.equal(button?.action_id, CONTINUE_ACTION_ID);
      assert.equal(button?.text.text, "答えた・続ける");
      assert.deepEqual(parseContinueValue(button?.value ?? ""), {
        issue: 12,
        entry: "e-12",
        wait: "help",
      });
    }
    const answer = continueButtons({ ...base, reason: "answer" });
    assert.equal(parseContinueValue(answer[0]?.value ?? "")?.wait, "answer");
  });

  it("Approve 待ちの DM・外して続かない理由・入りの id が無いときはボタンが無い", () => {
    assert.deepEqual(continueButtons({ ...base, reason: "approval", pr: 34 }), []);
    assert.deepEqual(continueButtons({ ...base, reason: "approval", remind: true }), []);
    assert.deepEqual(continueButtons({ ...base, reason: "interactive" }), []);
    const { entry: _entry, ...noEntry } = base;
    assert.deepEqual(continueButtons(noEntry), []);
  });

  it("value は Slack の上限（2000 字）に収まる", () => {
    for (const reason of HUMAN_REASONS) {
      for (const b of continueButtons({ ...base, reason, entry: "x".repeat(200) })) {
        assert.ok(b.value.length <= 2000);
      }
    }
    assert.equal(parseContinueValue(continueValue({ ...value, entry: "x".repeat(201) })), null);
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

  it("value は Slack の上限（2000 字）に収まり、長すぎる入りの id は読まない", () => {
    const [button] = consultButtons({ ...base, reason: "answer", entry: "x".repeat(200) });
    assert.ok((button?.value.length ?? Infinity) <= 2000);
    assert.equal(parseConsultValue(JSON.stringify({ issue: 12, entry: "x".repeat(201) })), null);
  });
});

const value = { issue: 12, entry: "e-12", wait: "help" } as const;

const payload = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "block_actions",
    user: { id: "U0AAAAAAA" },
    actions: [{ action_id: CONTINUE_ACTION_ID, value: continueValue(value) }],
    response_url: "https://hooks.slack.com/actions/T0/1/abc",
    channel: { id: "D0AAAAAAA" },
    container: { message_ts: "1.000100" },
    ...over,
  });

describe("continuePress（押しの読み方）", () => {
  it("このボタンの押しを読み、積む件に直す（押しの鍵は入りの id と待ちの種類）", () => {
    const press = continuePress(payload());
    assert.deepEqual(press, {
      user: "U0AAAAAAA",
      value,
      responseUrl: "https://hooks.slack.com/actions/T0/1/abc",
      channel: "D0AAAAAAA",
      ts: "1.000100",
    });
    assert.ok(press);
    const item = slackContinue(press);
    assert.equal(item.key, actionKey(value));
    assert.equal(item.key, "e-12:help");
    assert.ok(isSlackContinue(item));
  });

  it("別の種類・別のボタン・読めない value・JSON でないものは null", () => {
    assert.equal(continuePress(null), null);
    assert.equal(continuePress("{"), null);
    assert.equal(continuePress(payload({ type: "view_submission" })), null);
    assert.equal(continuePress(payload({ actions: [{ action_id: "other", value: "x" }] })), null);
    assert.equal(
      continuePress(payload({ actions: [{ action_id: CONTINUE_ACTION_ID, value: "{}" }] })),
      null,
    );
  });

  it("Slack の外の response_url は受けない", () => {
    assert.equal(continuePress(payload({ response_url: "https://evil.example/x" })), null);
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
