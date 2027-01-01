/**
 * AI の回に変えさせないファイル（リポジトリごとの設定 PROTECTED_PATHS）の読み方と当たり判定。PR を作る口（`/done`）と、
 * チェック `merge-approval` が、同じものを使う（docs/design/repositories.md）。
 */
import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { read, text } from "../../github/core/schema.ts";
import type { UnreadSettings } from "../../repository/core/registry.ts";

export type Protection = {
  /** 末尾の `/` を外したもの */
  paths: readonly string[];
  /** 読めない項目（書いてあるとおり） */
  unreadable: readonly string[];
  /** 設定そのものを読めなかったわけ */
  unread: UnreadSettings | undefined;
};

/** ほかの道具の書き方（否定・ワイルドカード・Windows の区切り・改行での並べ書き）は、何にも当たらずに守りが外れるので、読めない側に入れる */
const FOREIGN = /(?:^[/!])|[*\\\p{Cc}]/u;

const readable = (path: string): boolean =>
  !FOREIGN.test(path) && path.split("/").every((part) => !["", ".", ".."].includes(part));

export function protectionOf(
  value: string | undefined,
  unread: UnreadSettings | undefined,
): Protection {
  const raw = value?.trim() ?? "";
  const items = raw === "" ? [] : raw.split(",").map((item) => item.trim());
  const paths = items.map((item) => item.replace(/\/$/u, ""));
  return {
    paths: paths.filter((path) => readable(path)),
    unreadable: items.filter((_, i) => !readable(paths[i]!)),
    unread,
  };
}

const compareShape = record({
  merge_base_commit: record({ sha: v.string() }),
  files: v.array(record({ filename: v.string(), previous_filename: text })),
});

/** `GET /compare` が返すファイルの上限。ここまで来たら、残りがあるかを答えから見分けられない */
const MAX_COMPARED = 300;

export type Compared = {
  /** 枝分かれした所の commit */
  from: string;
  files: readonly { filename: string; previous_filename: string | null }[];
  /** 上限に達して、全部は読めていないかもしれない */
  partial: boolean;
};

/** `GET /compare/{土台}...{頭}` の答え。読めなければ null */
export const comparedOf = (json: unknown): Compared | null => {
  const found = read(compareShape, json);
  return (
    found && {
      from: found.merge_base_commit.sha,
      files: found.files,
      partial: found.files.length >= MAX_COMPARED,
    }
  );
};

/**
 * その名前そのものにも当てるのは、ディレクトリと同じ名前のシンボリックリンクを足す変更を見落とさないため。上の階層の名前の
 * ファイル（`.github/workflows` を守るときの `.github`）も、同じわけで当てる
 */
const covers = (path: string, file: string): boolean =>
  file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`);

/** 変えさせないファイルのうち、変わったもの。名前を替えたものは前の名前も見る */
export const protectedFiles = ({ paths }: Protection, { files }: Compared): string[] => [
  ...new Set(
    files
      .flatMap((file) => [file.filename, file.previous_filename])
      .filter((name) => name !== null)
      .filter((name) => paths.some((path) => covers(path, name))),
  ),
];

/**
 * 比べた土台ごとの差分（読めなければ null）から、変えさせないファイルのうち、どの土台から見ても変わったものを返す。
 * 読めない差分と、全部は読めていない差分に無いことは、変えていない証拠にしない
 */
export function protectedInAll(
  protection: Protection,
  compared: readonly (Compared | null)[],
): string[] {
  const sides = compared
    .filter((side) => side !== null)
    .map((side) => ({ partial: side.partial, files: protectedFiles(protection, side) }));
  return [...new Set(sides.flatMap(({ files }) => files))].filter((file) =>
    sides.every(({ partial, files }) => partial || files.includes(file)),
  );
}

const UNREAD_REASONS: Record<UnreadSettings, string> = {
  malformed: "台帳の settings が JSON のオブジェクトでないので、変えさせないファイルが分からない",
  "not-string": "設定 PROTECTED_PATHS が文字列でないので、変えさせないファイルが分からない",
  unavailable: "リポジトリの台帳を読めないので、変えさせないファイルが分からない",
};

/** チェックの要約に並べる数。残りは数だけを出す（要約の長さの上限に当てない） */
const MAX_LISTED = 50;

const listed = (names: readonly string[]): string => {
  const rest = names.length - MAX_LISTED;
  return names.slice(0, MAX_LISTED).join("、") + (rest > 0 ? `、ほか ${rest} 件` : "");
};

const shownItem = (item: string): string => (item === "" ? "空の項目" : `「${item}」`);

/** AI の回の PR を待たせる理由。待たせなければ undefined。compared は、読める項目が無ければ null でよい */
export const protectedReason = (
  protection: Protection,
  compared: Compared | null,
): string | undefined => {
  const { unreadable, unread } = protection;
  const files = compared === null ? [] : protectedFiles(protection, compared);
  const reasons = [
    files.length > 0 && `AI の回に変えさせないファイルを変えている（${listed(files)}）`,
    compared?.partial &&
      "変えたファイルが多く、AI の回に変えさせないファイルを変えたかを確かめきれない",
    unread !== undefined && UNREAD_REASONS[unread],
    unreadable.length > 0 &&
      `設定 PROTECTED_PATHS に、読めない項目がある（${listed(unreadable.map(shownItem))}）`,
  ].filter((reason) => typeof reason === "string");
  return reasons.length === 0 ? undefined : reasons.join("。");
};
