import { REVIEW_WRITERS } from "../../flow/core/rules.ts";
import { record } from "../../flow/core/schema.ts";
import { id, nested, orNull, read, text } from "../../github/core/schema.ts";

/**
 * push の前に手元で突き返された記録と、検査にかかった時間のコメント（`.claude/hooks/push-report.mjs` の commentBody が書く）を読む。
 * 形が合うことは、本物の commentBody で作った本文を読み戻して確かめる（test/core/findings.test.ts）
 */
type Finding = {
  kind: "check" | "review";
  name: string;
  verdict: "stop" | "pass";
  /** 短い SHA（7 字） */
  head: string;
  at: number;
  output: string;
};

/** 検査を 1 回流した時間（通ったときも） */
type CheckTime = {
  name: string;
  verdict: "stop" | "pass";
  head: string;
  /** 終わった時刻 */
  at: number;
  durationMs: number;
};

export type FindingsComment = {
  pr: number;
  /** 記録の置き場（セッションのコンテナごと） */
  clone: string;
  findings: Finding[];
  times: CheckTime[];
  login: string | null;
  /** author_association だけで、書き込みの権限のある人と分かるか */
  trusted: boolean;
};

const MARKER = /^<!-- push-check-findings clone=([0-9a-f-]{36}) -->$/u;
const SUMMARY =
  /^<details><summary>(?<stage>検査|レビュー)（(?<name>[^）]+)）・(?<verdict>突き返し|合格)・(?<head>[0-9a-f]{7})・(?<iso>[0-9TZ:.-]+)<\/summary>$/u;
const TIME =
  /^\| (?<name>[\w:-]+) \| (?<verdict>突き返し|合格) \| (?<seconds>\d+\.\d) \| (?<head>[0-9a-f]{7}) \| (?<iso>[0-9TZ:.-]+) \|$/u;
const FENCE = /^(`{3,})text$/u;

const WRITTEN: ReadonlySet<string | null> = new Set(["created", "edited"]);

const commentShape = record({
  action: text,
  issue: nested({ number: id, pull_request: orNull(record({})) }),
  comment: nested({ body: text, author_association: text, user: nested({ login: text }) }),
});

const verdictOf = (word: string | undefined) => (word === "合格" ? "pass" : "stop");

function timeOf(line: string | undefined): CheckTime | null {
  const { name = "", verdict, seconds, head = "", iso = "" } = TIME.exec(line ?? "")?.groups ?? {};
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  const durationMs = Math.round(Number(seconds) * 1000);
  return { name, verdict: verdictOf(verdict), head, at, durationMs };
}

function summaryOf(line: string | undefined): Omit<Finding, "output"> | null {
  const { stage, name = "", verdict, head = "", iso = "" } = SUMMARY.exec(line ?? "")?.groups ?? {};
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  return {
    kind: stage === "レビュー" ? "review" : "check",
    name,
    verdict: verdictOf(verdict),
    head,
    at,
  };
}

/** lines[start] の囲みの中身と、囲みの次の行。囲みでない・閉じていないなら null */
function fencedAt(
  lines: readonly string[],
  start: number,
): { output: string; next: number } | null {
  const fence = FENCE.exec(lines[start] ?? "")?.[1];
  if (fence === undefined) return null;
  // 囲みは中身のどの ` の並びよりも長いので、中身に同じ形の行があっても閉じと取り違えない
  const end = lines.indexOf(fence, start + 1);
  return end === -1 ? null : { output: lines.slice(start + 1, end).join("\n"), next: end + 1 };
}

/** lines[start] から始まる 1 件と、その次の行。1 件の始まりでなければ null */
function findingAt(
  lines: readonly string[],
  start: number,
): { finding: Finding; next: number } | null {
  const summary = summaryOf(lines[start]);
  if (summary === null) return null;
  const body = fencedAt(lines, start + 2);
  return body && { finding: { ...summary, output: body.output }, next: body.next };
}

/** 時間の行は、突き返しの中身（囲みの中）にある同じ形の行を数えないよう、囲みの外だけで読む */
function recordsIn(lines: readonly string[]): { findings: Finding[]; times: CheckTime[] } {
  const findings: Finding[] = [];
  const times: CheckTime[] = [];
  for (let i = 0; i < lines.length;) {
    const one = findingAt(lines, i);
    if (one !== null) findings.push(one.finding);
    const time = one === null ? timeOf(lines[i]) : null;
    if (time !== null) times.push(time);
    i = one?.next ?? i + 1;
  }
  return { findings, times };
}

/** PR に書いた・書き直したコメント */
function pullComment(event: string, payload: unknown) {
  const p = event === "issue_comment" ? read(commentShape, payload) : null;
  if (p === null || !WRITTEN.has(p.action) || p.issue.pull_request === null) return null;
  return p.issue.number === null ? null : { pr: p.issue.number, comment: p.comment };
}

/** 記録のコメントでなければ null。書き手を信じてよいかは決めない（公開のリポジトリでは、誰でも同じ形のコメントを書ける） */
export function findingsComment(event: string, payload: unknown): FindingsComment | null {
  const written = pullComment(event, payload);
  if (written === null) return null;
  const { pr, comment } = written;
  // 画面で直したコメントは、改行が CRLF になる
  const lines = (comment.body ?? "").replaceAll("\r\n", "\n").split("\n");
  const clone = MARKER.exec(lines[0] ?? "")?.[1];
  if (clone === undefined) return null;
  return {
    pr,
    clone,
    ...recordsIn(lines),
    login: comment.user.login,
    trusted: REVIEW_WRITERS.includes(comment.author_association ?? ""),
  };
}
