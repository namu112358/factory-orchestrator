import * as v from "valibot";

import { humanHeld, labelFlags } from "../../flow/core/labels.ts";
import { record } from "../../flow/core/schema.ts";
import { autoRefinable } from "../../flow/core/triage.ts";
import { ownPull } from "./github.ts";
import { proseLines } from "./prose.ts";
import { pullShape, rows, text } from "./schema.ts";

/**
 * 枝の形に合わない PR のうち、本文の閉じる言葉で Issue を指すもの（Issue #868）。オーケストレーターはその PR を引き取らず、Issue の回を
 * 起動しないだけにする。本文を読むのはここだけで、閉じる言葉と番号のほかは読まない。
 */

/** GitHub の閉じる言葉。`Closes: #1` のような `:` も GitHub は受ける */
const CLOSING =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\s*:\s*|\s+)(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/giu;

/** 本文が閉じる言葉で指す、このリポジトリ（repository。`owner/name`）の Issue の番号。例として書いたものは数えない */
export function closingIssues(body: string | null, repository: string | null): number[] {
  if (body === null) return [];
  const here = repository?.toLowerCase() ?? null;
  const found = new Set<number>();
  // 閉じる言葉と番号の間の改行も受けるので、行ごとには照合しない
  for (const m of proseLines(body).join("\n").matchAll(CLOSING)) {
    const target = m[1]?.toLowerCase();
    if (target !== undefined && target !== here) continue;
    const n = Number(m[2]);
    if (Number.isSafeInteger(n) && n > 0) found.add(n);
  }
  return [...found];
}

/** `Refs #1, #2`。GitHub の言葉ではないので、文の途中で触れただけのものを拾わないよう、行の頭だけを読む */
const REFS = /^\s*(?:[-*]\s+)?refs?:?\s+(#\d+(?:\s*[,、・]\s*#\d+)*)/iu;

/** 行の頭の結びの行（閉じる言葉か Refs の後に、番号が続くもの） */
const LINK_LINE =
  /^\s*(?:[-*]\s+)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)(?:\s*:\s*|\s+)[\w./-]*#\d/iu;

/**
 * 本文が結んでいる Issue。`Refs` は大きい Issue の一部という意味でも使うので、閉じる Issue があれば、そちらだけにする。
 * 行の頭に結びの行があれば、文の途中の閉じる言葉（ほかの PR の話など）は見ない
 */
export function bodyIssues(body: string | null, repository: string | null): number[] {
  if (body === null) return [];
  const lines = proseLines(body).filter((line) => LINK_LINE.test(line));
  const closing = closingIssues(lines.length > 0 ? lines.join("\n") : body, repository);
  if (closing.length > 0) return closing;
  const listed = lines.flatMap((line) => [...(REFS.exec(line)?.[1] ?? "").matchAll(/#(\d+)/gu)]);
  return [...new Set(listed.map((m) => Number(m[1])))].filter(
    (n) => Number.isSafeInteger(n) && n > 0,
  );
}

const bodyShape = record({ body: text });

/**
 * `GET /repos/{owner}/{repo}/pulls?state=open` の答えから、本文の閉じる言葉で issue を指す、いちばん新しい開いた PR の番号。
 * fork から出た PR は数えない（同じリポジトリに枝を置けるのは書き込みの権限のある人だけ。外の人が fork の PR の本文だけで
 * 実装を止められないように）。無ければ null
 */
export function pickLinkedPull(json: unknown, issue: number): number | null {
  // rows は形の合わない行も null で残すので、2 つの読みの行は同じ並び
  const bodies = v.parse(rows(bodyShape), json);
  const numbers = v.parse(rows(pullShape), json).flatMap((r, i) => {
    if (r?.number == null || r.state !== "open" || !ownPull(r)) return [];
    const body = bodies[i]?.body ?? null;
    return closingIssues(body, r.base.repo.full_name).includes(issue) ? [r.number] : [];
  });
  return numbers.length === 0 ? null : Math.max(...numbers);
}

/**
 * 開いた PR の一覧を読むか。読んだ答えで変わるのは「オーケストレーターがまだ実装していない Issue に、新しく整え・実装を起動するか」だけなので、
 * 開いた Issue に枝の形の開いた PR が無く（あれば、もう起動しない）、next:human が無いときで、次のどれかのときだけ読む。
 * - want が any: このまとまりに AI の回がもうある（整えの後の実装・答えの後の整えの出し直しは、合図のラベルが GitHub に無くても
 *   起動するため）
 * - 人待ちのラベルが無く、着手の合図か next:refine があるか、自動で拾いうる（autoPick: 自動で拾う設定で、まだ AI の回が無い）
 */
export function needsLinkedRead(
  issue: { open: boolean; labels: readonly string[] } | null,
  pull: { state: string } | null,
  want: "signal" | "any",
  autoPick: boolean,
): boolean {
  if (issue === null || !issue.open || pull?.state === "open") return false;
  if (labelFlags(issue.labels).human) return false;
  // 答えのコメントで人待ちが解ける見直しは、state:needs-* が付いたまま起動するので、AI の回があれば人待ちのラベルでも読む
  return want === "any" || signalled(issue.labels, autoPick);
}

function signalled(labels: readonly string[], autoPick: boolean): boolean {
  const f = labelFlags(labels);
  if (humanHeld(f)) return false;
  return f.implement || f.refine || (autoPick && autoRefinable(labels));
}
