/**
 * PR の Artifacts に置いた証拠が、今の頭の commit でも通用するかの判定と、証拠の先頭に出す印。
 * 証拠は commit に結べない（結ぶと次の push の後に GitHub の既定の一覧から外れる）ので、証拠の文に書かれた SHA から読む
 */
import * as v from "valibot";

import { byCodeUnit } from "../../flow/core/order.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { nested, pageRows, present, read, rows, text } from "../../github/core/schema.ts";
import { EVIDENCE_NAME } from "./open-pull.ts";

const artifactRows = rows(
  record({
    number: positiveInt,
    name: v.literal(EVIDENCE_NAME),
    type: v.literal("embedded_html"),
    body: v.string(),
  }),
);

export type Evidence = { number: number; body: string };

/** `GET /pulls/{n}/artifacts` の答えの証拠。置いた人（App とセッション）が違うと、同じ名前で 2 つありうる */
export const evidencesOf = (json: unknown): Evidence[] =>
  v
    .parse(artifactRows, json)
    .filter(present)
    .map(({ number, body }) => ({ number, body }));

const MARK_START = "<!-- factory:evidence-mark -->";
const MARK_END = "<!-- /factory:evidence-mark -->";

export function withoutMark(html: string): string {
  const start = html.indexOf(MARK_START);
  const end = html.indexOf(MARK_END, start);
  return start === -1 || end === -1
    ? html
    : html.slice(0, start) + html.slice(end + MARK_END.length);
}

/** 印を入れる所。DOCTYPE より前に置くと表示が崩れるので、本文の始まりに近い所から探す */
const OPENINGS = [/<body\b[^>]*>/iu, /<\/head\s*>/iu, /<html\b[^>]*>/iu, /<!doctype[^>]*>/iu];

function withMark(html: string, mark: string): string {
  const opening = OPENINGS.map((o) => o.exec(html)).find((m) => m !== null);
  const at = opening ? opening.index + opening[0].length : 0;
  return html.slice(0, at) + MARK_START + mark + MARK_END + html.slice(at);
}

const commitRows = rows(nested({ sha: text }));

/** `GET /pulls/{n}/commits` の答えの SHA（古い順） */
export const commitShas = (json: unknown): string[] =>
  v.parse(commitRows, json).flatMap((c) => c?.sha ?? []);

/** 画像の中身には、SHA に見える並びがいくらでもある */
const DATA_URL = /data:[^"')\s>]+/gu;
const SHA = /\b[0-9a-f]{7,40}\b/gu;

/** 証拠に書かれた SHA のうち、この PR のいちばん新しい commit。書かれていなければ null */
export function evidenceCommit(html: string, commits: readonly string[]): string | null {
  const written = new Set(withoutMark(html).replaceAll(DATA_URL, "").match(SHA));
  return commits.findLast((sha) => [...written].some((w) => sha.startsWith(w))) ?? null;
}

const fileShape = record({
  filename: v.string(),
  status: text,
  sha: text,
  patch: text,
  previous_filename: text,
});
const compareShape = record({ files: v.array(v.unknown()) });

/** `GET /compare` が返すファイルの上限。ここまで来たら、残りがあるかを答えから見分けられない */
const MAX_COMPARED = 300;

/** 差分の行だけ。@@ の行番号と前後の行は、土台を取り込むだけで変わる */
const changedLines = (patch: string): string =>
  patch
    .split("\n")
    .filter((line) => /^[-+]/u.test(line))
    .join("\n");

/** `GET /compare/{土台}...{commit}` の答えの、ファイルごとの変更の中身。読めない・上限に当たったら null */
function changesOf(json: unknown): Map<string, string> | null {
  const files = read(compareShape, json)?.files;
  if (files === undefined || files.length >= MAX_COMPARED) return null;
  const changes = new Map<string, string>();
  for (const row of pageRows(files)) {
    const f = read(fileShape, row);
    if (f === null) return null;
    const body = f.patch === null ? f.sha : changedLines(f.patch);
    changes.set(f.filename, JSON.stringify([f.status, f.previous_filename, body]));
  }
  return changes;
}

/** 動きを変えないファイル（文書とテスト）。どのリポジトリでも使う形だけにし、迷うものは動きを変えるほうに数える */
const QUIET = [
  /\.(?:md|markdown|rst|adoc)$/iu,
  /(?:^|\/)(?:tests?|__tests__|__snapshots__|__mocks__|e2e)\//iu,
  /[._-](?:test|spec)\.[a-z]+$/iu,
  /(?:^|\/)test_[^/]+\.py$/u,
  /(?:Test|Tests)\.(?:java|kt|cs|swift|php)$/u,
];

const changesBehavior = (path: string): boolean => !QUIET.some((q) => q.test(path));

/**
 * 証拠の commit から頭までに、PR の変更の中身が変わったファイルのうち、動きに関わるもの。比べられなければ null。
 * 2 つの commit を直に比べず、それぞれが土台に足した変更どうしを比べる（土台の取り込みを、PR の変更と数えないため）
 */
export function changedSince(atEvidence: unknown, atHead: unknown): string[] | null {
  const [before, after] = [changesOf(atEvidence), changesOf(atHead)];
  if (before === null || after === null) return null;
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path) && changesBehavior(path))
    .toSorted(byCodeUnit);
}

type Doubt =
  | { kind: "stale"; commit: string; files: readonly string[] }
  | { kind: "unknown" }
  | { kind: "unclear"; commit: string };

/** current: 今のコードのもの・stale: 後で動きが変わった・unknown: どの commit のものか分からない・unclear: 変更が多くて比べられない */
export type Freshness = { kind: "current" } | Doubt;

const MAX_SHOWN = 5;

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escaped = (s: string): string => s.replaceAll(/[&<>"]/gu, (c) => ENTITIES[c] ?? c);
const code = (s: string): string => `<code>${escaped(s)}</code>`;
const short = (sha: string): string => code(sha.slice(0, 7));

function shownFiles(files: readonly string[]): string {
  const rest = files.length - MAX_SHOWN;
  return files.slice(0, MAX_SHOWN).map(code).join("・") + (rest > 0 ? ` ほか ${rest} 件` : "");
}

function markText(doubt: Doubt): [title: string, detail: string] {
  if (doubt.kind === "stale")
    return [
      "この証拠は、今のコードのものではありません",
      `確かめたのは commit ${short(doubt.commit)} です。その後に、動きに関わるファイルが変わりました: ${shownFiles(doubt.files)}`,
    ];
  if (doubt.kind === "unclear")
    return [
      "この証拠が、今のコードのものか分かりません",
      `確かめたのは commit ${short(doubt.commit)} です。その後にも commit がありますが、変更が多く、動きが変わったかを比べられませんでした。`,
    ];
  return [
    "この証拠が、どの commit のものか分かりません",
    "この PR の commit の SHA が、証拠に書かれていません。",
  ];
}

const STYLE =
  "margin:0 0 16px;padding:12px 16px;border:2px solid #d4a72c;border-radius:8px;background:#fff8c5;color:#1f2328;font:15px/1.6 sans-serif;overflow-wrap:anywhere";

/** 印を付け直した証拠。今のコードのものなら、前の印を外すだけ */
export function markedEvidence(html: string, freshness: Freshness): string {
  const plain = withoutMark(html);
  if (freshness.kind === "current") return plain;
  const [title, detail] = markText(freshness);
  return withMark(plain, `<div style="${STYLE}"><strong>${title}</strong><br>${detail}</div>`);
}
