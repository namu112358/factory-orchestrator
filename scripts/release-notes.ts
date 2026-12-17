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
import { fileURLToPath } from "node:url";

import {
  OTHER_EMOJI,
  OTHER_HEADING,
  readReleaseConfig,
  type Scope,
  type Section,
} from "./release-config.ts";

type Entry = { scope: string | undefined; text: string; links: string; closes: string };

// release-please は、commit の本文の `Closes #<番号>` を行の末尾に `, closes [#<番号>](<URL>) …` で足す
const ENTRY =
  /^\* (?:\*\*([^*]+?):\*\* )?(.+?)((?: \(\[[^\]]+\]\([^)\s]+\)\))*)(?:, closes ((?:\[[^\]]+\]\([^)\s]+\)[ ,]*)+))?$/;
const LINK = /\(\[([^\]]+)\]\(([^)\s]+)\)\)/g;
const REF = /\[([^\]]+)\]\(([^)\s]+)\)/g;

/**
 * PR のリンク（`#<番号>`）を出す。無ければコミットのリンク。
 * release-please は PR を `/issues/<番号>` で結ぶ。開くと PR へのリダイレクトになり、
 * GitHub の画面の切り替えでは読み込まれないことがあるので、`/pull/<番号>` に替える
 */
const linkCell = (links: string): string => {
  const all = [...links.matchAll(LINK)].map(([, text, url]) => ({ text: text!, url: url! }));
  const prs = all
    .filter((l) => l.text.startsWith("#"))
    .map((l) => ({ ...l, url: l.url.replace(/\/issues\/(\d+)$/, "/pull/$1") }));
  return (prs.length > 0 ? prs : all).map((l) => `[${l.text}](${l.url})`).join(" ");
};

/** 閉じた Issue のリンク */
const issueCell = (closes: string): string =>
  [...closes.matchAll(REF)].map(([, text, url]) => `[${text}](${url})`).join(" ");

const cell = (s: string): string => s.replaceAll("|", String.raw`\|`);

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
  const header = trimBlank(firstSection === -1 ? lines : lines.slice(0, firstSection));
  const breaking: string[] = [];
  const unread: string[] = [];
  // 種類の見出し → 行。設定に無い見出しは、設定の種類の後ろに出た順で並べる
  const byType = new Map<string, Entry[]>(sections.map((s) => [s.section, []]));
  const typeOf = new Map(sections.map((s) => [s.section, `\`${s.type}\``]));
  let current: string | undefined;
  for (const line of firstSection === -1 ? [] : lines.slice(firstSection)) {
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
    byType.get(current)!.push({ scope: m[1], text: m[2]!, links: m[3] ?? "", closes: m[4] ?? "" });
  }

  const known = new Map(scopes.map((s) => [s.scope, s]));
  const rows = (pick: (e: Entry) => boolean, withScope: boolean): string[] =>
    [...byType].flatMap(([section, entries]) =>
      entries.filter(pick).map((e) => {
        const text = withScope && e.scope !== undefined ? `**${e.scope}:** ${e.text}` : e.text;
        const type = typeOf.get(section) ?? cell(section);
        return `| ${type} | ${cell(text)} | ${linkCell(e.links)} | ${issueCell(e.closes)} |`;
      }),
    );
  // 互換を壊す変更の行は、scope を機能の絵文字と見出しにし、注意書きの枠の中の箇条にする
  const caution = (line: string): string => {
    const m = /^\* (?:\*\*([^*]+?):\*\* )?(.*)$/.exec(line);
    if (m === null) return `> ${line}`;
    const s = m[1] === undefined ? undefined : known.get(m[1]);
    const label = s !== undefined ? `${s.emoji} ${s.heading}` : m[1];
    return `> - ${label === undefined ? "" : `**${label}:** `}${m[2]}`;
  };
  const table = (r: string[]): string[] => [
    "| 種類 | 変更 | PR | Issue |",
    "| -- | -- | -- | -- |",
    ...r,
  ];

  const out: string[] = [header.join("\n")];
  if (breaking.length > 0)
    out.push(["> [!CAUTION]", "> **互換を壊す変更**", ">", ...breaking.map(caution)].join("\n"));
  for (const s of scopes) {
    const r = rows((e) => e.scope === s.scope, false);
    if (r.length > 0) out.push([`### ${s.emoji} ${s.heading}`, "", ...table(r)].join("\n"));
  }
  const other = rows((e) => e.scope === undefined || !known.has(e.scope), true);
  if (other.length > 0 || unread.length > 0) {
    const part = [`### ${OTHER_EMOJI} ${OTHER_HEADING}`];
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

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
