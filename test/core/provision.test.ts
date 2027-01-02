/**
 * 新しいリポジトリの一式（キュー・ラベル・Webhook）のあるべき形と差分。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LABEL_SPECS } from "../../src/flow/core/labels.ts";
import {
  type Current,
  type CurrentLabel,
  type CurrentWebhook,
  desiredSet,
  diffProvision,
  inputErrors,
  pendingCount,
  renderPlan,
  WEBHOOK_EVENTS,
} from "../../src/repository/core/provision.ts";
import { QUEUE_SUFFIXES, queueKind } from "../../src/repository/core/queues.ts";

const PREFIX = "example-worker";
const WORKER_URL = "https://example-worker.example.test";
const HOOK_URL = `${WORKER_URL}/github`;
const desired = desiredSet(PREFIX, WORKER_URL);

const allLabels = (): CurrentLabel[] =>
  LABEL_SPECS.map((l) => ({ name: l.name, color: l.color, description: l.description }));

const goodHook = (over: Partial<CurrentWebhook> = {}): CurrentWebhook => ({
  id: 11,
  url: HOOK_URL,
  contentType: "json",
  events: [...WEBHOOK_EVENTS],
  active: true,
  ...over,
});

const FULL: Current = {
  queues: desired.queues,
  labels: allLabels(),
  webhooks: [goodHook()],
};
const EMPTY: Current = { queues: [], labels: [], webhooks: [] };

describe("desiredSet", () => {
  it("キュー 4 つ・ラベル 24 個（流れの 7 つと拾い方の 15 個と 2 体で実装するかの 2 個）・Webhook 1 つ", () => {
    assert.equal(desired.queues.length, 4);
    assert.equal(desired.labels.length, 24);
    assert.deepEqual(
      desired.queues,
      QUEUE_SUFFIXES.map((s) => `${PREFIX}${s}`),
    );
    // 作るキューは、どれも受け手が見分けられる名前
    for (const q of desired.queues) assert.notEqual(queueKind(q), null, q);
    assert.deepEqual(
      new Set(desired.queues.map(queueKind)),
      new Set(["fire", "github-sync", "issue-label", "slack"]),
    );
  });

  it("Webhook は <Worker の URL>/github・json・8 つの出来事（URL の終わりの / は 1 つにまとめる）", () => {
    assert.deepEqual(desiredSet(PREFIX, `${WORKER_URL}/`).webhook, {
      url: HOOK_URL,
      contentType: "json",
      events: [
        "issues",
        "pull_request",
        "pull_request_review",
        "issue_comment",
        "check_run",
        "check_suite",
        "sub_issues",
        "issue_dependencies",
        "status",
      ],
    });
  });
});

describe("inputErrors", () => {
  it("正しい入力は誤りなし", () => {
    assert.deepEqual(inputErrors(PREFIX, WORKER_URL), []);
  });

  it("キューの名前の頭と URL の形が違えば誤り", () => {
    assert.equal(inputErrors("Bad_Prefix", WORKER_URL).length, 1);
    assert.equal(inputErrors("-x", WORKER_URL).length, 1);
    assert.equal(inputErrors("x".repeat(60), WORKER_URL).length, 1);
    assert.equal(inputErrors(PREFIX, "http://example.test").length, 1);
    assert.equal(inputErrors(PREFIX, "not a url").length, 1);
    assert.equal(inputErrors(PREFIX, `${WORKER_URL}?a=1`).length, 1);
  });
});

describe("diffProvision", () => {
  it("全部ない: 全部を作る", () => {
    const d = diffProvision(desired, EMPTY);
    assert.deepEqual(d.queues.create, desired.queues);
    assert.deepEqual(d.queues.ok, []);
    assert.deepEqual(
      d.labels.create.map((l) => l.name),
      LABEL_SPECS.map((l) => l.name),
    );
    assert.deepEqual(d.labels.fix, []);
    assert.equal(d.webhook.state, "create");
    assert.equal(pendingCount(d), 4 + 24 + 1);
  });

  it("全部ある: 作る・直すものはない", () => {
    const d = diffProvision(desired, FULL);
    assert.deepEqual(d.queues.create, []);
    assert.deepEqual(d.labels.create, []);
    assert.deepEqual(d.labels.fix, []);
    assert.deepEqual(d.webhook, { state: "ok", id: 11 });
    assert.equal(pendingCount(d), 0);
  });

  it("一部だけある: 無いものだけを作る（ほかのキュー・ラベル・Webhook は見ない）", () => {
    const d = diffProvision(desired, {
      queues: [`${PREFIX}-fire`, "other-worker-fire", `${PREFIX}-issue-label`, `${PREFIX}-slack`],
      labels: [...allLabels().slice(0, 3), { name: "bug", color: "d73a4a", description: null }],
      webhooks: [goodHook({ id: 5, url: "https://other.example.test/github" })],
    });
    assert.deepEqual(d.queues.create, [`${PREFIX}-github-sync`]);
    assert.deepEqual(d.queues.ok, [`${PREFIX}-fire`, `${PREFIX}-issue-label`, `${PREFIX}-slack`]);
    assert.deepEqual(
      d.labels.create.map((l) => l.name),
      LABEL_SPECS.slice(3).map((l) => l.name),
    );
    assert.deepEqual(
      d.labels.ok,
      LABEL_SPECS.slice(0, 3).map((l) => l.name),
    );
    assert.equal(d.webhook.state, "create");
  });

  it("ラベルの色や説明がずれている: 直す（色の大文字・小文字は同じとみなす）", () => {
    const labels = allLabels();
    labels[0] = { ...labels[0]!, color: "ffffff" };
    labels[1] = { ...labels[1]!, description: "古い説明" };
    labels[2] = { ...labels[2]!, color: labels[2]!.color.toUpperCase() };
    labels[3] = { ...labels[3]!, description: null };
    const d = diffProvision(desired, { ...FULL, labels });
    assert.deepEqual(
      d.labels.fix.map((f) => f.spec.name),
      [LABEL_SPECS[0]!.name, LABEL_SPECS[1]!.name, LABEL_SPECS[3]!.name],
    );
    assert.equal(d.labels.fix[0]!.current.color, "ffffff");
    assert.ok(d.labels.ok.includes(LABEL_SPECS[2]!.name));
    assert.deepEqual(d.labels.create, []);
    assert.equal(pendingCount(d), 3);
  });

  it("Webhook の出来事がずれている: ずれとして出す（作らない）", () => {
    const d = diffProvision(desired, {
      ...FULL,
      webhooks: [goodHook({ events: ["issues", "pull_request", "push"] })],
    });
    assert.equal(d.webhook.state, "drift");
    assert.ok(d.webhook.state === "drift");
    assert.equal(d.webhook.id, 11);
    assert.equal(d.webhook.problems.length, 2);
    assert.match(
      d.webhook.problems[0]!,
      /足りない出来事: pull_request_review・issue_comment・check_run・check_suite・sub_issues/u,
    );
    assert.match(d.webhook.problems[1]!, /余分な出来事: push/u);
    assert.equal(pendingCount(d), 0);
  });

  it("sub_issues を購読していない今の Webhook: 足りない出来事として出す", () => {
    const old = WEBHOOK_EVENTS.filter((e) => e !== "sub_issues");
    const d = diffProvision(desired, { ...FULL, webhooks: [goodHook({ events: old })] });
    assert.ok(d.webhook.state === "drift");
    assert.deepEqual(d.webhook.problems, ["足りない出来事: sub_issues"]);
  });

  it("Webhook の Content type・止まっている: ずれ。送り先の終わりの / は同じとみなす", () => {
    const d = diffProvision(desired, {
      ...FULL,
      webhooks: [goodHook({ url: `${HOOK_URL}/`, contentType: "form", active: false })],
    });
    assert.ok(d.webhook.state === "drift");
    assert.equal(d.webhook.problems.length, 2);
  });

  it("同じ送り先の Webhook が並ぶとき、合うものが 1 つあれば足りている", () => {
    const d = diffProvision(desired, {
      ...FULL,
      webhooks: [goodHook({ id: 1, events: ["issues"] }), goodHook({ id: 2 })],
    });
    assert.deepEqual(d.webhook, { state: "ok", id: 2 });
  });
});

describe("renderPlan", () => {
  it("dry-run では作らないと書き、--apply を案内する", () => {
    const text = renderPlan("example-owner/example-repo", diffProvision(desired, EMPTY), false);
    assert.match(text, /対象のリポジトリ: example-owner\/example-repo/u);
    assert.match(text, /作る（dry-run。作らない）: example-worker-fire/u);
    assert.match(text, /--apply/u);
    assert.match(text, /GITHUB_WEBHOOK_SECRET/u);
  });

  it("全部あるときは、作るものがないと書く", () => {
    const text = renderPlan("example-owner/example-repo", diffProvision(desired, FULL), true);
    assert.match(text, /作る・直すものはない。/u);
  });

  it("最後の行は件数。--apply の案内は dry-run のときだけ", () => {
    const diff = diffProvision(desired, { ...FULL, queues: [] });
    const lastLine = (apply: boolean) =>
      renderPlan("example-owner/example-repo", diff, apply).split("\n").at(-1);
    assert.equal(lastLine(true), "作る・直すもの: 4 件。");
    assert.equal(lastLine(false), "作る・直すもの: 4 件。作るときは --apply を付けて流す。");
  });

  it("Webhook のずれは、人が直すと書く", () => {
    const text = renderPlan(
      "example-owner/example-repo",
      diffProvision(desired, { ...FULL, webhooks: [goodHook({ events: ["issues"] })] }),
      false,
    );
    assert.match(text, /ずれている（直さない。人が GitHub の画面で直す）: id 11/u);
  });
});
