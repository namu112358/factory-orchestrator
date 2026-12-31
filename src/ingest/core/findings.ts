import { recordComment, type RecordComment } from "./record-comment.ts";

/**
 * push の前に手元で突き返された記録・検査にかかった時間・役とコマンドの種類のコメント（`.claude/hooks/push-report.mjs` の commentBody が書く）を読む。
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

/**
 * 受ける語。手元のフックも同じ一覧で語に直すので、変えるときは両方を同じ PR で直す。
 * 公開のコメントから来る値なので、一覧に無い語は、その他に直さず行ごと捨てる（推測した役を記録にしない）
 */
const WORDS = {
  agent: ["review", "verify", "classify", "code", "other"],
  bash: ["test", "check", "deps", "git", "other"],
} as const;

/** サブエージェントの役か、Bash のコマンドの種類 */
type Activity = {
  kind: keyof typeof WORDS;
  word: string;
  /** agent なら agent_id、bash なら tool_use_id */
  id: string;
};

export type FindingsComment = Omit<RecordComment, "lines"> & {
  findings: Finding[];
  times: CheckTime[];
  activities: Activity[];
};

const MARKER = /^<!-- push-check-findings clone=([0-9a-f-]{36}) -->$/u;
const SUMMARY =
  /^<details><summary>(?<stage>検査|レビュー)（(?<name>[^）]+)）・(?<verdict>突き返し|合格)・(?<head>[0-9a-f]{7})・(?<iso>[0-9TZ:.-]+)<\/summary>$/u;
const TIME =
  /^\| (?<name>[\w:-]+) \| (?<verdict>突き返し|合格) \| (?<seconds>\d+\.\d) \| (?<head>[0-9a-f]{7}) \| (?<iso>[0-9TZ:.-]+) \|$/u;
const ACTIVITY = /^\| (?<kind>agent|bash) \| (?<word>[a-z]+) \| (?<id>[A-Za-z0-9_-]{1,64}) \|$/u;
const FENCE = /^(`{3,})text$/u;

const verdictOf = (word: string | undefined) => (word === "合格" ? "pass" : "stop");

function timeOf(line: string): CheckTime | null {
  const { name = "", verdict, seconds, head = "", iso = "" } = TIME.exec(line)?.groups ?? {};
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  const durationMs = Math.round(Number(seconds) * 1000);
  return { name, verdict: verdictOf(verdict), head, at, durationMs };
}

function activityOf(line: string): Activity | null {
  const found = ACTIVITY.exec(line)?.groups ?? {};
  const kind = found["kind"] === "agent" ? "agent" : "bash";
  const known: readonly string[] = WORDS[kind];
  const word = known.find((w) => w === found["word"]);
  return word === undefined ? null : { kind, word, id: found["id"] ?? "" };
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

/** 時間と、役・コマンドの種類の行は、突き返しの中身（囲みの中）にある同じ形の行を数えないよう、囲みの外だけで読む */
function recordsIn(
  lines: readonly string[],
): Pick<FindingsComment, "findings" | "times" | "activities"> {
  const findings: Finding[] = [];
  const outside: string[] = [];
  for (let i = 0; i < lines.length;) {
    const one = findingAt(lines, i);
    if (one === null) outside.push(lines[i] ?? "");
    else findings.push(one.finding);
    i = one?.next ?? i + 1;
  }
  return {
    findings,
    times: outside.map(timeOf).filter((time) => time !== null),
    activities: outside.map(activityOf).filter((activity) => activity !== null),
  };
}

/** 記録のコメントでなければ null。書き手を信じてよいかは決めない */
export function findingsComment(event: string, payload: unknown): FindingsComment | null {
  const comment = recordComment(event, payload, MARKER);
  if (comment === null) return null;
  const { lines, ...rest } = comment;
  return { ...rest, ...recordsIn(lines) };
}
