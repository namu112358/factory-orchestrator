/**
 * 版の設定の読み手。種類は release-please-config.json の changelog-sections、機能（scope）は release-scopes.json だけに置き、
 * PR の題の検査（check-pr-title.ts）と Release の本文の組み直し（release-notes.ts）はここから読む。
 */
import { readFileSync } from "node:fs";

export type Section = { type: string; section: string; hidden: boolean };
/** includes は、リポジトリの根からのパス。`/` で終わればその下のすべて、`*` は名前の中の任意の字（`/` を含まない） */
export type Scope = { scope: string; heading: string; summary: string; includes: string[] };

/** 一覧に無い scope・scope の無い変更を入れる見出し。一覧の見出しと重ねない */
export const OTHER_HEADING = "その他";

export const changelogSections = (config: unknown): Section[] => {
  const sections = (config as { "changelog-sections"?: unknown })?.["changelog-sections"];
  if (!Array.isArray(sections) || sections.length === 0)
    throw new Error("release-please-config.json に changelog-sections が無い");
  return sections.map((s: unknown) => {
    const { type, section, hidden } = (s ?? {}) as Record<string, unknown>;
    if (typeof type !== "string" || !/^[a-z]+$/.test(type))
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
    const { scope, heading, summary, includes } = (s ?? {}) as Record<string, unknown>;
    if (typeof scope !== "string" || !/^[a-z][a-z0-9-]*$/.test(scope))
      throw new Error(`scope は ASCII の小文字の短い名前にする: ${JSON.stringify(s)}`);
    if (typeof heading !== "string" || heading.trim() === "" || heading === OTHER_HEADING)
      throw new Error(`見出しが無い、または「${OTHER_HEADING}」と重なる: ${JSON.stringify(s)}`);
    if (typeof summary !== "string" || summary.trim() === "")
      throw new Error(`summary が無い: ${JSON.stringify(s)}`);
    if (
      !Array.isArray(includes) ||
      includes.length === 0 ||
      !includes.every((i) => typeof i === "string" && /^[^\s/][^\s]*$/.test(i))
    )
      throw new Error(`含むもの（空白の無い、根からのパス）が無い: ${JSON.stringify(s)}`);
    return { scope, heading, summary, includes };
  });
  for (const key of ["scope", "heading"] as const) {
    const seen = new Set<string>();
    for (const s of out) {
      if (seen.has(s[key])) throw new Error(`release-scopes.json の ${key} が重なる: ${s[key]}`);
      seen.add(s[key]);
    }
  }
  return out;
};

export const includesPath = (include: string, path: string): boolean => {
  if (include.endsWith("/")) return path.startsWith(include);
  const pattern = include.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*");
  return new RegExp(`^${pattern}$`).test(path);
};

/** パスを含む機能（scope）。どれにも入らなければ空 */
export const scopesOfPath = (path: string, scopes: readonly Scope[]): string[] =>
  scopes.filter((s) => s.includes.some((i) => includesPath(i, path))).map((s) => s.scope);

const readJson = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

export const readReleaseConfig = (): { sections: Section[]; scopes: Scope[] } => ({
  sections: changelogSections(readJson("release-please-config.json")),
  scopes: releaseScopes(readJson("release-scopes.json")),
});
