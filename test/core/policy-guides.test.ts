/** 手順書（docs/jobs/）に書いた方針の案と行の形が、読む側のコードで読めること。ずれると、承認しても効かないか、案が黙って捨てられる */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { policyComment } from "../../src/dispatch/core/policy-comment.ts";
import { approvalReason, policyOf } from "../../src/flow/core/change-class.ts";
import { proposalText } from "../../src/ingest/core/proposals.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("方針の案の形（docs/jobs/refine.md）", () => {
  const MARK = "<!-- routines-metrics:policy-proposal issue=";

  it("番号を埋めれば案と読まれ、docs/design/console.md の形と見出しが同じ", () => {
    const templateIn = (path: string) => {
      const block = read(path)
        .split("```markdown\n")
        .find((part) => part.startsWith(MARK));
      assert.ok(block, path);
      return block.split("\n```")[0]!;
    };
    const template = templateIn("docs/jobs/refine.md");
    assert.equal(proposalText(template, 7), null, "番号を埋めていないひな形");
    assert.notEqual(proposalText(template.replace("<Issue の番号>", "7"), 7), null);
    const headings = (text: string) => text.match(/^#+ .+$/gmu);
    assert.deepEqual(headings(template), headings(templateIn("docs/design/console.md")));
  });
});

describe("方針の行の形", () => {
  const body = (line: string) => `区分: 守りを弱める — a\n${line}`;
  /** 手順書の、頼みの文と返事の形にある方針の行。選ばせる書き方は、両方に開く */
  const linesIn = (path: string) =>
    [...read(path).matchAll(/方針: <承認の ID> [^\n`]+/gu)]
      .flatMap(([line]) =>
        ["範囲内", "範囲外"].map((answer) => line.replace("<範囲内か範囲外>", answer)),
      )
      .map((line) => line.replace("<承認の ID>", ID));

  for (const path of [
    "docs/jobs/classify.md",
    "docs/jobs/prereview.md",
    ".claude/agents/factory-prereview.md",
  ]) {
    it(`${path}: 「範囲内」の行は方針の ID と読まれ、「範囲外」の行は待たせる`, () => {
      const lines = linesIn(path);
      const inside = lines.filter((line) => line.includes("範囲内"));
      const outside = lines.filter((line) => line.includes("範囲外"));
      assert.ok(inside.length > 0 && outside.length > 0);
      for (const line of inside) assert.equal(policyOf(body(line), [], "hotl"), ID, line);
      for (const line of outside) {
        assert.equal(policyOf(body(line), [], "hotl"), undefined, line);
        const now = body(inside[0]!);
        assert.equal(policyOf(now, [body(line)], "hotl"), undefined, `前の版: ${line}`);
      }
    });
  }

  it("classify.md の探し方は、bot が書く承認のコメントに当たる", () => {
    const prefix = /startswith\("([^"]+)"\)/u.exec(read("docs/jobs/classify.md"))?.[1];
    assert.ok(prefix);
    const comment = policyComment({
      id: ID,
      issue: 7,
      text: "文",
      approved_by: "lead",
      approved_at: 0,
      expires_at: 1,
    });
    assert.ok(comment.startsWith(`${prefix}${ID} -->`));
  });
});

describe("型の確かめ方（docs/jobs/classify.md）", () => {
  const guide = read("docs/jobs/classify.md");
  const picked = /区分: \(([^)]+)\) —/u.exec(guide)?.[1]?.split("|") ?? [];

  it("手順が選ぶ区分は、自律型では待たせず、慎重型では手順に書いた要約で待たせる", () => {
    assert.ok(picked.length > 0);
    for (const kind of picked) {
      const body = `区分: ${kind} — a`;
      assert.equal(approvalReason(body, [], "hotl"), undefined, kind);
      const reason = approvalReason(body, [], "behavior");
      assert.ok(reason !== undefined && guide.includes(`「${reason}」`), kind);
    }
  });
});
