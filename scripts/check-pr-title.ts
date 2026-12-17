/**
 * PR の題が `<種類>(<scope>): <題>`（破壊的な変更の `!` も可）の形かを確かめる。
 * release-please は、squash の commit の題（= PR の題）がこの形のものしか版と変更履歴に入れないため。
 * 変更履歴に出る種類は、Release の本文を機能ごとに括る（release-notes.ts）ので、scope を一覧から必ず選ばせる。
 *
 *   PR_TITLE='feat(director): 題' node --experimental-strip-types scripts/check-pr-title.ts
 *
 * 題は環境変数で受ける（PR の題は誰でも書けるので、シェルの字に埋め込まない）。
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readReleaseConfig, type Scope, type Section } from "./release-config.ts";

/** 形に合えば undefined、合わなければ理由 */
export const titleProblem = (
  title: string,
  sections: readonly Section[],
  scopes: readonly Scope[],
): string | undefined => {
  const m = /^([a-z]+)(?:\(([^()\s][^()]*)\))?!?: (\S.*)$/.exec(title);
  if (m === null) return "題が `<種類>(<scope>): <題>` の形でない";
  const [, type, scope] = m;
  const section = sections.find((s) => s.type === type);
  if (section === undefined) return `種類 \`${type}\` は release-please-config.json に無い`;
  if (scope === undefined) {
    if (section.hidden) return undefined;
    return `種類 \`${type}\` は変更履歴に出るので、scope を release-scopes.json から選ぶ`;
  }
  if (!scopes.some((s) => s.scope === scope))
    return `scope \`${scope}\` は release-scopes.json に無い`;
  return undefined;
};

const main = (): number => {
  const { sections, scopes } = readReleaseConfig();
  const title = process.env.PR_TITLE ?? "";
  const problem = titleProblem(title, sections, scopes);
  if (problem === undefined) return 0;
  console.error(`${problem}: ${JSON.stringify(title)}`);
  console.error(`種類: ${sections.map((s) => s.type).join(", ")}`);
  console.error(
    `scope が要る種類: ${sections
      .filter((s) => !s.hidden)
      .map((s) => s.type)
      .join(", ")}（ほかは省いてよい）`,
  );
  console.error("scope:");
  for (const s of scopes)
    console.error(`  ${s.scope}（${s.heading}）: ${s.description}。paths: ${s.paths.join(" ")}`);
  return 1;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
