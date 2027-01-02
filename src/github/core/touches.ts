import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { present, read, rows, text } from "./schema.ts";

/**
 * 会話の PR の触るファイルを、どこまで読めているか。full: 今の頭の変更ファイルの全部・partial: 今の頭を読めたが、全部とは言えない
 * （1 回で読む数に届いた・分からない）・stale: 今の頭を読めず、前の頭で読めた一覧
 */
export type AttendedReach = "full" | "partial" | "stale";

/** リファインメントが本文に書く節の見出し（docs/jobs/refine.md） */
const ESTIMATE_HEADING = /^##\s+触るファイルの見積もり\s*$/u;
const SECTION_END = /^(?:#{1,2}\s|<details)/u;
const BULLET_PATH = /^\s*[-*]\s+`([^`]+)`/u;

const normalize = (path: string): string => path.trim().replace(/^\.\//u, "");

/** 箇条書きの行の最初の `パス`。箇条書きでない・パスが無い行は空文字 */
function bulletPathOf(line: string): string {
  const path = BULLET_PATH.exec(line)?.[1];
  return path === undefined ? "" : normalize(path);
}

/**
 * Issue の本文の「## 触るファイルの見積もり」の箇条書きから、各行の最初の `パス` を読む。`/` で終わるものはディレクトリ。
 * 節が無い・パスが 1 つも無いなら null（分からない）
 */
export function estimateOf(body: string | null | undefined): string[] | null {
  if (typeof body !== "string") return null;
  const lines = body.split(/\r?\n/u);
  const start = lines.findIndex((l) => ESTIMATE_HEADING.test(l));
  if (start === -1) return null;
  const paths: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (SECTION_END.test(line)) break;
    const path = bulletPathOf(line);
    if (path !== "" && !paths.includes(path)) paths.push(path);
  }
  return paths.length > 0 ? paths : null;
}

const issueBodyShape = record({ body: text });

/** `GET /issues/{n}` の答えから、見積もりを読む */
export const estimateOfIssue = (json: unknown): string[] | null =>
  estimateOf(read(issueBodyShape, json)?.body);

const pullFileShape = record({ filename: text, previous_filename: text });

/** `GET /pulls/{n}/files` の答えの変更ファイル（名前を変えたものは前の名前も）。1 つも読めなければ null */
export function pullFilesOf(json: unknown): string[] | null {
  const files = v
    .parse(rows(pullFileShape), json)
    .filter(present)
    .flatMap((f) => [f.filename, f.previous_filename])
    .filter((f): f is string => typeof f === "string" && f !== "");
  return files.length > 0 ? [...new Set(files)] : null;
}
