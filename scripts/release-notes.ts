/**
 * release-please が作った Release の本文（種類の節の下に、太字の scope の付いた行）を、
 * 機能（release-scopes.json の順）→ 種類（changelog-sections の順）の表に組み直す。CHANGELOG.md は変えない。
 * 互換を壊す変更は、GitHub の注意書きの枠（`> [!CAUTION]`）に入れる。
 *
 *   RELEASE_BODY="$(…)" node --experimental-strip-types scripts/release-notes.ts > notes.md
 *
 * 本文は環境変数で受ける（PR の題が入るので、シェルの字に埋め込まない）。
 */
import { resolve } from "node:path";

import {
  OTHER_EMOJI,
  OTHER_HEADING,
  readReleaseConfig,
  type Scope,
  type Section,
} from "./release-config.ts";

type Entry = { scope: string | undefined; text: string; links: string; issues: string };

const ENTRY_HEAD = /^\* (?:\*\*([^*]+?):\*\* )?/u;
const ENTRY_TEXT = /(.+?)((?: \(\[[^\]]+\]\([^)\s]+\)\))*)/u;
// release-please は、commit の本文の終わりの `Closes #<番号>` も `Refs #<番号>` も、行の末尾に同じ `, refs [#<番号>](<URL>) …` で足す。
// `, closes` は、Action の v5.0.2 までの形
const ENTRY_ISSUES = /(?:, (?:refs|closes) ((?:\[[^\]]+\]\([^)\s]+\)[ ,]*)+))?$/u;
const ENTRY = new RegExp(ENTRY_HEAD.source + ENTRY_TEXT.source + ENTRY_ISSUES.source, "u");
const LINK = /\(\[([^\]]+)\]\(([^)\s]+)\)\)/gu;
const REF = /\[([^[\]]+)\]\(([^)\s]+)\)/gu;

/**
 * PR のリンク（`#<番号>`）を出す。無ければコミットのリンク。
 * release-please は PR を `/issues/<番号>` で結ぶ。開くと PR へのリダイレクトになり、
 * GitHub の画面の切り替えでは読み込まれないことがあるので、`/pull/<番号>` に替える
 */
const linkCell = (links: string): string => {
  const all = [...links.matchAll(LINK)].map(([, text, url]) => ({ text: text!, url: url! }));
  const prs = all
    .filter((l) => l.text.startsWith("#"))
    .map((l) => ({ ...l, url: l.url.replace(/\/issues\/(\d+)$/u, "/pull/$1") }));
  return (prs.length > 0 ? prs : all).map((l) => `[${l.text}](${l.url})`).join(" ");
};

/** 結んだ Issue（閉じたとは限らない）のリンク */
const issueCell = (issues: string): string =>
  [...issues.matchAll(REF)].map(([, text, url]) => `[${text}](${url})`).join(" ");

const cell = (s: string): string => s.replaceAll("|", String.raw`\|`);

const trimBlank = (lines: string[]): string[] => {
  const out = [...lines];
  while (out.length > 0 && out[0]!.trim() === "") out.shift();
  while (out.length > 0 && out.at(-1)!.trim() === "") out.pop();
  return out;
};

const parseEntry = (line: string): Entry | undefined => {
  const m = ENTRY.exec(line);
  if (m === null) return undefined;
  return { scope: m[1], text: m[2]!, links: m[3] ?? "", issues: m[4] ?? "" };
};

type Notes = {
  header: string[];
  breaking: string[];
  unread: string[];
  /** 種類の見出し → 行。設定に無い見出しは、設定の種類の後ろに出た順で並ぶ */
  byType: Map<string, Entry[]>;
};

type Group = { heading: string; lines: string[] };

/** 最初の `### ` より前の行と、`### ` の見出しごとの空でない行に分ける */
const splitByHeading = (lines: string[]): { header: string[]; groups: Group[] } => {
  const header: string[] = [];
  const groups: Group[] = [];
  for (const line of lines) {
    if (line.startsWith("### ")) groups.push({ heading: line.slice(4).trim(), lines: [] });
    else if (groups.length === 0) header.push(line);
    else if (line.trim() !== "") groups.at(-1)!.lines.push(line);
  }
  return { header: trimBlank(header), groups };
};

const parseNotes = (body: string, sections: readonly Section[]): Notes => {
  const { header, groups } = splitByHeading(body.replaceAll("\r\n", "\n").split("\n"));
  const breaking: string[] = [];
  const unread: string[] = [];
  const byType = new Map<string, Entry[]>(sections.map((s) => [s.section, []]));
  for (const group of groups) {
    if (group.heading.includes("BREAKING CHANGES")) {
      breaking.push(...group.lines);
      continue;
    }
    const entries = byType.get(group.heading) ?? [];
    byType.set(group.heading, entries);
    for (const line of group.lines) {
      const entry = parseEntry(line);
      if (entry === undefined) unread.push(line);
      else entries.push(entry);
    }
  }
  return { header, breaking, unread, byType };
};

/** 互換を壊す変更の行は、scope を機能の絵文字と見出しにし、注意書きの枠の中の箇条にする */
const cautionLine = (line: string, known: ReadonlyMap<string, Scope>): string => {
  const m = /^\* (?:\*\*([^*]+?):\*\* )?(.*)$/u.exec(line);
  if (m === null) return `> ${line}`;
  const [, scope, text] = m;
  if (scope === undefined) return `> - ${text}`;
  const s = known.get(scope);
  const label = s === undefined ? scope : `${s.emoji} ${s.heading}`;
  return `> - **${label}:** ${text}`;
};

const table = (rows: string[]): string[] => [
  "| 種類 | 変更 | PR | Issue |",
  "| -- | -- | -- | -- |",
  ...rows,
];

/** 「その他」の節。行も読めない行も無ければ、何も出さない */
const otherPart = (rows: string[], unread: string[]): string[] => {
  if (rows.length === 0 && unread.length === 0) return [];
  const part = [`### ${OTHER_EMOJI} ${OTHER_HEADING}`];
  if (rows.length > 0) part.push("", ...table(rows));
  if (unread.length > 0) part.push("", ...unread);
  return [part.join("\n")];
};

export const rewriteNotes = (
  body: string,
  sections: readonly Section[],
  scopes: readonly Scope[],
): string => {
  const { header, breaking, unread, byType } = parseNotes(body, sections);
  const typeOf = new Map(sections.map((s) => [s.section, `\`${s.type}\``]));
  const known = new Map(scopes.map((s) => [s.scope, s]));
  const rows = (pick: (e: Entry) => boolean, withScope: boolean): string[] =>
    [...byType].flatMap(([section, entries]) =>
      entries.filter(pick).map((e) => {
        const text = withScope && e.scope !== undefined ? `**${e.scope}:** ${e.text}` : e.text;
        const type = typeOf.get(section) ?? cell(section);
        return `| ${type} | ${cell(text)} | ${linkCell(e.links)} | ${issueCell(e.issues)} |`;
      }),
    );

  const out: string[] = [header.join("\n")];
  if (breaking.length > 0) {
    const caution = breaking.map((line) => cautionLine(line, known));
    out.push(["> [!CAUTION]", "> **互換を壊す変更**", ">", ...caution].join("\n"));
  }
  for (const s of scopes) {
    const r = rows((e) => e.scope === s.scope, false);
    if (r.length > 0) out.push([`### ${s.emoji} ${s.heading}`, "", ...table(r)].join("\n"));
  }
  const other = rows((e) => e.scope === undefined || !known.has(e.scope), true);
  out.push(...otherPart(other, unread));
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

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
