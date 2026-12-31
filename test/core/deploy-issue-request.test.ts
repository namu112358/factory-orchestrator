import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FLOW } from "../../src/flow/core/flow.ts";
import {
  DEPLOY_ISSUE_LABEL,
  DEPLOY_ISSUE_MARKER,
  deployIssues,
  isDeployIssueRequest,
} from "../../src/github/core/deploy-issue-request.ts";
import {
  isMainCiRequest,
  MAIN_CI_LABEL,
  mainCiIssues,
  mainCiMarker,
} from "../../src/github/core/main-ci-request.ts";

const row = (number: number, body: string | null, labels: string[], extra = {}) => ({
  number,
  body,
  labels: labels.map((name) => ({ name })),
  ...extra,
});

describe("配った後の見張りの開いている Issue（deployIssues）", () => {
  const marked = `${DEPLOY_ISSUE_MARKER}\n\n本文`;

  it("印と、priority: のどれかのラベルの両方がある Issue だけ。印だけ・ラベルだけ・PR は数えない", () => {
    const json = [
      row(1, marked, [DEPLOY_ISSUE_LABEL]),
      row(2, marked, ["bug", "priority:p2"]),
      row(3, marked, ["bug", "risk:minor"]),
      row(4, marked, []),
      row(5, "人が書いた本文", [DEPLOY_ISSUE_LABEL]),
      row(6, marked, [DEPLOY_ISSUE_LABEL], { pull_request: {} }),
      row(7, null, [DEPLOY_ISSUE_LABEL]),
      row(8, marked, [], { labels: [{ name: null }] }),
    ];
    assert.deepEqual(deployIssues(json), [1, 2]);
    assert.deepEqual(deployIssues({ message: "Not Found" }), []);
  });

  it("印が末尾の「元の本文」に移っても読む。コードの囲みの中と、行の途中の印は読まない", () => {
    const labels = [DEPLOY_ISSUE_LABEL];
    const json = [
      row(1, `## 目的\r\n\r\n<details>\r\n${DEPLOY_ISSUE_MARKER}\r\n</details>`, labels),
      row(2, `\`\`\`\n${DEPLOY_ISSUE_MARKER}\n\`\`\``, labels),
      row(3, `印は ${DEPLOY_ISSUE_MARKER} です`, labels),
    ];
    assert.deepEqual(deployIssues(json), [1]);
  });

  it("土台の CI の Issue とは、互いに取り違えない（CI が通ったときに、見張りの Issue を閉じないため）", () => {
    const json = [
      row(1, marked, [MAIN_CI_LABEL]),
      row(2, mainCiMarker("a".repeat(40)), [DEPLOY_ISSUE_LABEL]),
      row(3, mainCiMarker("a".repeat(40)), ["priority:p2"]),
    ];
    assert.deepEqual(mainCiIssues(json), [2], "土台の CI のほうは priority:p1 だけ");
    assert.deepEqual(deployIssues(json), [1]);
  });

  it("作るときのラベルは flow.json の優先度の札にある（人だけが付ける priority:p0 ではない）", () => {
    const spec = FLOW.triage.find((t) => t.name === DEPLOY_ISSUE_LABEL);
    assert.equal(spec?.kind, "priority");
    assert.equal(spec?.rank, 1);
  });
});

describe("キューに積む頼み（isDeployIssueRequest）", () => {
  it("題と本文のある作る頼みだけを受け、土台の CI の頼みとは重ならない", () => {
    const request = { kind: "deploy-issue", title: "題", body: "本文" };
    assert.ok(isDeployIssueRequest(request));
    assert.ok(!isMainCiRequest(request));
    assert.ok(!isDeployIssueRequest({ ...request, title: "" }));
    assert.ok(!isDeployIssueRequest({ ...request, body: undefined }));
    assert.ok(!isDeployIssueRequest({ ...request, kind: "main-ci-issue", action: "create" }));
  });
});
