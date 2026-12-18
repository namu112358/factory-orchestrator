/**
 * 版の設定の読み手。種類は release-please-config.json の changelog-sections、機能（scope）は release-scopes.json だけに置き、
 * PR の題の検査（check-pr-title.ts）と Release の本文の組み直し（release-notes.ts）はここから読む。
 */
import { readFileSync } from "node:fs";

export type Section = { type: string; section: string; hidden: boolean };
/** paths は、リポジトリの根からの glob。`*` は `/` を越えず、`**` は越える */
export type Scope = {
  scope: string;
  heading: string;
  /** Release の本文の見出しに付ける絵文字 1 つ */
  emoji: string;
  description: string;
  paths: string[];
};

/** 一覧に無い scope・scope の無い変更を入れる見出しと絵文字。一覧の見出し・絵文字と重ねない */
export const OTHER_HEADING = "その他";
export const OTHER_EMOJI = "🧩";

const ONE_EMOJI = /^\p{Extended_Pictographic}\uFE0F?$/u;

export const changelogSections = (config: unknown): Section[] => {
  const sections = (config as { "changelog-sections"?: unknown })?.["changelog-sections"];
  if (!Array.isArray(sections) || sections.length === 0)
    throw new Error("release-please-config.json に changelog-sections が無い");
  return sections.map((s: unknown) => {
    const { type, section, hidden } = (s ?? {}) as Record<string, unknown>;
    if (typeof type !== "string" || !/^[a-z]+$/u.test(type))
      throw new Error(`changelog-sections の種類の形が違う: ${JSON.stringify(s)}`);
    if (typeof section !== "string" || section.trim() === "")
      throw new Error(`changelog-sections の見出しが無い: ${JSON.stringify(s)}`);
    return { type, section, hidden: hidden === true };
  });
};

export const releaseScopes = (json: unknown): Scope[] => {
  const scopes = (json as { scopes?: unknown })?.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0)
    throw new Error("release-scopes.json に scopes が無い");
  const out = scopes.map((s: unknown): Scope => {
    const { scope, heading, emoji, description, paths } = (s ?? {}) as Record<string, unknown>;
    if (typeof scope !== "string" || !/^[a-z][a-z0-9-]*$/u.test(scope))
      throw new Error(`scope は ASCII の小文字の短い名前にする: ${JSON.stringify(s)}`);
    if (typeof heading !== "string" || heading.trim() === "" || heading === OTHER_HEADING)
      throw new Error(`見出しが無い、または「${OTHER_HEADING}」と重なる: ${JSON.stringify(s)}`);
    if (typeof emoji !== "string" || !ONE_EMOJI.test(emoji) || emoji === OTHER_EMOJI)
      throw new Error(
        `emoji が 1 つの絵文字でない、または「${OTHER_HEADING}」の絵文字と重なる: ${JSON.stringify(s)}`,
      );
    if (typeof description !== "string" || description.trim() === "")
      throw new Error(`description が無い: ${JSON.stringify(s)}`);
    if (
      !Array.isArray(paths) ||
      paths.length === 0 ||
      !paths.every((p) => typeof p === "string" && /^[^\s/][^\s]*$/u.test(p))
    )
      throw new Error(`paths（空白の無い、根からの glob）が無い: ${JSON.stringify(s)}`);
    return { scope, heading, emoji, description, paths };
  });
  for (const key of ["scope", "heading", "emoji"] as const) {
    const seen = new Set<string>();
    for (const s of out) {
      if (seen.has(s[key])) throw new Error(`release-scopes.json の ${key} が重なる: ${s[key]}`);
      seen.add(s[key]);
    }
  }
  return out;
};

export const matchesGlob = (glob: string, path: string): boolean => {
  const pattern = glob
    .split("**")
    .map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/gu, String.raw`\$&`).replaceAll("*", "[^/]*"))
    .join(".*");
  return new RegExp(`^${pattern}$`, "u").test(path);
};

/** パスが paths で入る機能（scope）。どれにも入らなければ空 */
export const scopesOfPath = (path: string, scopes: readonly Scope[]): string[] =>
  scopes.filter((s) => s.paths.some((g) => matchesGlob(g, path))).map((s) => s.scope);

/** files の割り振りのずれ（どの機能にも入らない・2 つ以上に入る）と、tracked のどのファイルにも当たらない glob */
export const pathProblems = (
  files: readonly string[],
  tracked: readonly string[],
  scopes: readonly Scope[],
): string[] => {
  const problems: string[] = [];
  for (const f of files) {
    const hit = scopesOfPath(f, scopes);
    if (hit.length === 0) problems.push(`どの機能にも入らない: ${f}`);
    if (hit.length > 1) problems.push(`${hit.length} つの機能に入る: ${f}（${hit.join("・")}）`);
  }
  for (const s of scopes)
    for (const g of s.paths)
      if (!tracked.some((f) => matchesGlob(g, f)))
        problems.push(`どのファイルにも当たらない: ${s.scope} の ${g}`);
  return problems;
};

const readJson = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

export const readReleaseConfig = (): { sections: Section[]; scopes: Scope[] } => ({
  sections: changelogSections(readJson("release-please-config.json")),
  scopes: releaseScopes(readJson("release-scopes.json")),
});
