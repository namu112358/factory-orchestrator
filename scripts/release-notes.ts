/**
 * release-please が作った Release の本文（種類の節の下に、太字の scope の付いた行）を、
 * 機能（release-scopes.json の順）→ 種類（changelog-sections の順）の表に組み直す。CHANGELOG.md は変えない。
 *
 *   RELEASE_BODY="$(…)" node --experimental-strip-types scripts/release-notes.ts > notes.md
 *
 * 本文は環境変数で受ける（PR の題が入るので、シェルの字に埋め込まない）。
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { OTHER_HEADING, readReleaseConfig, type Scope, type Section } from "./release-config.ts";

type Entry = { scope: string | undefined; text: string; links: string };

const ENTRY = /^\* (?:\*\*([^*]+?):\*\* )?(.+?)((?: \(\[[^\]]+\]\([^)\s]+\)\))*)$/;
const LINK = /\(\[([^\]]+)\]\(([^)\s]+)\)\)/g;

/** PR のリンク（`#<番号>`）を出す。無ければコミットのリンク */
const linkCell = (links: string): string => {
  const all = [...links.matchAll(LINK)].map(([, text, url]) => ({ text: text!, url: url! }));
  const prs = all.filter((l) => l.text.startsWith("#"));
  return (prs.length > 0 ? prs : all).map((l) => `[${l.text}](${l.url})`).join(" ");
};

const cell = (s: string): string => s.replaceAll("|", "\\|");

const trimBlank = (lines: string[]): string[] => {
  const out = [...lines];
  while (out.length > 0 && out[0]!.trim() === "") out.shift();
  while (out.length > 0 && out.at(-1)!.trim() === "") out.pop();
  return out;
};

export const rewriteNotes = (
  body: string,
  sections: readonly Section[],
  scopes: readonly Scope[],
): string => {
  const lines = body.replaceAll("\r\n", "\n").split("\n");
  const firstSection = lines.findIndex((l) => l.startsWith("### "));
  const header = trimBlank(firstSection < 0 ? lines : lines.slice(0, firstSection));
  const breaking: string[] = [];
  const unread: string[] = [];
  // 種類の見出し → 行。設定に無い見出しは、設定の種類の後ろに出た順で並べる
  const byType = new Map<string, Entry[]>(sections.map((s) => [s.section, []]));
  let current: string | undefined;
  for (const line of firstSection < 0 ? [] : lines.slice(firstSection)) {
    if (line.startsWith("### ")) {
      current = line.slice(4).trim();
      if (!current.includes("BREAKING CHANGES") && !byType.has(current)) byType.set(current, []);
      continue;
    }
    if (line.trim() === "") continue;
    if (current?.includes("BREAKING CHANGES")) {
      breaking.push(line);
      continue;
    }
    const m = ENTRY.exec(line);
    if (current === undefined || m === null) {
      unread.push(line);
      continue;
    }
    byType.get(current)!.push({ scope: m[1], text: m[2]!, links: m[3] ?? "" });
  }

  const known = new Set(scopes.map((s) => s.scope));
  const rows = (pick: (e: Entry) => boolean, withScope: boolean): string[] =>
    [...byType].flatMap(([type, entries]) =>
      entries.filter(pick).map((e) => {
        const text = withScope && e.scope !== undefined ? `**${e.scope}:** ${e.text}` : e.text;
        return `| ${cell(type)} | ${cell(text)} | ${linkCell(e.links)} |`;
      }),
    );
  const table = (r: string[]): string[] => ["| 種類 | 変更 | PR |", "| -- | -- | -- |", ...r];

  const out: string[] = [header.join("\n")];
  if (breaking.length > 0) out.push(["### ⚠ BREAKING CHANGES", "", ...breaking].join("\n"));
  for (const s of scopes) {
    const r = rows((e) => e.scope === s.scope, false);
    if (r.length > 0) out.push([`### ${s.heading}`, "", ...table(r)].join("\n"));
  }
  const other = rows((e) => e.scope === undefined || !known.has(e.scope), true);
  if (other.length > 0 || unread.length > 0) {
    const part = [`### ${OTHER_HEADING}`];
    if (other.length > 0) part.push("", ...table(other));
    if (unread.length > 0) part.push("", ...unread);
    out.push(part.join("\n"));
  }
  return `${out.filter((p) => p !== "").join("\n\n")}\n`;
};

const main = (): number => {
  const body = process.env.RELEASE_BODY ?? "";
  if (body.trim() === "") {
    console.error("RELEASE_BODY が空");
    return 1;
  }
  const { sections, scopes } = readReleaseConfig();
  process.stdout.write(rewriteNotes(body, sections, scopes));
  return 0;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  }
}
