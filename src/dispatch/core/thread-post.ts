import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { masked } from "./kept-text.ts";
import type { ReviewThread, ThreadsPage } from "./review-threads.ts";
import { markOf, type Seen, type Settled } from "./thread-judge.ts";

/** 第三者役の判定を、レビューのスレッドに書く頼みと、書く文・書くかどうかの判定（docs/design/worker.md の「判定をスレッドに書く」） */

/** id: 判定ごとの印（review_thread_targets.post_id）・comment: 返信する先（指摘のコメント）・mark: 判定させたやり取りの印 */
const ThreadPostSchema = record({
  kind: v.literal("thread-post"),
  id: v.pipe(v.string(), v.uuid()),
  pr: positiveInt,
  sha: v.string(),
  thread: v.string(),
  comment: positiveInt,
  mark: v.string(),
  reason: v.string(),
  instruction: v.nullable(v.string()),
});
export type ThreadPostRequest = v.InferOutput<typeof ThreadPostSchema>;

export const isThreadPostRequest = (x: unknown): x is ThreadPostRequest =>
  v.is(ThreadPostSchema, x);

/**
 * AI の文は、だれでも書ける指摘と返信を読んで作られる。App の名前で書くと、ほかの bot への指図（`@名前`・行の頭の `/`）が効き、画像や HTML は
 * 見ただけで外へつながるので、見えない字を挟んで、ただの文にする
 */
const inert = (text: string): string =>
  text.replaceAll(/@|<|!(?=\[)|^[ \t]*(?=\/)/gmu, (found) => `${found}\u200B`);

type Judged = {
  pr: number;
  sha: string;
  thread: ReviewThread;
  seen: Seen;
  postId: string;
  settled: Settled;
};

/** secrets: 伏せる、環境の秘密の値 */
export function threadPostOf(
  { pr, sha, thread, seen, postId, settled }: Judged,
  secrets: readonly string[],
): ThreadPostRequest {
  const safe = (text: string) => inert(masked(text, secrets));
  const { reason, instruction } = settled;
  return {
    kind: "thread-post",
    id: postId,
    pr,
    sha,
    thread: thread.id,
    comment: thread.finding.id,
    mark: seen.mark,
    reason: safe(reason),
    instruction: instruction === null ? null : safe(instruction),
  };
}

export type Verdict = Settled["verdict"];

const MAX_INSTRUCTS = 2;

/** instructs: このスレッドに、もう返した指示の数 */
export const verdictToPost = (judged: Verdict, instructs: number): Verdict =>
  judged === "instruct" && instructs >= MAX_INSTRUCTS ? "human" : judged;

const hidden = (id: string): string => `<!-- factory-thread-judge:${id} -->`;

const HEADS: Record<Verdict, string> = {
  close: "**第三者役の判定: 片付いています**",
  instruct: "**第三者役の判定: まだ片付いていません**",
  human: "**第三者役の判定: 人の判断が要ります**",
};

/** judged: AI の判定。post: 書く判定（verdictToPost） */
export function postBody(
  { id, reason, instruction }: ThreadPostRequest,
  { judged, post }: { judged: Verdict; post: Verdict },
): string {
  const again = judged === post ? [] : [`${MAX_INSTRUCTS} 回指示しても片付いていません。`];
  const parts =
    post === "human"
      ? [`争点: ${reason}`, `おすすめ: ${instruction}`]
      : [reason, instruction ?? ""];
  return [HEADS[post], ...again, ...parts, hidden(id)].filter((part) => part !== "").join("\n\n");
}

/**
 * reply: 返信する・close: 返信はもうあるので、閉じるだけ・written: もう書き終えている・
 * moved: 判定したときから替わったので書かない
 */
type PostStep = "reply" | "close" | "written" | "moved";

/**
 * 書く直前に読んだ page から決める。自分の返信は、替わったと数えない（印は、返信するまで外に出ないので、ほかの人は先に書けない）。
 * replied: 返信したと D1 に残っている
 */
export function postStep(
  page: ThreadsPage,
  { id, sha, thread: asked, mark }: ThreadPostRequest,
  { post, replied }: { post: Verdict; replied: boolean },
): PostStep {
  const thread = page.threads.find((t) => t.id === asked);
  // 閉じた答えだけが届かなかったときも、ここに来る
  if (thread === undefined) return replied ? "written" : "moved";
  const others = thread.replies.filter((r) => !(r.by === "bot" && r.body.includes(hidden(id))));
  const own = others.length < thread.replies.length;
  if (own && post !== "close") return "written";
  const same = page.judged && page.headSha === sha;
  if (!same || markOf({ ...thread, replies: others }) !== mark) return "moved";
  return own ? "close" : "reply";
}

export const CLOSE_THREAD_MUTATION =
  "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }";

const closedShape = record({
  errors: v.optional(v.undefined()),
  data: record({
    resolveReviewThread: record({ thread: record({ isResolved: v.literal(true) }) }),
  }),
});

/** GraphQL は、断られても 200 で答える */
export const isClosed = (answer: unknown): boolean => v.is(closedShape, answer);

const forbiddenShape = record({
  errors: v.pipe(
    v.array(v.unknown()),
    v.someItem((e) => v.is(record({ type: v.literal("FORBIDDEN") }), e)),
  ),
});

export const isForbidden = (answer: unknown): boolean => v.is(forbiddenShape, answer);
