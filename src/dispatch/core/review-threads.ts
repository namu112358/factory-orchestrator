/**
 * PR の未解決のレビューのスレッドを GraphQL の答えから読み、第三者役の判定の対象を選ぶ（docs/design/worker.md の
 * 「判定の要るレビューのスレッド」）。
 */
import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { isQueueHead } from "../../github/core/queue-pulls.ts";
import { present, rows, text } from "../../github/core/schema.ts";

/** 1 度に読むスレッドと、スレッドごとのコメントの数（GraphQL の 1 回の節の上限に収める） */
const THREADS = 50;
const COMMENTS = 100;

const COMMENT_FIELDS =
  "fullDatabaseId createdAt lastEditedAt url body author { type: __typename login }";

export const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isDraft isCrossRepository title body headRefName headRefOid baseRefOid
      author { type: __typename login }
      reviewThreads(first: ${THREADS}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line diffSide
          comments(first: ${COMMENTS}) {
            pageInfo { hasNextPage }
            nodes { ${COMMENT_FIELDS} }
          }
        }
      }
    }
  }
}`;

/** 消えたアカウントは null */
const authorShape = v.nullable(record({ type: v.string(), login: v.string() }));

/** GraphQL の BigInt は文字列で届く */
const bigId = v.pipe(
  v.union([v.string(), v.number()]),
  v.transform(Number),
  v.safeInteger(),
  v.minValue(1),
);

const time = v.pipe(v.string(), v.transform(Date.parse), v.finite());

const commentShape = record({
  fullDatabaseId: bigId,
  createdAt: time,
  lastEditedAt: v.nullable(time),
  url: v.string(),
  body: v.string(),
  author: authorShape,
});

const threadShape = record({
  id: v.pipe(v.string(), v.minLength(1)),
  isResolved: v.boolean(),
  isOutdated: v.boolean(),
  path: v.string(),
  line: v.nullable(v.number()),
  diffSide: v.string(),
  comments: record({
    pageInfo: record({ hasNextPage: v.boolean() }),
    nodes: v.pipe(v.array(commentShape), v.minLength(1)),
  }),
});

const answerShape = record({
  errors: v.optional(v.undefined()),
  data: record({
    repository: record({
      pullRequest: record({
        state: v.string(),
        isDraft: v.boolean(),
        isCrossRepository: v.boolean(),
        title: v.string(),
        body: v.string(),
        headRefName: v.string(),
        headRefOid: v.string(),
        baseRefOid: v.string(),
        author: authorShape,
        reviewThreads: record({
          pageInfo: record({ hasNextPage: v.boolean(), endCursor: text }),
          nodes: rows(threadShape),
        }),
      }),
    }),
  }),
});

/** 1 つのスレッドの、初めのコメントから（控えに残さなかった文を読み直すとき） */
export const THREAD_COMMENTS_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread { isResolved comments(first: ${COMMENTS}) { nodes { ${COMMENT_FIELDS} } } }
  }
}`;

const goneShape = record({
  errors: v.pipe(v.array(record({ type: v.literal("NOT_FOUND") })), v.minLength(1)),
});

const commentsAnswerShape = record({
  errors: v.optional(v.undefined()),
  data: record({
    node: v.nullable(
      record({
        isResolved: v.fallback(v.nullable(v.boolean()), null),
        comments: record({ nodes: v.array(commentShape) }),
      }),
    ),
  }),
});

type Author = v.InferOutput<typeof authorShape>;
type Answer = v.InferOutput<typeof answerShape>["data"]["repository"]["pullRequest"];

/** 書いた人の種類。gone: 消えたアカウント */
export type WriterKind = "bot" | "person" | "gone";

/** author: ログイン名（bot と消えたアカウントは null）。at・editedAt（書き換えていなければ null）は UNIX 時刻のミリ秒 */
type ThreadComment = {
  id: number;
  author: string | null;
  by: WriterKind;
  at: number;
  editedAt: number | null;
  url: string;
  body: string;
};

/** finding: 指摘（スレッドの初めのコメント）。line は頭の commit の行。古くなったスレッドと、消した行への指摘では null のことがある */
export type ReviewThread = {
  id: string;
  path: string;
  line: number | null;
  outdated: boolean;
  finding: ThreadComment;
  replies: ThreadComment[];
};

/**
 * unreadable: 形の合わないものと、コメントを最後まで読めなかったもの（最後の返信が分からないので、対象にしない）の数。
 * next: 次のページ。無ければ null
 */
export type ThreadsPage = {
  judged: boolean;
  draft: boolean;
  title: string;
  /** PR の本文 */
  body: string;
  headSha: string;
  baseSha: string;
  threads: ReviewThread[];
  unreadable: number;
  next: string | null;
};

const person = (author: Author): string | null => (author?.type === "User" ? author.login : null);

function kindOf(author: Author): WriterKind {
  if (author === null) return "gone";
  return author.type === "Bot" ? "bot" : "person";
}

/** GraphQL は、bot のログイン名を `[bot]` 無しで返す */
const accountName = (author: Author): string | null =>
  author?.type === "Bot" ? `${author.login}[bot]` : (author?.login ?? null);

/** 機械の PR を外すときは、作者も見る。人や AI が、ブランチの名前だけで判定から抜けられないように */
const isMachinePull = ({ author, headRefName: head }: Answer): boolean =>
  isQueueHead(accountName(author), head) ||
  (author?.type === "Bot" && head.startsWith("release-please--"));

const commentOf = (c: v.InferOutput<typeof commentShape>): ThreadComment => ({
  id: c.fullDatabaseId,
  author: person(c.author),
  by: kindOf(c.author),
  at: c.createdAt,
  editedAt: c.lastEditedAt,
  url: c.url,
  body: c.body,
});

/** resolved: 今、閉じているか。分からなければ null */
export type ThreadNow = { resolved: boolean | null; comments: ThreadComment[] };

/** 今のスレッド。消えていれば gone、誤りの付いた答えは null */
export function threadNowOf(answer: unknown): ThreadNow | "gone" | null {
  if (v.is(goneShape, answer)) return "gone";
  const parsed = v.safeParse(commentsAnswerShape, answer);
  if (!parsed.success) return null;
  const { node } = parsed.output.data;
  return node === null
    ? "gone"
    : { resolved: node.isResolved, comments: node.comments.nodes.map(commentOf) };
}

/** 差分の左側（消した行）への指摘の line は、変える前のファイルの行なので、頭の commit の行としては使えない */
const headLineOf = ({ line, diffSide }: v.InferOutput<typeof threadShape>): number | null =>
  diffSide === "LEFT" ? null : line;

function threadOf(thread: v.InferOutput<typeof threadShape>) {
  const { id, path, isOutdated, comments } = thread;
  const [finding, ...replies] = comments.nodes.map(commentOf);
  if (finding === undefined) return [];
  return [{ id, path, line: headLineOf(thread), outdated: isOutdated, finding, replies }];
}

/** 誤りの付いた答えと、欠けのある答えは null */
export function threadsPageOf(answer: unknown): ThreadsPage | null {
  const parsed = v.safeParse(answerShape, answer);
  if (!parsed.success) return null;
  const pull = parsed.output.data.repository.pullRequest;
  const { nodes, pageInfo } = pull.reviewThreads;
  const open = nodes.filter((t) => t?.isResolved !== true);
  const whole = open.filter(present).filter((t) => !t.comments.pageInfo.hasNextPage);
  return {
    judged: pull.state === "OPEN" && !pull.isCrossRepository && !isMachinePull(pull),
    draft: pull.isDraft,
    title: pull.title,
    body: pull.body,
    headSha: pull.headRefOid,
    baseSha: pull.baseRefOid,
    threads: whole.flatMap(threadOf),
    unreadable: open.length - whole.length,
    next: pageInfo.hasNextPage ? pageInfo.endCursor : null,
  };
}

/**
 * 書き込みの権限を聞く、返信した人（小文字）。bot は聞かない（オーケストレーターの App の返信は第三者役のもの。自動の回の返信は、
 * 起動した人の名前で付く）
 */
export const repliersOf = (threads: readonly ReviewThread[]): string[] => [
  ...new Set(
    threads
      .flatMap((t) => t.replies.map((r) => r.author))
      .filter(present)
      .map((login) => login.toLowerCase()),
  ),
];

/**
 * 返信してからこの間は対象にしない。別のきっかけ（検査の終わりなど）で読んだときに、push の前の頭で対象にしないため。
 * 頼みの遅れ（REVIEW_THREADS_DELAY_SECONDS）より短くするのは、時計のずれで、返信のきっかけの頼みまで飛ばさないため
 */
const REPLY_SETTLE_MS = 4 * 60_000;

/** lastReply: 数える返信のうち最後のものの ID。無ければ NO_REPLY */
export type ThreadTarget = { thread: string; lastReply: number };

/** D1 の一意の列に入れるので null にしない（SQLite は NULL どうしを別のものとみなし、同じ対象が 2 度入る） */
export const NO_REPLY = 0;

/** 数える返信（書き込みの権限のある人のもの）のうち、最後のもの */
const lastCounted = ({ replies }: ReviewThread, writers: ReadonlySet<string>) =>
  replies.findLast((r) => r.author !== null && writers.has(r.author.toLowerCase()));

export const lastReplyOf = (thread: ReviewThread, writers: ReadonlySet<string>): number =>
  lastCounted(thread, writers)?.id ?? NO_REPLY;

/**
 * 判定の対象。writers は、書き込みの権限のある人（小文字）。ほかの人の返信は、無いものとして扱う。
 * passed: 頭の commit で、門のチェックが全部通ったか
 */
export function threadTargets(
  { draft, threads }: Pick<ThreadsPage, "draft" | "threads">,
  { writers, passed, now }: { writers: ReadonlySet<string>; passed: boolean; now: number },
): ThreadTarget[] {
  if (draft && !passed) return [];
  return threads.flatMap((thread) => {
    const last = lastCounted(thread, writers);
    const due = last === undefined ? passed : last.at + REPLY_SETTLE_MS <= now;
    return due ? [{ thread: thread.id, lastReply: last?.id ?? NO_REPLY }] : [];
  });
}
