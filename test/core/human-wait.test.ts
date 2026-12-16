/**
 * 人待ちの手引き（docs/human-wait.md。Issue #191）とコードの理由の一覧（WAIT_REASONS）が食い違わないこと。
 * 理由を足して文書を直し忘れると落ちる。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { selfUnlocks, WAIT_REASONS, waitKindOf } from "../../src/core/plan.ts";

const doc = readFileSync(new URL("../../docs/human-wait.md", import.meta.url), "utf8");

/** `### \`理由\`` の見出しごとの節（見出しの理由 → 次の見出しまでの本文） */
function sections(text: string): { reason: string; body: string }[] {
  const out: { reason: string; body: string }[] = [];
  let cur: { reason: string; body: string } | null = null;
  for (const line of text.split("\n")) {
    const m = /^### `([^`]+)`\s*$/.exec(line);
    if (m) {
      cur = { reason: m[1], body: "" };
      out.push(cur);
    } else if (/^#{1,3} /.test(line)) {
      cur = null;
    } else if (cur !== null) {
      cur.body += `${line}\n`;
    }
  }
  return out;
}

const found = sections(doc);
const bodyOf = (reason: string): string => found.find((s) => s.reason === reason)?.body ?? "";

describe("人待ちの手引き（Issue #191）", () => {
  it("見出しの理由が WAIT_REASONS と過不足なく一致し、重複が無い", () => {
    const names = found.map((s) => s.reason);
    assert.equal(new Set(names).size, names.length, `重複した見出しがある: ${names.join(", ")}`);
    assert.deepEqual(names.toSorted(), [...WAIT_REASONS].toSorted());
  });

  it("どの節も 4 項目（どう見えるか・原因・人がすること・解けた後の係の動き）を持つ", () => {
    for (const { reason, body } of found) {
      for (const item of ["どう見えるか", "原因", "人がすること", "解けた後の係の動き"]) {
        assert.match(body, new RegExp(`\\*\\*${item}\\*\\*`), `${reason} に「${item}」が無い`);
      }
    }
  });

  it("係が解かない理由は、ちょうど answer・human・pr-merged で、文書に「ラベルを外すまで」とある", () => {
    const manual = WAIT_REASONS.filter((r) => !selfUnlocks(r));
    assert.deepEqual(manual.toSorted(), ["answer", "human", "pr-merged"]);
    for (const reason of manual) {
      assert.match(bodyOf(reason), /ラベルを外すまで/, `${reason} に「ラベルを外すまで」が無い`);
    }
  });

  it("どう見えるかのラベルが、書き先の種類（waitKindOf）に合う", () => {
    for (const reason of WAIT_REASONS) {
      const seen = /\*\*どう見えるか\*\*[^\n]*/.exec(bodyOf(reason))?.[0] ?? "";
      const kind = waitKindOf(reason);
      if (kind === null) {
        assert.match(seen, /係はラベルを書きません/, `${reason}: 係はラベルを書かない`);
      } else {
        assert.ok(
          seen.startsWith(`**どう見えるか**: \`needs:${kind}\``),
          `${reason}: needs:${kind}`,
        );
      }
    }
  });
});
