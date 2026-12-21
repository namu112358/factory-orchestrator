import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FLOW } from "../../src/flow/core/flow.ts";
import {
  isMainCiRequest,
  MAIN_CI_LABEL,
  mainCiIssues,
  mainCiMarker,
  markedSha,
} from "../../src/github/core/main-ci-request.ts";
import { readBranchCi } from "../../src/github/core/observe.ts";
import { decideMainCi, type MainCiInput } from "../../src/reconcile/core/main-ci.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const NOW = Date.UTC(2026, 11, 18, 19, 0, 0);

const run = (
  name: string,
  conclusion: string | null,
  startedAt: string,
  extra: Record<string, unknown> = {},
) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  head_sha: SHA,
  started_at: startedAt,
  details_url: `https://example.test/${name}/${startedAt}`,
  html_url: `https://github.test/${name}`,
  ...extra,
});

const input = (over: Partial<MainCiInput>): MainCiInput => ({
  branch: "main",
  sha: SHA,
  state: "failure",
  failed: [{ name: "check", url: "https://example.test/check" }],
  open: [],
  ...over,
});

describe("土台のブランチの CI を読む（readBranchCi）", () => {
  it("CI のチェックだけを読み、ほかのチェックの失敗は無視する", () => {
    const json = {
      check_runs: [
        run("check", "success", "2026-12-18T10:00:00Z"),
        run("Pullfrog", "failure", "2026-12-18T10:00:00Z"),
        run("Trunk Merge Queue (main)", "failure", "2026-12-18T10:00:00Z"),
      ],
    };
    assert.deepEqual(readBranchCi(json), { sha: SHA, state: "success", failed: [] });
  });

  it("同じ名前の流し直しは、いちばん新しく始まったものを読む", () => {
    const passedAgain = {
      check_runs: [
        run("check", "failure", "2026-12-18T10:00:00Z"),
        run("check", "success", "2026-12-18T11:00:00Z"),
      ],
    };
    assert.equal(readBranchCi(passedAgain).state, "success");
    const failedAgain = {
      check_runs: [
        run("check", "success", "2026-12-18T10:00:00Z"),
        run("check", "timed_out", "2026-12-18T11:00:00Z"),
      ],
    };
    assert.deepEqual(readBranchCi(failedAgain), {
      sha: SHA,
      state: "failure",
      failed: [{ name: "check", url: "https://example.test/check/2026-12-18T11:00:00Z" }],
    });
  });

  it("落ちたチェックの URL は details_url、無ければ html_url。走っているものがあっても落ちたものがあれば failure", () => {
    const json = {
      check_runs: [
        run("pr-title", "failure", "2026-12-18T10:00:00Z", { details_url: null }),
        run("check", null, "2026-12-18T10:00:00Z"),
      ],
    };
    assert.deepEqual(readBranchCi(json), {
      sha: SHA,
      state: "failure",
      failed: [{ name: "pr-title", url: "https://github.test/pr-title" }],
    });
  });

  it("CI のチェックが無ければ none、走っていれば pending", () => {
    assert.deepEqual(readBranchCi({ check_runs: [] }), { sha: null, state: "none", failed: [] });
    assert.deepEqual(readBranchCi({ message: "Not Found" }), {
      sha: null,
      state: "none",
      failed: [],
    });
    assert.equal(
      readBranchCi({ check_runs: [run("check", null, "2026-12-18T10:00:00Z")] }).state,
      "pending",
    );
  });
});

describe("係が作った開いている Issue（mainCiIssues）", () => {
  const row = (number: number, body: string | null, labels: string[], extra = {}) => ({
    number,
    body,
    labels: labels.map((name) => ({ name })),
    ...extra,
  });

  it("本文の印と priority:p1 の両方がある Issue だけ。印だけ・ラベルだけ・PR は数えない", () => {
    const marked = `${mainCiMarker(SHA)}\n\n本文`;
    const json = [
      row(1, marked, [MAIN_CI_LABEL]),
      row(2, marked, []),
      row(3, "人が書いた本文", [MAIN_CI_LABEL]),
      row(4, marked, [MAIN_CI_LABEL], { pull_request: {} }),
      row(5, `前置き\n${mainCiMarker(SHA)}`, [MAIN_CI_LABEL]),
      row(6, `${mainCiMarker(OTHER)}\r\n本文`, ["bug", MAIN_CI_LABEL]),
      row(7, null, [MAIN_CI_LABEL]),
      "x",
    ];
    assert.deepEqual(mainCiIssues(json), [1, 5, 6]);
    assert.deepEqual(mainCiIssues({ message: "Not Found" }), []);
  });

  it("リファインメントが本文を書き直し、印が末尾の「元の本文」に移っても読む（2026-12-21 の #695〜#701 の重複）", () => {
    const original = decideMainCi(input({}), NOW);
    assert.equal(original.kind, "create");
    if (original.kind !== "create") return;
    const refined = [
      "## 目的",
      "",
      "`main` の CI を通す。",
      "",
      "<details>",
      "<summary>元の本文</summary>",
      "",
      original.body,
      "",
      "</details>",
    ].join("\r\n");
    assert.equal(markedSha(refined), SHA);
    assert.deepEqual(mainCiIssues([row(9, refined, [MAIN_CI_LABEL])]), [9]);
  });

  it("印は 40 桁か 64 桁の SHA だけ。コードの囲みの中の印（人が写したもの）は読まない", () => {
    assert.equal(markedSha(mainCiMarker(SHA)), SHA);
    assert.equal(markedSha("<!-- routines-metrics:main-ci sha=abc -->"), null);
    assert.equal(markedSha(`\`${mainCiMarker(SHA)}\``), null);
    assert.equal(markedSha(null), null);
    assert.equal(markedSha(["```md", mainCiMarker(SHA), "```"].join("\n")), null);
    assert.equal(markedSha(["~~~", mainCiMarker(SHA), "~~~"].join("\n")), null);
    assert.equal(
      markedSha(["```", mainCiMarker(OTHER), "```", "", mainCiMarker(SHA)].join("\n")),
      SHA,
      "囲みの後の印は読む",
    );
  });

  it("印のラベルは flow.json の優先度の札にある（人だけが付ける priority:p0 ではない）", () => {
    const spec = FLOW.triage.find((t) => t.name === MAIN_CI_LABEL);
    assert.equal(spec?.kind, "priority");
    assert.equal(spec?.rank, 1);
  });
});

describe("土台のブランチの CI の判定（decideMainCi）", () => {
  it("落ちていて、係が作った開いている Issue が無ければ作る。題・本文に SHA・落ちたチェック・実行の URL・印を書く", () => {
    const decision = decideMainCi(
      input({
        failed: [
          { name: "check", url: "https://example.test/check" },
          { name: "pr-title", url: null },
        ],
      }),
      NOW,
    );
    assert.equal(decision.kind, "create");
    if (decision.kind !== "create") return;
    assert.equal(decision.sha, SHA);
    assert.equal(decision.title, "fix: main の CI が落ちている（aaaaaaa）");
    assert.equal(markedSha(decision.body), SHA);
    assert.ok(decision.body.includes(`（${SHA}）`));
    assert.match(decision.body, /- `check`: https:\/\/example\.test\/check/u);
    assert.match(decision.body, /- `pr-title`: （実行の URL がありません）/u);
    assert.match(decision.body, /2026-12-18T19:00:00\.000Z/u);
    assert.ok(isMainCiRequest({ ...decision, kind: "main-ci-issue", action: "create" }));
  });

  it("落ちていても、係が作った開いている Issue がもうあれば何もしない（頭の commit が変わっても 1 つにまとめる）", () => {
    assert.deepEqual(decideMainCi(input({ open: [41], sha: OTHER }), NOW), { kind: "none" });
  });

  it("通ったら、係が作った開いている Issue をすべて閉じる。無ければ何もしない", () => {
    assert.deepEqual(decideMainCi(input({ state: "success", failed: [], open: [41, 52] }), NOW), {
      kind: "close",
      issues: [41, 52],
    });
    assert.deepEqual(decideMainCi(input({ state: "success", failed: [] }), NOW), { kind: "none" });
  });

  it("pending・none・cancelled・action_required は、開いている Issue があっても無くても何もしない", () => {
    for (const state of ["pending", "none", "cancelled", "action_required"] as const) {
      for (const open of [[], [41]]) {
        assert.deepEqual(decideMainCi(input({ state, failed: [], open }), NOW), { kind: "none" });
      }
    }
  });

  it("頭の commit の SHA が分からなければ作らない（印を書けない）", () => {
    assert.deepEqual(decideMainCi(input({ sha: null }), NOW), { kind: "none" });
  });
});

describe("キューに積む頼み（isMainCiRequest）", () => {
  it("作る・閉じるの形だけを受ける", () => {
    assert.ok(isMainCiRequest({ kind: "main-ci-issue", action: "close", issue: 3 }));
    assert.ok(!isMainCiRequest({ kind: "main-ci-issue", action: "close", issue: 0 }));
    assert.ok(
      !isMainCiRequest({
        kind: "main-ci-issue",
        action: "create",
        sha: "abc",
        title: "t",
        body: "b",
      }),
    );
    assert.ok(!isMainCiRequest({ kind: "status", issue: 3, name: "Todo" }));
  });
});
