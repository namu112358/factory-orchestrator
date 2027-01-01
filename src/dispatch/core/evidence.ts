/**
 * PR の Artifacts に置いた証拠と解説が、今の頭の commit でも通用するかの判定と、その先頭に出す印（下で「証拠」と書く所は、解説も同じ）。
 * 証拠は commit に結べない（結ぶと次の push の後に GitHub の既定の一覧から外れる）ので、証拠の文に書かれた SHA から読む
 */
import * as v from "valibot";

import { byCodeUnit } from "../../flow/core/order.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { nested, present, read, rows, text } from "../../github/core/schema.ts";
import { ARTIFACT_NAMES } from "./open-pull.ts";

const artifactRows = rows(
  record({
    number: positiveInt,
    name: v.picklist([ARTIFACT_NAMES.evidence, ARTIFACT_NAMES.explainer]),
    type: v.literal("embedded_html"),
    body: v.string(),
  }),
);

type EvidenceName = (typeof ARTIFACT_NAMES)[keyof typeof ARTIFACT_NAMES];

export type Evidence = { number: number; name: EvidenceName; body: string };

/** `GET /pulls/{n}/artifacts` の答えの証拠と解説。置いた人（App とセッション）が違うと、同じ名前で 2 つありうる */
export const evidencesOf = (json: unknown): Evidence[] =>
  v
    .parse(artifactRows, json)
    .filter(present)
    .map(({ number, name, body }) => ({ number, name, body }));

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

const commitRows = rows(nested({ sha: text, parents: rows(record({})) }));

/** merge: 親が 2 つ以上（土台などの取り込み） */
export type PullCommit = { sha: string; merge: boolean };

/** `GET /pulls/{n}/commits` の答え（古い順） */
export const pullCommits = (json: unknown): PullCommit[] =>
  v
    .parse(commitRows, json)
    .flatMap((c) => (c?.sha ? [{ sha: c.sha, merge: c.parents.length > 1 }] : []));

/** 画像の中身には、SHA に見える並びがいくらでもある */
const DATA_URL = /data:[^"')\s>]+/gu;
const SHA = /\b[0-9a-f]{7,40}\b/gu;

/** 証拠に書かれた、SHA に見えるもの（書かれた順） */
const writtenShas = (html: string): string[] => [
  ...new Set(withoutMark(html).replaceAll(DATA_URL, "").match(SHA)),
];

const MAX_CANDIDATES = 5;
const FULL_SHA_LENGTH = 40;

/**
 * 40 字のものを先に、同じ組では後ろに書かれたものを先に選ぶ（短いものには、実行の ID や時刻の数字も混ざる）。
 * 受け手は前から順に比べるので、選んだ順でなく書かれた順で返す
 */
function likelyShas(written: readonly string[]): string[] {
  const isFull = (sha: string) => Number(sha.length === FULL_SHA_LENGTH);
  const latestFirst = written.toReversed().toSorted((a, b) => isFull(b) - isFull(a));
  const chosen = new Set(latestFirst.slice(0, MAX_CANDIDATES));
  return written.filter((sha) => chosen.has(sha));
}

/**
 * 証拠の commit かもしれないもの。書かれた SHA が PR にあれば、そのいちばん新しい 1 つ。無ければ、rebase で PR から外れた commit の
 * ことがあるので、書かれた SHA から選んだ数個（どれが証拠の commit かは、GitHub に聞いて絞る）。
 * mergedOnly: 証拠の後に足されたのが、取り込みの commit だけ
 */
export function evidenceCommits(
  html: string,
  commits: readonly PullCommit[],
): { candidates: string[]; mergedOnly: boolean } {
  const written = writtenShas(html);
  const at = commits.findLastIndex(({ sha }) => written.some((w) => sha.startsWith(w)));
  const found = commits[at];
  return found === undefined
    ? { candidates: likelyShas(written), mergedOnly: false }
    : { candidates: [found.sha], mergedOnly: commits.slice(at + 1).every((c) => c.merge) };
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

/** previous: 改名の元・sha: ファイルの中身の SHA。土台が同じファイルを変えても変わるので、changedPaths では比べない */
type Change = {
  kind: string;
  patch: string | null;
  previous: string | null;
  sha: string | null;
};

export type Changes = ReadonlyMap<string, Change>;

/** @@ の行番号は、土台を取り込むだけで変わる */
const hunks = (patch: string): string => patch.replaceAll(/^@@.*$/gmu, "@@");

/** `GET /compare/{土台}...{commit}` の答えの、ファイルごとの変更の中身。読めない・上限に当たったら null */
export function changesOf(json: unknown): Changes | null {
  const files = read(compareShape, json)?.files;
  if (files === undefined || files.length >= MAX_COMPARED) return null;
  const changes = new Map<string, Change>();
  for (const row of files) {
    const f = read(fileShape, row);
    if (f === null) return null;
    // 大きいファイルとバイナリには patch が無いので、中身の SHA で比べる
    const kind = JSON.stringify([f.status, f.previous_filename, f.patch === null ? f.sha : null]);
    changes.set(f.filename, {
      kind,
      patch: f.patch === null ? null : hunks(f.patch),
      previous: f.previous_filename,
      sha: f.sha,
    });
  }
  return changes;
}

/** 足した行・消した行だけ */
const changedLines = (patch: string | null | undefined): string | undefined =>
  patch
    ?.split("\n")
    .filter((line) => /^[-+]/u.test(line))
    .join("\n");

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
 * 前の commit から頭までに、PR の変更の中身が変わったファイル。証拠の印と、承認を外す判定（approval-recall.ts）が使う。
 * 2 つの commit を直に比べず、それぞれが土台に足した変更どうしを比べる（土台の取り込みを、PR の変更と数えないため）。
 * 前後の行も比べるのは、同じ行を別の所へ動かした変更を見落とさないため。取り込みの commit だけ（mergedOnly）なら動かしていないので、
 * 土台が近くを変えただけのファイルを数えないように、前後の行は見ない
 */
export function changedPaths(earlier: Changes, atHead: Changes, mergedOnly: boolean): string[] {
  const same = (path: string): boolean => {
    const [before, after] = [earlier.get(path), atHead.get(path)];
    if (before?.kind !== after?.kind) return false;
    return mergedOnly
      ? changedLines(before?.patch) === changedLines(after?.patch)
      : before?.patch === after?.patch;
  };
  return [...new Set([...earlier.keys(), ...atHead.keys()])].filter((path) => !same(path));
}

/** 証拠の commit から頭までに中身が変わったファイルのうち、動きに関わるもの */
export const changedSince = (atEvidence: Changes, atHead: Changes, mergedOnly: boolean): string[] =>
  changedPaths(atEvidence, atHead, mergedOnly).filter(changesBehavior).toSorted(byCodeUnit);

const treeShape = record({
  truncated: v.literal(false),
  tree: rows(record({ path: v.string(), sha: v.string() })),
});

/**
 * 2 つの commit で中身が違うファイルだけを残す。積む PR の下の層がマージされると、下の層の変更は土台の側に移り、変更どうしの比べでは
 * 消えたように見えるため。`GET /git/trees/{commit}?recursive=1` の答えを読めない（大きすぎて途中で切れた）なら、絞らない
 */
export function differing(files: readonly string[], trees: readonly [unknown, unknown]): string[] {
  const [before, after] = trees.map((json) => {
    const tree = read(treeShape, json)?.tree.filter(present);
    return tree && new Map(tree.map(({ path, sha }) => [path, sha]));
  });
  return before && after
    ? files.filter((path) => before.get(path) !== after.get(path))
    : [...files];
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

/** 印の文での呼び名と、その commit の言い方（解説は、確かめたものではない） */
const WORDS: Record<EvidenceName, { noun: string; madeAt: string }> = {
  [ARTIFACT_NAMES.evidence]: { noun: "証拠", madeAt: "確かめたのは" },
  [ARTIFACT_NAMES.explainer]: { noun: "解説", madeAt: "説明しているのは" },
};

function markText(doubt: Doubt, name: EvidenceName): [title: string, detail: string] {
  const { noun, madeAt } = WORDS[name];
  if (doubt.kind === "stale")
    return [
      `この${noun}は、今のコードのものではありません`,
      `${madeAt} commit ${short(doubt.commit)} です。その後に、動きに関わるファイルが変わりました: ${shownFiles(doubt.files)}`,
    ];
  if (doubt.kind === "unclear")
    return [
      `この${noun}が、今のコードのものか分かりません`,
      `${madeAt} commit ${short(doubt.commit)} です。その後にも commit がありますが、変更が多く、動きが変わったかを比べられませんでした。`,
    ];
  return [
    `この${noun}が、どの commit のものか分かりません`,
    `この PR の commit の SHA が、${noun}に書かれていないか、GitHub から読めません。`,
  ];
}

const STYLE =
  "margin:0 0 16px;padding:12px 16px;border:2px solid #d4a72c;border-radius:8px;background:#fff8c5;color:#1f2328;font:15px/1.6 sans-serif;overflow-wrap:anywhere";

/** 印を付け直した証拠。今のコードのものなら、前の印を外すだけ */
export function markedEvidence(
  { name, body }: Pick<Evidence, "name" | "body">,
  freshness: Freshness,
): string {
  const plain = withoutMark(body);
  if (freshness.kind === "current") return plain;
  const [title, detail] = markText(freshness, name);
  return withMark(plain, `<div style="${STYLE}"><strong>${title}</strong><br>${detail}</div>`);
}
