import assert from "node:assert/strict";
import { describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as pushReport from "../../.claude/hooks/push-report.mjs";
import { findingsComment } from "../../src/ingest/core/findings.ts";

const CLONE = "0b6f3c1e-8a55-4c8e-9d3a-2f1f6f0f7a11";
const AT = "2026-12-22T06:31:23.945Z";
const HEAD = "15abe61776fb7651148cdd48a2d766b6a0902377";

type Local = {
  kind: string;
  name: string;
  verdict: string;
  head: string;
  at: string;
  output: string;
  ms?: number;
};

const stop = (output: string, more: Partial<Local> = {}): Local => ({
  kind: "check",
  name: "lint",
  verdict: "stop",
  head: HEAD,
  at: AT,
  output,
  ...more,
});

/** 本物のフックが書く本文 */
const bodyOf = (...all: Local[]): string => pushReport.commentBody(all, pushReport.markerOf(CLONE));

const payload = (body: string, more: object = {}) => ({
  action: "edited",
  issue: { number: 874, pull_request: { url: "x" } },
  comment: { body, author_association: "OWNER", user: { login: "someone" } },
  ...more,
});

const read = (body: string) => findingsComment("issue_comment", payload(body))?.findings;

describe("手元の指摘のコメントを読む", () => {
  it("フックが書いた本文を、書いた順にそのまま読み戻す", () => {
    const review = stop("差し戻し\n- a.ts:1 — 漏れ", {
      kind: "review",
      name: "prereview",
      at: "2026-12-22T06:40:00.000Z",
    });
    const passed = { ...review, verdict: "pass", output: "合格" };
    assert.deepEqual(
      findingsComment("issue_comment", payload(bodyOf(stop("1 行め\n\n3 行め"), review, passed))),
      {
        pr: 874,
        clone: CLONE,
        login: "someone",
        trusted: true,
        times: [],
        activities: [],
        findings: [
          {
            kind: "check",
            name: "lint",
            verdict: "stop",
            head: "15abe61",
            at: Date.parse(AT),
            output: "1 行め\n\n3 行め",
          },
          {
            kind: "review",
            name: "prereview",
            verdict: "stop",
            head: "15abe61",
            at: Date.parse(review.at),
            output: "差し戻し\n- a.ts:1 — 漏れ",
          },
          {
            kind: "review",
            name: "prereview",
            verdict: "pass",
            head: "15abe61",
            at: Date.parse(review.at),
            output: "合格",
          },
        ],
      },
    );
  });

  it("中身に、囲み・別の 1 件の形・閉じのタグがあっても、1 件として読む", () => {
    const inner = `${bodyOf(stop("中の 1 件"))}\n</details>\n\`\`\`\`\nおわり`;
    const found = read(bodyOf(stop(inner), stop("次", { name: "typecheck" })));
    assert.deepEqual(
      found?.map((f) => f.name),
      ["lint", "typecheck"],
    );
    assert.ok(found?.[0]?.output.endsWith("おわり"));
  });

  it("検査にかかった時間を読む。突き返しの中身にある同じ形の行は数えない", () => {
    const time = stop("", { kind: "time", name: "format:check", verdict: "pass", ms: 12_340 });
    const body = bodyOf(stop(bodyOf(time)), time, { ...time, name: "lint", verdict: "stop" });
    const found = findingsComment("issue_comment", payload(body));
    const row = { head: "15abe61", at: Date.parse(AT), durationMs: 12_300 };
    assert.deepEqual(found?.times, [
      { name: "format:check", verdict: "pass", ...row },
      { name: "lint", verdict: "stop", ...row },
    ]);
    assert.equal(found?.findings.length, 1);
  });

  it("役とコマンドの種類は、一覧の語と形の合う ID の行だけを、囲みの外から読む", () => {
    const rows = (...lines: string[]) =>
      ["| 種別 | 語 | ID |", "| --- | --- | --- |", ...lines].join("\n");
    const known = [
      ...["review", "verify", "classify", "code", "other"].map((word) => ["agent", word]),
      ...["test", "check", "deps", "git", "other"].map((word) => ["bash", word]),
    ].map(([kind, word], i) => ({ kind, word, id: `toolu_0-${i}` }));
    const dropped = [
      "| agent | git | a1 |",
      "| bash | review | a2 |",
      "| shell | test | a3 |",
      "| agent | custom | a4 |",
      "| bash | constructor | a5 |",
      "| bash | test | /home/me/a |",
      "| bash | test | a b |",
      "| bash | test |  |",
      `| bash | test | ${"a".repeat(65)} |`,
      "| bash | test | a6 | pnpm test |",
      " | bash | test | a7 |",
    ];
    const body = [
      bodyOf(stop(rows("| agent | review | inside |"))),
      rows(...known.map((a) => `| ${a.kind} | ${a.word} | ${a.id} |`), ...dropped),
    ].join("\n\n");
    const found = findingsComment("issue_comment", payload(body));
    assert.deepEqual(found?.activities, known);
    assert.deepEqual(found?.times, []);
    assert.equal(found?.findings.length, 1);
  });

  it("フックが書いた役とコマンドの種類の表を、そのまま読み戻す", () => {
    const active = [
      { kind: "agent", word: "review", id: "a0b1c2d3e4f5a6b7c" },
      { kind: "agent", word: "other", id: "a-1" },
      { kind: "bash", word: "test", id: "toolu_01AbCd" },
      { kind: "bash", word: "deps", id: "toolu_02AbCd" },
    ];
    const time = stop("", { kind: "time", ms: 1_000 });
    const body = pushReport.commentBody([stop("a"), time], pushReport.markerOf(CLONE), active);
    const found = findingsComment("issue_comment", payload(body));
    assert.deepEqual(found?.activities, active);
    assert.equal(found?.findings.length, 1);
    assert.equal(found?.times.length, 1);
  });

  it("CRLF の本文も読む", () => {
    assert.equal(read(bodyOf(stop("a\nb")).replaceAll("\n", "\r\n"))?.[0]?.output, "a\nb");
  });

  it("囲みが閉じていない・時刻が読めない 1 件は飛ばす", () => {
    assert.deepEqual(read(bodyOf(stop("a")).replace("a\n```", "a\n")), []);
    assert.deepEqual(read(bodyOf(stop("a")).replace(AT, "2026-99-99")), []);
  });

  it("記録のコメントでないものは読まない", () => {
    const body = bodyOf(stop("a"));
    assert.equal(findingsComment("pull_request_review", payload(body)), null);
    assert.equal(findingsComment("issue_comment", payload(body, { action: "deleted" })), null);
    assert.equal(findingsComment("issue_comment", payload(body, { issue: { number: 1 } })), null);
    assert.equal(findingsComment("issue_comment", payload(`> ${body}`)), null);
    assert.equal(findingsComment("issue_comment", payload("ふつうのコメント")), null);
    assert.equal(findingsComment("issue_comment", null), null);
  });

  it("OWNER・MEMBER・COLLABORATOR のほかは、author_association だけでは信じない", () => {
    const by = (association: string | null) =>
      findingsComment(
        "issue_comment",
        payload("", {
          comment: {
            body: bodyOf(stop("a")),
            author_association: association,
            user: { login: "x" },
          },
        }),
      )?.trusted;
    assert.deepEqual(["MEMBER", "COLLABORATOR", "CONTRIBUTOR", "NONE", null].map(by), [
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});
