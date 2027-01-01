import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { shortened } from "./kept-text.ts";

/** 判定の後に、指摘のファイルを変えた commit の読み方（docs/design/worker.md の「見直しの結論」） */

/** 1 件に見せる数。動きの多いファイルは 2 週で 100 を超えるので、新しいものだけ */
const MAX_CHANGES = 20;
/** あふれたことが分かるよう、1 つ多く読む */
export const CHANGES_PAGE = MAX_CHANGES + 1;
const TITLE_CHARS = 200;

const commitsShape = v.array(
  record({
    sha: v.string(),
    commit: record({
      message: v.string(),
      committer: v.nullable(record({ date: v.optional(v.string()) })),
    }),
  }),
);

type Commit = { sha: string; title: string; at: string | null };

/** none: この名前のファイルを変えた commit は無い・more: 一部だけ・unreadable: 読めなかった */
export type Changes = { state: "none" | "all" | "more" | "unreadable"; commits: Commit[] };

export const UNREAD_CHANGES: Changes = { state: "unreadable", commits: [] };

/** body: `GET /commits?path=…` の答え（新しい順） */
export function changesOf(body: unknown): Changes {
  const read = v.safeParse(commitsShape, body);
  if (!read.success) return UNREAD_CHANGES;
  const commits = read.output.slice(0, MAX_CHANGES).map(({ sha, commit }) => ({
    sha,
    title: shortened(commit.message.split("\n", 1)[0] ?? "", TITLE_CHARS),
    at: commit.committer?.date ?? null,
  }));
  if (commits.length === 0) return { state: "none", commits };
  return { state: read.output.length > MAX_CHANGES ? "more" : "all", commits };
}

const comparedShape = record({
  total_commits: v.number(),
  commits: v.array(record({ sha: v.string() })),
});

/** 判定した commit より後に、PR に足された commit。partly: 多くて、全部は返っていない */
type Pushed = { shas: ReadonlySet<string>; partly: boolean };

/** body: `GET /compare/{判定した commit}...{PR の頭}` の答え。読めなければ null */
export function pushedOf(body: unknown): Pushed | null {
  const read = v.safeParse(comparedShape, body);
  if (!read.success) return null;
  const { commits, total_commits: total } = read.output;
  return { shas: new Set(commits.map(({ sha }) => sha)), partly: total > commits.length };
}

/**
 * listed: PR の頭から、このファイルを変えた commit を読んだ答え。commit の日時では選ばない（判定の前に作り、後で push したものが漏れる）
 */
export function pushedChanges({ shas, partly }: Pushed, listed: unknown): Changes {
  const read = v.safeParse(commitsShape, listed);
  if (!read.success) return UNREAD_CHANGES;
  const found = changesOf(read.output.filter(({ sha }) => shas.has(sha)));
  // 読んだ数が上限なら、その先にも足された commit がありうる
  const cut = partly || read.output.length >= CHANGES_PAGE;
  return cut ? { ...found, state: "more" } : found;
}

function stateOf(states: readonly Changes["state"][], count: number): Changes["state"] {
  if (count === 0 && states.includes("unreadable")) return "unreadable";
  if (states.includes("more") || states.includes("unreadable")) return "more";
  return count === 0 ? "none" : "all";
}

/** 土台のブランチと、まだマージされていない PR の変更を、新しい順の 1 つの一覧にする。own: PR だけにあるもの（取り込んだ土台の commit は除く） */
export function joinedChanges(
  base: Changes,
  pushed: Changes,
): { changes: Changes; own: ReadonlySet<string> } {
  const known = new Set(base.commits.map(({ sha }) => sha));
  const own = pushed.commits.filter(({ sha }) => !known.has(sha));
  const commits = [...base.commits, ...own];
  commits.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  return {
    changes: { state: stateOf([base.state, pushed.state], commits.length), commits },
    own: new Set(own.map(({ sha }) => sha)),
  };
}

const filesShape = record({
  files: v.array(
    record({
      filename: v.string(),
      previous_filename: v.optional(v.string()),
      status: v.string(),
      patch: v.optional(v.string()),
    }),
  ),
});

/** 1 度に返るファイルの数。これを超える commit は、分けて返る */
const FILES_PAGE = 300;
const PARTLY_READ =
  "（変えたファイルが多く、一部しか読めていない。このファイルを変えたかは分からない）";

/** body: `GET /commits/{ref}` の答え。名前を変えた commit は、前の名前でも引ける。そのファイルを変えていなければ null */
export function patchIn(body: unknown, path: string): string | null {
  const { files } = v.parse(filesShape, body);
  const file = files.find((f) => f.filename === path || f.previous_filename === path);
  if (file === undefined) return files.length < FILES_PAGE ? null : PARTLY_READ;
  const { filename, previous_filename: before, status, patch } = file;
  const name = before === undefined ? filename : `${before} → ${filename}`;
  return `${status}: ${name}\n${patch ?? "（差分は返らなかった。大きすぎるか、文字のファイルでないか、名前だけの変更）"}`;
}
