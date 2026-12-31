import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEPLOY_ISSUE_LABEL, deployIssues } from "../../src/github/core/deploy-issue-request.ts";
import { mainCiIssues } from "../../src/github/core/main-ci-request.ts";
import { deployIssueRequest } from "../../src/reconcile/core/deploy-issue.ts";
import { decideMainCi } from "../../src/reconcile/core/main-ci.ts";
import type { DeployNotice } from "../../src/slack/core/deploy-notice.ts";

const NOW = "b".repeat(40);
const BEFORE = "a".repeat(40);
const SITE = "https://github.com/namu112358/factory-orchestrator";

const notice = (sha: string | null): DeployNotice => ({
  kind: "deploy",
  id: "deploy:v2:1",
  sha,
  deployedAt: Date.UTC(2031, 0, 10, 2, 30),
  baselineDays: 7,
  worsened: [
    { check: "label", before: { total: 25, bad: 0 }, after: { total: 3, bad: 3 } },
    { check: "inbox", before: { total: 1, bad: 1 }, after: { total: 4, bad: 4 } },
  ],
});

describe("配った後の見張りの Issue の題と本文", () => {
  it("悪くなった種類と件数・2 つの版の commit・点 2 つの差分・戻し方を書く", () => {
    const { title, body } = deployIssueRequest(notice(NOW), BEFORE);
    assert.equal(title, "fix: 配った後に失敗が増えている（bbbbbbb）");
    const lines = body.split("\n");
    for (const line of [
      "- GitHub への書き込み（ラベル）: 3 件のうち 3 件が失敗（配る前の 7 日は 25 件のうち 0 件）",
      "- オーケストレーターにすぐ渡せなかった出来事: 4 件（配る前の 7 日は 1 件）",
      `- 今の版の commit: ${NOW}`,
      `- 前の版の commit: ${BEFORE}`,
      `- 差分: ${SITE}/compare/${BEFORE}..${NOW}`,
    ]) {
      assert.ok(lines.includes(line), line);
    }
    assert.match(body, /2031-01-10T02:30:00\.000Z/u);
    assert.match(body, /障害なら、戻さずに待ちます/u);
    assert.ok(body.includes(`${SITE}/blob/main/docs/runbooks/deploy.md#戻す`));
  });

  it("どちらかの commit が分からなければ、そう書いて差分のリンクを出さない", () => {
    const unknownNow = deployIssueRequest(notice(null), BEFORE);
    assert.equal(unknownNow.title, "fix: 配った後に失敗が増えている");
    assert.match(unknownNow.body, /今の版の commit: 分からない/u);
    const unknownBefore = deployIssueRequest(notice(NOW), null);
    assert.match(unknownBefore.body, /前の版の commit: 分からない/u);
    for (const { body } of [unknownNow, unknownBefore]) assert.doesNotMatch(body, /\/compare\//u);
  });

  it("2 つの commit が同じなら、値だけを変えた配布と書き、差分のリンクを出さない", () => {
    const { body } = deployIssueRequest(notice(NOW), NOW);
    assert.match(body, /値だけを変えた配布/u);
    assert.doesNotMatch(body, /\/compare\//u);
  });

  it("受け手が見張りの Issue と見分け、土台の CI が通っても閉じない", () => {
    const { body } = deployIssueRequest(notice(NOW), BEFORE);
    const json = [{ number: 7, body, labels: [{ name: DEPLOY_ISSUE_LABEL }] }];
    assert.deepEqual(deployIssues(json), [7]);
    const open = mainCiIssues(json);
    const passed = { branch: "main", sha: NOW, state: "success", failed: [], open } as const;
    assert.deepEqual(decideMainCi(passed, 0), { kind: "none" });
  });
});
