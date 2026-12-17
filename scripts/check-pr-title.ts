/**
 * PR の題が `<種類>: <題>`（`<種類>(<scope>): <題>`・破壊的な変更の `!` も可）の形かを確かめる。
 * release-please は、squash の commit の題（= PR の題）がこの形のものしか版と変更履歴に入れないため。
 * 種類の一覧は release-please-config.json の changelog-sections だけに置き、ここではそこから読む。
 *
 *   PR_TITLE='feat: 題' node --experimental-strip-types scripts/check-pr-title.ts
 *
 * 題は環境変数で受ける（PR の題は誰でも書けるので、シェルの字に埋め込まない）。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const titleTypes = (config: unknown): string[] => {
  const sections = (config as { "changelog-sections"?: unknown })?.["changelog-sections"];
  if (!Array.isArray(sections) || sections.length === 0)
    throw new Error("release-please-config.json に changelog-sections が無い");
  return sections.map((s: unknown) => {
    const type = (s as { type?: unknown })?.type;
    if (typeof type !== "string" || !/^[a-z]+$/.test(type))
      throw new Error(`changelog-sections の種類の形が違う: ${JSON.stringify(s)}`);
    return type;
  });
};

/** 形に合えば undefined、合わなければ理由 */
export const titleProblem = (title: string, types: readonly string[]): string | undefined => {
  const m = /^([a-z]+)(?:\([^()\s][^()]*\))?!?: (\S.*)$/.exec(title);
  if (m === null) return "題が `<種類>: <題>` の形でない（`<種類>(<scope>): <題>` も可）";
  if (!types.includes(m[1]!)) return `種類 \`${m[1]}\` は release-please-config.json に無い`;
  return undefined;
};

const main = (): number => {
  const types = titleTypes(
    JSON.parse(readFileSync(new URL("../release-please-config.json", import.meta.url), "utf8")),
  );
  const title = process.env.PR_TITLE ?? "";
  const problem = titleProblem(title, types);
  if (problem === undefined) return 0;
  console.error(`${problem}: ${JSON.stringify(title)}`);
  console.error(`種類: ${types.join(", ")}`);
  return 1;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  }
}
