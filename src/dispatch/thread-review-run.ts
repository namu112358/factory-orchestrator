import { THREAD_REVIEW_GUIDE } from "../flow/guides.ts";
import { RETRY, Unanswered } from "./app-github.ts";
import { keepText } from "./core/kept-text.ts";
import { THREAD_COMMENTS_QUERY, threadCommentsOf } from "./core/review-threads.ts";
import { codeAround, KEEP_CHARS } from "./core/thread-judge.ts";
import {
  bodiesThen,
  codeIn,
  type Reviewed,
  reviewInstructions,
  type ReviewText,
  type Shown,
  type Talk,
  talkIn,
} from "./core/thread-review.ts";
import type { Deps } from "./deps.ts";
import type { GithubAsk } from "./github-ask.ts";
import { guideVersion, headFiles, secretsOf } from "./thread-judge-run.ts";
import type { JudgedBy } from "./thread-judge-store.ts";
import {
  noteReviews,
  noteUnreadable,
  openReviews,
  type ReviewTarget,
} from "./thread-review-store.ts";

/** 判定の見直しの、どちら（Routine・Claude API）でしても同じ所: 控えから材料を作る・残さなかった文を読み直す・結果を残す */

export type ReviewRun = { env: Env; d: Deps; ask: GithubAsk; batch: string };

type Kept = ReviewTarget["kept"];

async function commentsThen(
  ask: GithubAsk,
  { thread, judgedAt }: ReviewTarget,
  count: number,
): Promise<(string | null)[]> {
  const variables = { id: thread };
  const found = threadCommentsOf(
    await ask("POST /graphql", { query: THREAD_COMMENTS_QUERY, variables }),
  );
  if (found === null) throw new Unanswered(RETRY);
  return found === "gone" ? [] : bodiesThen(found, judgedAt, count);
}

async function talkOf(ask: GithubAsk, target: ReviewTarget, kept: Kept): Promise<Talk | null> {
  const said = [
    { by: kept.findingBy, body: kept.finding },
    ...kept.replies.map(({ by, text }) => ({ by, body: text })),
  ];
  if (said.every(({ body }) => body !== null)) return talkIn(said);
  const then = await commentsThen(ask, target, said.length);
  return talkIn(said.map(({ by, body }, i) => ({ by, body: body ?? then[i] ?? null })));
}

/** null: 読み直せない・code が null: 指摘の場所が、そのときのファイルに無い */
async function codeOf(
  ask: GithubAsk,
  sha: string,
  { path, line, code, dropped }: Kept,
): Promise<Pick<ReviewText, "code"> | null> {
  if (code !== null) return { code };
  if (dropped.some(({ text, why }) => text === "code" && why === "no-code")) return { code: null };
  const files = await headFiles({ ask }, sha, [{ path }]);
  return codeIn(codeAround(files.get(path), line));
}

/** 控えから作った材料。残さなかった文だけを GitHub で読み直し、読み直せなければ null */
async function textOf(ask: GithubAsk, target: ReviewTarget): Promise<ReviewText | null> {
  const { kept, sha } = target;
  const talk = await talkOf(ask, target, kept);
  const code = talk && (await codeOf(ask, sha, kept));
  return code && { path: kept.path, line: kept.line, ...talk, ...code };
}

/** 受け直しても読めないなら null。受け直せるものと、ほかの失敗は投げ直す */
function unreadableBy(error: unknown, last: boolean): null {
  if (!(error instanceof Unanswered)) throw error;
  if (last || error.verdict.kind !== "retry") return null;
  throw error;
}

/** last: もう受け直せない。GitHub に聞けなければ、読み直せないものとして扱う */
export async function openForReview(
  { env, d, ask, batch }: ReviewRun,
  last: boolean,
): Promise<Shown[]> {
  const shown: Shown[] = [];
  const unreadable: number[] = [];
  for (const target of await openReviews(env, { batch, now: d.now() })) {
    const text = await textOf(ask, target).catch((error: unknown) => unreadableBy(error, last));
    if (text === null) unreadable.push(target.id);
    else shown.push({ id: target.id, sha: target.sha, text });
  }
  await noteUnreadable(env, { batch, now: d.now() }, unreadable);
  return shown;
}

export const REVIEW_GUIDE: string = THREAD_REVIEW_GUIDE;

export async function keepReviews(
  { env, d, batch }: Pick<ReviewRun, "env" | "d" | "batch">,
  reviews: readonly Reviewed[],
  judgedBy: JudgedBy,
): Promise<void> {
  const secrets = secretsOf(env);
  const guide = await guideVersion(reviewInstructions(REVIEW_GUIDE));
  await noteReviews(
    env,
    { batch, now: d.now(), guide, ...judgedBy },
    reviews.map((one) => ({ ...one, reason: keepText(one.reason, secrets, KEEP_CHARS) })),
  );
}
