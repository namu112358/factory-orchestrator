import type * as v from "valibot";

import { finiteNumber, record } from "../../flow/core/schema.ts";
import { nonblockingItems } from "../../github/core/pulls.ts";
import {
  id,
  isoTime,
  nested,
  orNull,
  present,
  read,
  rows,
  text,
  userShape,
} from "../../github/core/schema.ts";

export type Source = "ci" | "comment" | "review" | "sonar";
type Answer = "answered" | "false-positive" | "fixed";

/** D1 の findings の 1 行（repository を除く） */
export interface Finding {
  source: Source;
  id: string;
  pr: number | null;
  tool: string;
  kind: string | null;
  path: string | null;
  sha: string | null;
  stops: 0 | 1;
  answer: Answer | null;
  url: string;
  at: number;
}

/** レビュー役が指摘に書く種類（`.pullfrog/review.md` の「種類を書く」と同じ） */
export const REVIEW_KINDS: readonly string[] = [
  "判定の抜け",
  "外のサービスの動き",
  "文書との食い違い",
  "テスト不足",
  "範囲の外",
  "秘密の値",
  "検査を弱める",
  "好み",
  "ほか",
];

/** 囲み・太字を付けて書かれることもある */
const KIND_LINE = new RegExp(`種類[*\`\\s]*[:：][*\`\\s]*(?<kind>${REVIEW_KINDS.join("|")})`, "u");

const reviewKind = (body: string): string | null => KIND_LINE.exec(body)?.groups?.["kind"] ?? null;

/** 規則の名前に見えるものだけ残す。テストの名前や文章には、中身が混ざりうる */
const RULE = /^[\w@./:()-]{1,80}$/u;

/** 落ちた検査をまとめた注釈（.github/workflows/ci.yml の「落ちた検査をまとめる」） */
const SUMMARY = /^落ちた検査: (?<tool>[\w-]{1,40})$/u;

const NODE_TEST = "node:test";

const TITLES: readonly { pattern: RegExp; tool: string }[] = [
  // 複雑さの題の終わりの (high) などは重さなので、規則の名前に入れない
  { pattern: /^Fallow: (?<kind>.+?)(?: \(\w+\))?$/u, tool: "fallow" },
  { pattern: /^Qlty: (?<kind>.+)$/u, tool: "qlty" },
  { pattern: /Knip \/ (?<kind>.+)$/u, tool: "knip" },
  { pattern: /^(?<kind>[\w-]+\([\w/-]+\))$/u, tool: "oxlint" },
  { pattern: /^(?<kind>node:test)$/u, tool: "test" },
  { pattern: /^(?<kind>.+\.test\.tsx?) > /u, tool: "test" },
];

const ruleName = (kind: string): string | null => {
  const name = kind.trim().replaceAll(" ", "-");
  return RULE.test(name) ? name : null;
};

/**
 * 注釈の題から、検査と規則の名前。知らない形は、チェックの名前と、規則に見える題だけにする。知らない題の空白は `-` に替えない
 * （英語の文が、規則に見える形で残ってしまう）
 */
export function toolOf(title: string, check: string): { tool: string; kind: string | null } {
  const summary = SUMMARY.exec(title)?.groups?.["tool"];
  if (summary !== undefined) return { tool: summary, kind: "failed" };
  for (const { pattern, tool } of TITLES) {
    const kind = pattern.exec(title)?.groups?.["kind"];
    if (kind !== undefined) return { tool, kind: ruleName(kind) };
  }
  return { tool: ruleName(check) ?? "other", kind: RULE.test(title) ? title : null };
}

const annotationShape = record({ path: text, annotation_level: text, title: text });

export interface FailedCheck {
  id: number;
  pr: number | null;
  sha: string | null;
  name: string;
  at: number;
}

const checkUrl = (repository: string, check: FailedCheck): string =>
  `https://github.com/${repository}/runs/${check.id}`;

/** 落ちたチェックの注釈（`GET /repos/{owner}/{repo}/check-runs/{id}/annotations`）。題の無いものは、終わりの番号だけなので数えない */
export function annotationFindings(
  json: unknown,
  check: FailedCheck,
  repository: string,
): Finding[] {
  return (read(rows(annotationShape), json) ?? []).flatMap((row, index) => {
    if (row === null || row.annotation_level !== "failure" || !row.title) return [];
    const { tool, kind } = toolOf(row.title, check.name);
    // node:test の題はどれも同じなので、Vitest と同じくテストのファイルで分ける
    const rule = kind === NODE_TEST ? ruleName(row.path ?? "") : kind;
    return {
      source: "ci",
      id: `${check.id}:${index}`,
      pr: check.pr,
      tool,
      kind: rule,
      // まとめの注釈は場所を持たず、GitHub が .github と返す
      path: row.path === ".github" ? null : row.path,
      sha: check.sha,
      stops: 1,
      answer: null,
      url: checkUrl(repository, check),
      at: check.at,
    };
  });
}

const commentShape = record({
  id,
  in_reply_to_id: id,
  path: text,
  original_commit_id: text,
  body: text,
  user: userShape,
  html_url: text,
  pull_request_url: text,
  created_at: isoTime,
  updated_at: isoTime,
});

const FALSE_POSITIVE = /^\s*誤検知(?:です|と見て|[。:：（])/u;
/** Pullfrog の印。P0・P1 は止める指摘 */
const STOPS = /alt="P[01]"/u;

const numberAtEnd = (url: string | null): number | null => {
  const number = Number(url?.split("/").at(-1));
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};

export interface Comments {
  findings: Finding[];
  /** 返事の付いた指摘（元のコメントの ID ごと） */
  answers: { id: string; answer: Answer }[];
  /** 次の回に、ここから読む */
  until: number | null;
}

type Comment = v.InferOutput<typeof commentShape>;

const stopsOf = (body: string): 0 | 1 => (STOPS.test(body) ? 1 : 0);

const toolName = (reviewer: string): string => reviewer.replace(/\[bot\]$/u, "");

const findingOf = (c: Comment, reviewer: string): Finding[] => {
  if (c.id === null || c.html_url === null || c.created_at === null) return [];
  const body = c.body ?? "";
  return [
    {
      source: "comment",
      id: String(c.id),
      pr: numberAtEnd(c.pull_request_url),
      tool: toolName(reviewer),
      kind: reviewKind(body),
      path: c.path,
      // commit_id は push のたびに動くので、付いたときの commit を読む
      sha: c.original_commit_id,
      stops: stopsOf(body),
      answer: null,
      url: c.html_url,
      at: c.created_at,
    },
  ];
};

const answerOf = (body: string): Answer =>
  FALSE_POSITIVE.test(body) ? "false-positive" : "answered";

/** 行への指摘（`GET /repos/{owner}/{repo}/pulls/comments`。更新の古い順）。reviewer が書いたものだけを指摘と数える */
export function commentFindings(json: unknown, reviewer: string): Comments {
  const comments = (read(rows(commentShape), json) ?? []).filter(present);
  const times = comments.map(({ updated_at }) => updated_at).filter(present);
  const byReviewer = ({ user }: Comment): boolean => user.login === reviewer;
  return {
    findings: comments
      .filter((c) => byReviewer(c) && c.in_reply_to_id === null)
      .flatMap((c) => findingOf(c, reviewer)),
    answers: comments
      .filter((c) => !byReviewer(c) && c.in_reply_to_id !== null)
      .map((c) => ({ id: String(c.in_reply_to_id), answer: answerOf(c.body ?? "") })),
    until: times.length === 0 ? null : Math.max(...times),
  };
}

export interface ReadReview {
  id: number;
  pr: number;
  sha: string | null;
  at: number;
}

const FILE_LINK = /\/blob\/[0-9a-f]{40}\/(?<path>[^#)\s?]+)/u;

/** 止めない指摘（レビューの本文の `### Non-blocking` の下の、上の段の項目） */
export function reviewFindings(
  json: unknown,
  review: ReadReview,
  { repository, reviewer }: { repository: string; reviewer: string },
): Finding[] {
  const body = read(record({ body: text }), json)?.body ?? "";
  return nonblockingItems(body).map((item, index) => ({
    source: "review",
    id: `${review.id}:${index}`,
    pr: review.pr,
    tool: toolName(reviewer),
    kind: reviewKind(item),
    path: FILE_LINK.exec(item)?.groups?.["path"] ?? null,
    sha: review.sha,
    stops: 0,
    answer: null,
    url: `https://github.com/${repository}/pull/${review.pr}#pullrequestreview-${review.id}`,
    at: review.at,
  }));
}

const sonarShape = nested({
  issues: rows(
    record({
      key: text,
      rule: text,
      component: text,
      issueStatus: text,
      creationDate: isoTime,
    }),
  ),
  total: orNull(finiteNumber),
});

const SONAR_ANSWERS: Readonly<Record<string, Answer>> = {
  FIXED: "fixed",
  FALSE_POSITIVE: "false-positive",
  ACCEPTED: "answered",
};

/** SonarQube Cloud のプロジェクトの名前（GitHub から取り込んだときの既定の形） */
export const sonarProject = (repository: string): string => repository.replace("/", "_");

/** SonarQube Cloud の PR の指摘（`GET /api/issues/search`）。合否は Quality Gate が決めるので、1 つずつは止めない指摘と数える */
export function sonarFindings(json: unknown, pr: number, repository: string): Finding[] {
  const project = sonarProject(repository);
  return (read(sonarShape, json)?.issues ?? []).filter(present).flatMap((issue) => {
    if (issue.key === null || issue.creationDate === null) return [];
    return {
      source: "sonar",
      id: issue.key,
      pr,
      tool: "sonarqube",
      kind: issue.rule,
      path: issue.component?.split(":").at(-1) ?? null,
      sha: null,
      stops: 0,
      answer: SONAR_ANSWERS[issue.issueStatus ?? ""] ?? null,
      url: `https://sonarcloud.io/project/issues?id=${project}&pullRequest=${pr}&open=${issue.key}`,
      at: issue.creationDate,
    };
  });
}
