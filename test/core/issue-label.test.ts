/**
 * 作られた Issue の見立てのラベルを Claude API に選ばせるときの、問いと答えの読み方（src/dispatch/core/issue-label.ts）
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { claudeErrorCode, isSpendLimit } from "../../src/dispatch/core/claude-keys.ts";
import {
  claudeFailure,
  hasEveryKind,
  isFinished,
  issueAuthorOf,
  ISSUE_LABEL_MAX_ATTEMPTS,
  LABEL_ANSWER_SCHEMA,
  labelAnswer,
  labelList,
  labelQuestion,
  labelRetryDelay,
  labelRoutineGuide,
  labelSettings,
  labelsToAdd,
  openIssueOf,
  storedAnswer,
} from "../../src/dispatch/core/issue-label.ts";
import { ASSESSABLE } from "../../src/flow/core/assessment.ts";
import { childMarker } from "../../src/flow/core/split.ts";
import { issueLabelRequestOf } from "../../src/github/core/issue-label-request.ts";

const read = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const CHOSEN = { risk: "risk:minor", effort: "effort:low", priority: "priority:p2" } as const;

describe("issueLabelRequestOf（受け口が積む頼み）", () => {
  it("Issue が作られたときだけ、番号を積む", () => {
    const payload = { action: "opened", issue: { number: 7, title: "題" } };
    assert.deepEqual(issueLabelRequestOf("issues", payload), { kind: "issue-label", issue: 7 });
    assert.equal(issueLabelRequestOf("issues", { ...payload, action: "edited" }), null);
    assert.equal(issueLabelRequestOf("pull_request", payload), null);
    assert.equal(issueLabelRequestOf("issues", { action: "opened" }), null);
  });

  it("分割で作った子は積まない。印を途中で引いただけの Issue は積む", () => {
    const opened = (body: string | null) =>
      issueLabelRequestOf("issues", { action: "opened", issue: { number: 7, body } });
    const mark = childMarker(3, "plan-1", "a");
    assert.equal(opened(`${mark}\n#3 を分けた Issue です。`), null);
    for (const body of [`> ${mark}`, "", null]) {
      assert.deepEqual(opened(body), { kind: "issue-label", issue: 7 });
    }
  });
});

describe("labelSettings（設定の読み方）", () => {
  it("何も置いていなければ、付けずに記録だけ・既定のモデル", () => {
    assert.deepEqual(labelSettings({}), {
      write: false,
      model: "claude-sonnet-5-6",
    });
  });

  it("置いた値を読む。読めないモデルは既定に倒す", () => {
    const set = { ISSUE_LABEL_WRITE: "true", ISSUE_LABEL_MODEL: "claude-haiku-5-5" };
    assert.deepEqual(labelSettings(set), {
      write: true,
      model: "claude-haiku-5-5",
    });
    assert.deepEqual(labelSettings({ ISSUE_LABEL_MODEL: "https://x" }), {
      write: false,
      model: "claude-sonnet-5-6",
    });
  });
});

describe("openIssueOf（GitHub の Issue の答え）", () => {
  const issue = { state: "open", title: "題", body: null, labels: [{ name: "type:epic" }] };
  it("開いている Issue だけを読む（閉じた Issue・PR・形の違う答えは null）", () => {
    assert.deepEqual(openIssueOf(issue), { title: "題", body: "", labels: ["type:epic"] });
    assert.equal(openIssueOf({ ...issue, state: "closed" }), null);
    assert.equal(openIssueOf({ ...issue, pull_request: { url: "x" } }), null);
    assert.equal(openIssueOf(null), null);
  });
});

describe("labelsToAdd（付けるもの）", () => {
  it("その種類のラベルが 1 つでもあれば、違う値でも変えない（人だけが付ける p0 も）", () => {
    assert.deepEqual(labelsToAdd(CHOSEN, []), ["risk:minor", "effort:low", "priority:p2"]);
    assert.deepEqual(labelsToAdd(CHOSEN, ["priority:p0", "risk:critical"]), ["effort:low"]);
    assert.equal(hasEveryKind(["priority:p0", "risk:critical"]), false);
    assert.equal(hasEveryKind(["priority:p0", "risk:critical", "effort:huge"]), true);
  });
});

describe("問いと答え", () => {
  it("答えの形は、一覧の値だけを許し、人だけが付ける p0 を選ばせない", () => {
    const text = JSON.stringify(LABEL_ANSWER_SCHEMA);
    for (const names of Object.values(ASSESSABLE)) {
      for (const name of names) assert.ok(text.includes(name), name);
    }
    assert.ok(!text.includes("priority:p0"));
  });

  it("一覧の外の値・欠けた値・JSON でない答えは使わない", () => {
    assert.deepEqual(labelAnswer(JSON.stringify(CHOSEN)), CHOSEN);
    assert.equal(labelAnswer(JSON.stringify({ ...CHOSEN, priority: "priority:p0" })), null);
    assert.equal(labelAnswer(JSON.stringify({ risk: "risk:minor" })), null);
    assert.equal(labelAnswer("危険度は低いです"), null);
  });

  it("記録に残した形から読み戻せる", () => {
    assert.deepEqual(storedAnswer(labelList(CHOSEN)), CHOSEN);
    assert.equal(storedAnswer(""), null);
  });

  it("長い本文は切り、切ったことを伝える", () => {
    const long = JSON.parse(labelQuestion({ title: "題", body: "あ".repeat(50_000), labels: [] }));
    assert.equal(long.body.length, 40_000);
    assert.equal(long.truncated, true);
    assert.equal(
      JSON.parse(labelQuestion({ title: "", body: "短い", labels: [] })).truncated,
      false,
    );
  });
});

describe("判定用の Routine に頼むとき", () => {
  it("信頼するのは持ち主と bot だけで、内の人に見えても権限を聞く。読めなければ信頼しない", () => {
    const by = (association: string, type = "User") =>
      issueAuthorOf({ user: { login: "dev", type }, author_association: association });
    assert.equal(by("OWNER").trusted, true);
    assert.equal(by("NONE", "Bot").trusted, true);
    for (const association of ["MEMBER", "COLLABORATOR", "CONTRIBUTOR", "NONE"])
      assert.deepEqual(by(association), { trusted: false, login: "dev" });
    assert.deepEqual(issueAuthorOf({ user: null }), { trusted: false, login: null });
    assert.deepEqual(issueAuthorOf(null), { trusted: false, login: null });
  });

  it("手順に、基準と、選べる値の全部がある。priority:p0 は選ばせない", () => {
    const guide = labelRoutineGuide("基準の文");
    assert.match(guide, /<criteria>\n基準の文\n<\/criteria>/u);
    for (const name of Object.values(ASSESSABLE).flat()) assert.ok(guide.includes(name), name);
    assert.ok(!guide.includes("priority:p0"));
  });
});

describe("失敗の扱い", () => {
  it("月の上限の文は、始まりだけで見分け、途中にあるだけなら使わない。符号があれば符号を使う", () => {
    const text = "You have reached your specified API usage limits.";
    assert.equal(isSpendLimit(claudeErrorCode(null, text)), true);
    assert.equal(isSpendLimit(claudeErrorCode(null, `messages.0: ${text}`)), false);
    assert.equal(claudeErrorCode("other_code", text), "other_code");
  });

  it("届かない・上限・サーバーの誤りは受け直し、ほかは終える", () => {
    for (const status of [null, 408, 409, 429, 500, 529]) {
      assert.equal(claudeFailure({ status, code: null }), "retry", String(status));
    }
    assert.equal(claudeFailure({ status: 401, code: null }), "bad-key");
    assert.equal(claudeFailure({ status: 403, code: null }), "bad-key");
    assert.equal(claudeFailure({ status: 402, code: null }), "billing");
    assert.equal(claudeFailure({ status: 400, code: null }), "rejected");
    assert.equal(
      claudeFailure({ status: 429, code: "enforced_spend_limit_reached" }),
      "spend-limit",
      "月の上限は、待っても通らない",
    );
    assert.deepEqual(
      ["calling", "retry", "waiting", "chosen", "written", "no-key", "paused"].map(isFinished),
      [false, false, false, false, true, true, true],
    );
  });

  it("間は回数で延び、Retry-After が長ければ合わせる。キューの上限（24 時間）は超えない", () => {
    assert.equal(labelRetryDelay(2), 120);
    assert.equal(labelRetryDelay(1, 900), 900);
    assert.equal(labelRetryDelay(1, 10 ** 9), 86_400);
  });

  it("受け直しの上限は、wrangler.jsonc のキューの max_retries と同じ", () => {
    const match = /"queue": "routines-metrics-issue-label", "max_retries": (\d+)/u.exec(
      read("wrangler.jsonc"),
    );
    assert.equal(Number(match?.[1]), ISSUE_LABEL_MAX_ATTEMPTS);
  });
});
