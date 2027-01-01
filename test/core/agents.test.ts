/**
 * 手順書（docs/jobs/）が呼ぶ役と、その定義（.claude/agents/）の一致。名前がずれると、手順書は黙って今までの呼び方に戻り、
 * 記録から役目が分からなくなる
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const filesIn = (path: string) =>
  readdirSync(new URL(`../../${path}/`, import.meta.url)).filter((name) => name.endsWith(".md"));

const ROLES = [
  { agent: "factory-verify", guide: "verify.md", model: "sonnet" },
  { agent: "factory-classify", guide: "classify.md", model: "inherit" },
  { agent: "factory-code", guide: "delegate.md", model: "sonnet" },
  { agent: "factory-code", guide: "fix.md", model: "sonnet" },
];

/** 使える道具を読むだけに絞り、頼みの文も定義に持つので、下の決まりに当てない（名前の一致は test/hooks/findings.test.ts） */
const REVIEWER = "factory-prereview";

function frontmatter(agent: string): Record<string, string> {
  const block = /^---\n([\s\S]*?)\n---\n/u.exec(read(`.claude/agents/${agent}.md`))?.[1] ?? "";
  return Object.fromEntries(
    block.split("\n").map((line) => {
      const at = line.indexOf(":");
      return [line.slice(0, at), line.slice(at + 1).trim()];
    }),
  );
}

/** 手順書の、その役を呼ぶ段（1 行） */
const callOf = (guide: string, agent: string) =>
  read(`docs/jobs/${guide}`)
    .split("\n")
    .filter((line) => line.includes(`\`${agent}\``))
    .join("\n");

describe("サブエージェントの役の定義", () => {
  it("手順書に出る factory-* の名前と、定義のファイルが過不足なく合う", () => {
    const called = filesIn("docs/jobs").flatMap((guide) =>
      [...read(`docs/jobs/${guide}`).matchAll(/`(factory-[a-z-]+)`/gu)].map((match) => match[1]),
    );
    const defined = filesIn(".claude/agents")
      .map((name) => name.replace(/\.md$/u, ""))
      .filter((name) => name.startsWith("factory-"));
    assert.deepEqual(new Set(called), new Set(defined));
    assert.deepEqual(new Set(defined), new Set([REVIEWER, ...ROLES.map(({ agent }) => agent)]));
  });

  for (const { agent, guide, model } of ROLES) {
    it(`${agent}: 名前とモデルが決まりのとおりで、道具を狭めない`, () => {
      const { name, model: defined, ...rest } = frontmatter(agent);
      assert.equal(name, agent);
      assert.equal(defined, model);
      assert.deepEqual(Object.keys(rest), ["description"]);
    });

    it(`${agent}: ${guide} に、選べないときの今までの呼び方が残っている`, () => {
      const call = callOf(guide, agent);
      assert.match(
        call,
        agent === "factory-code"
          ? /選べなければ `general-purpose` にします/u
          : /選べなければ指定せずに呼びます/u,
      );
      assert.match(call, model === "sonnet" ? /`sonnet` を指定し/u : /`model` を指定しません/u);
    });
  }
});
