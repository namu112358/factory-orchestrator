// 文書とコメントの案内を、実際のファイルと突き合わせる（リポジトリの指摘を振り返って足した検査。Issue #1096）
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");
const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter((path) => path !== "");
const known = new Set(files);

/** 書いた時点の記録（後から直さない）と、外から写したもの */
const RECORDS =
  /^(?:CHANGELOG\.md|migrations\/|docs\/results\/|\.claude\/skills\/|scripts\/guide-trial\/)/u;
const READ = /\.(?:tsx?|md|mjs|cjs|sql|ya?ml|jsonc)$/u;
const COMMENT = /^\s*(?:\/\/|\/?\*|#|--)|\s\/\/\s/u;
const PLACE =
  /(?<![\w./<>@-])(?:src|docs|test|scripts|queries|migrations|console|ast-grep|\.github|\.claude|\.pullfrog)\/[\w./@-]*\.(?:tsx|ts|mdx|md|mjs|cjs|sql|ya?ml|jsonc|json)(?![\w-])/gu;

/** 組み立てで作るもの・ほかのリポジトリの道・例の名前 */
const ELSEWHERE = /^console\/dist\/|^src\/content\/|^\.github\/risk\/|\/00NN_/u;

interface Line {
  path: string;
  number: number;
  text: string;
}

/** markdown の json の囲みは、送る値の例（ほかのリポジトリの道も書く）なので、行の数を変えずに空にする */
const withoutExamples = (text: string): string =>
  text.replaceAll(/^```json\n.*?^```$/gmsu, (block) => block.replaceAll(/[^\n]/gu, ""));

const linesOf = (path: string): Line[] =>
  withoutExamples(readFileSync(join(ROOT, path), "utf8"))
    .split("\n")
    .map((text, index) => ({ path, number: index + 1, text }));

const guides = files
  .filter((path) => READ.test(path) && !RECORDS.test(path))
  .flatMap(linesOf)
  .filter(({ path, text }) => path.endsWith(".md") || COMMENT.test(text));

const exists = (from: string, to: string): boolean =>
  known.has(to) || known.has(normalize(join(dirname(from), to)));

const missingIn = (lines: readonly Line[]): string[] =>
  lines.flatMap(({ path, number, text }) =>
    [...text.matchAll(PLACE)]
      .map(([place]) => place)
      .filter((place) => !ELSEWHERE.test(place) && !exists(path, place))
      .map((place) => `${path}:${number} が指す ${place} は無い`),
  );

describe("文書とコメントの案内", () => {
  it("無いファイルを指していない（移した・消したら、指している所も直す）", () => {
    assert.deepEqual(missingIn(guides), []);
  });

  it("無いファイルを見つける", () => {
    const at = { path: "docs/a.md", number: 1 };
    assert.deepEqual(missingIn([{ ...at, text: "`src/none.ts` と `src/index.ts`" }]), [
      "docs/a.md:1 が指す src/none.ts は無い",
    ]);
  });

  it("wrangler の --remote と --file で SELECT を流さない（行が返らない。--command で渡す）", () => {
    const found = guides.flatMap(({ path, number, text }) => {
      const query = /^(?=.*--remote\b).*--file[= ](?<file>queries\/[\w-]+\.sql)/u.exec(text)?.groups
        ?.file;
      if (query === undefined || !known.has(query)) return [];
      const sql = readFileSync(join(ROOT, query), "utf8")
        .split("\n")
        .find((line) => line.trim() !== "" && !line.trimStart().startsWith("--"));
      return /^\s*(?:SELECT|WITH)\b/iu.test(sql ?? "") ? [`${path}:${number}`] : [];
    });
    assert.deepEqual(found, []);
  });
});
