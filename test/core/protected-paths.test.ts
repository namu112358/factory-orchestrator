/**
 * AI の回に変えさせないファイルの読み方と当たり判定（src/dispatch/core/protected-paths.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  comparedOf,
  protectedFiles,
  protectedInAll,
  protectedReason,
  protectionOf,
} from "../../src/dispatch/core/protected-paths.ts";

type File = { filename: string; previous_filename?: string };

const compared = (...files: (string | File)[]) => {
  const answer = comparedOf({
    merge_base_commit: { sha: "c3" },
    files: files.map((file) => (typeof file === "string" ? { filename: file } : file)),
  });
  assert.ok(answer);
  return answer;
};
const hits = (value: string, ...files: (string | File)[]) =>
  protectedFiles(protectionOf(value, undefined), compared(...files));

describe("protectionOf（設定の読み方）", () => {
  it("ディレクトリとファイルを、カンマ区切りで混ぜて読む（前後の空白は落とす）", () => {
    assert.deepEqual(protectionOf(" .claude/, .github/workflows/ ,AGENTS.md", undefined), {
      paths: [".claude", ".github/workflows", "AGENTS.md"],
      unreadable: [],
      unread: undefined,
    });
  });

  it("無い・空・空白だけなら、設定なしと同じ", () => {
    for (const value of [undefined, "", "  "]) {
      const protection = protectionOf(value, undefined);
      assert.deepEqual(protection, { paths: [], unreadable: [], unread: undefined });
      assert.equal(protectedReason(protection, null), undefined);
    }
  });

  it("読めない項目があっても、ほかの項目は読む", () => {
    const bad = [
      "/AGENTS.md",
      "/",
      "!docs/",
      "*.md",
      ".github/**",
      String.raw`.github\workflows`,
      "./AGENTS.md",
      "docs/../AGENTS.md",
      "docs//jobs",
      ".claude//",
      "a\nb",
    ];
    for (const item of bad) {
      const { paths, unreadable } = protectionOf(`AGENTS.md,${item}`, undefined);
      assert.deepEqual([paths, unreadable], [["AGENTS.md"], [item]], item);
    }
    assert.deepEqual(protectionOf("AGENTS.md,", undefined).unreadable, [""]);
  });

  it("本物のファイルの名前にある記号は読む", () => {
    const value = "app/[id]/page.tsx,a?b,日本語 の名前.md,..a";
    assert.deepEqual(protectionOf(value, undefined).unreadable, []);
  });
});

describe("protectedFiles（当たり判定）", () => {
  it("末尾の `/` の有無によらず、その名前そのものと、中身すべてに当たる", () => {
    for (const value of [".claude", ".claude/"]) {
      const files = [".claude", ".claude/settings.json", ".claude/hooks/a.mjs"];
      assert.deepEqual(hits(value, ...files), files, value);
    }
  });

  it("名前の頭が同じだけの別のもの・同じ名前の別の場所には当たらない", () => {
    assert.deepEqual(hits(".claude/", ".claude-plugin/a.json", "docs/.claude/a.json"), []);
    assert.deepEqual(hits("AGENTS.md", "AGENTS.md.bak", "docs/AGENTS.md"), []);
  });

  it("上の階層を、ファイルやシンボリックリンクに替える変更にも当たる", () => {
    assert.deepEqual(hits(".github/workflows/", ".github"), [".github"]);
    assert.deepEqual(hits(".github/workflows/", ".github/CODEOWNERS"), []);
  });

  it("名前を替えたものは、前の名前でも当たる", () => {
    const moved = { filename: "docs/old.md", previous_filename: "AGENTS.md" };
    assert.deepEqual(hits("AGENTS.md", moved), ["AGENTS.md"]);
    const into = { filename: ".claude/a.md", previous_filename: ".claude/b.md" };
    assert.deepEqual(hits(".claude", into), [".claude/a.md", ".claude/b.md"]);
  });
});

describe("protectedInAll（比べた土台のどれから見ても変わったもの）", () => {
  const inAll = (...sides: (ReturnType<typeof compared> | null)[]) =>
    protectedInAll(protectionOf(".claude/,AGENTS.md", undefined), sides);
  const many = Array.from({ length: 300 }, (_, i) => `src/${i}.ts`);

  it("片方の差分にしか無いものは外し、どれにもあるものだけを返す", () => {
    const own = compared("AGENTS.md", "src/a.ts");
    assert.deepEqual(inAll(own, compared("AGENTS.md", ".claude/a.md")), ["AGENTS.md"]);
    assert.deepEqual(inAll(own, compared("src/a.ts")), []);
    assert.deepEqual(inAll(own), ["AGENTS.md"]);
  });

  it("読めない差分・上限で切れた差分に無くても、変えていないとは読まない", () => {
    const own = compared("AGENTS.md");
    assert.deepEqual(inAll(own, null), ["AGENTS.md"]);
    assert.deepEqual(inAll(null, own), ["AGENTS.md"]);
    assert.deepEqual(inAll(own, compared(...many)), ["AGENTS.md"]);
    assert.deepEqual(inAll(null, null), []);
  });
});

describe("protectedReason（待たせる理由）", () => {
  it("当たったファイル・読めない項目・設定を読めなかったわけを、全部出す", () => {
    const reason = protectedReason(
      protectionOf("AGENTS.md,,*.yml", "unavailable"),
      compared("AGENTS.md", "src/a.ts"),
    );
    assert.match(reason ?? "", /AGENTS\.md/u);
    assert.doesNotMatch(reason ?? "", /src\/a\.ts/u);
    assert.match(reason ?? "", /空の項目、「\*\.yml」/u);
    assert.match(reason ?? "", /台帳を読めない/u);
  });

  it("300 件に達したら、当たりが無くても待たせる", () => {
    const names = (count: number) => Array.from({ length: count }, (_, i) => `f${i}`);
    const protection = protectionOf("AGENTS.md", undefined);
    assert.equal(protectedReason(protection, compared(...names(299))), undefined);
    assert.match(protectedReason(protection, compared(...names(300))) ?? "", /確かめきれない/u);
  });

  it("当たったファイルが多ければ、残りは数で出す", () => {
    const files = Array.from({ length: 60 }, (_, i) => `.claude/${i}`);
    const reason = protectedReason(protectionOf(".claude", undefined), compared(...files));
    assert.match(reason ?? "", /ほか 10 件/u);
  });
});
