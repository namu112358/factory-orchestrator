import { REVIEW_WRITERS } from "../../flow/core/rules.ts";
import { record } from "../../flow/core/schema.ts";
import { id, nested, orNull, read, text } from "../../github/core/schema.ts";

/** 手元のフックが PR に書いた記録のコメント（1 行めが、記録の置き場の名前の入った印） */
export type RecordComment = {
  pr: number;
  /** 記録の置き場（セッションのコンテナごと） */
  clone: string;
  /** 印を含む、本文の行 */
  lines: string[];
  login: string | null;
  /** author_association だけで、書き込みの権限のある人と分かるか */
  trusted: boolean;
};

const WRITTEN: ReadonlySet<string | null> = new Set(["created", "edited"]);

const commentShape = record({
  action: text,
  issue: nested({ number: id, pull_request: orNull(record({})) }),
  comment: nested({ body: text, author_association: text, user: nested({ login: text }) }),
});

/** PR に書いた・書き直したコメント */
function pullComment(event: string, payload: unknown) {
  const p = event === "issue_comment" ? read(commentShape, payload) : null;
  if (p === null || !WRITTEN.has(p.action) || p.issue.pull_request === null) return null;
  return p.issue.number === null ? null : { pr: p.issue.number, comment: p.comment };
}

/**
 * marker の印のコメントでなければ null。書き手を信じてよいかは決めない（公開のリポジトリでは、誰でも同じ形のコメントを書ける）
 */
export function recordComment(
  event: string,
  payload: unknown,
  marker: RegExp,
): RecordComment | null {
  const written = pullComment(event, payload);
  if (written === null) return null;
  const { pr, comment } = written;
  // 画面で直したコメントは、改行が CRLF になる
  const lines = (comment.body ?? "").replaceAll("\r\n", "\n").split("\n");
  const clone = marker.exec(lines[0] ?? "")?.[1];
  if (clone === undefined) return null;
  return {
    pr,
    clone,
    lines,
    login: comment.user.login,
    trusted: REVIEW_WRITERS.includes(comment.author_association ?? ""),
  };
}
