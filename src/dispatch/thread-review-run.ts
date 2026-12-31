import { RETRY, Unanswered } from "./app-github.ts";
import { keepText } from "./core/kept-text.ts";
import { THREAD_COMMENTS_QUERY, threadCommentsOf } from "./core/review-threads.ts";
import { codeAround, KEEP_CHARS } from "./core/thread-judge.ts";
import {
  bodiesThen,
  codeIn,
  type Reviewed,
  type ReviewText,
  type Talk,
  talkIn,
} from "./core/thread-review.ts";
import type { Deps } from "./deps.ts";
import type { GithubAsk } from "./github-ask.ts";
import { guideVersion, headFiles, secretsOf } from "./thread-judge-run.ts";
import type { JudgedBy } from "./thread-judge-store.ts";
import type { KeptReview, noteReviews, ReviewTarget } from "./thread-review-store.ts";

/** 判定の見直しの、どの種類の頼み（thread-review-stages.ts）でも同じ所: 控えから材料を作る・残さなかった文を読み直す・答えを残す形にする */

export type ReviewRun = { env: Env; d: Deps; ask: GithubAsk; batch: string };

type Kept = ReviewTarget["kept"];

/** スレッドのコメント。消えていれば gone */
type ReadThread = () => Promise<Exclude<ReturnType<typeof threadCommentsOf>, null>>;

export const threadReader =
  (ask: GithubAsk, thread: string): ReadThread =>
  async () => {
    const variables = { id: thread };
    const found = threadCommentsOf(
      await ask("POST /graphql", { query: THREAD_COMMENTS_QUERY, variables }),
    );
    if (found === null) throw new Unanswered(RETRY);
    return found;
  };

async function talkOf(
  readThread: ReadThread,
  { kept, judgedAt }: ReviewTarget,
): Promise<Talk | null> {
  const said = [
    { by: kept.findingBy, body: kept.finding },
    ...kept.replies.map(({ by, text }) => ({ by, body: text })),
  ];
  if (said.every(({ body }) => body !== null)) return talkIn(said);
  const now = await readThread();
  const then = now === "gone" ? [] : bodiesThen(now, judgedAt, said.length);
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
export async function textOf(
  ask: GithubAsk,
  target: ReviewTarget,
  readThread: ReadThread,
): Promise<ReviewText | null> {
  const { kept, sha } = target;
  const talk = await talkOf(readThread, target);
  const code = talk && (await codeOf(ask, sha, kept));
  return code && { path: kept.path, line: kept.line, ...talk, ...code };
}

/** last: もう受け直せない。受け直しても読めないなら null。受け直せるものと、ほかの失敗は投げ直す */
export const orUnread = <T>(reading: Promise<T>, last: boolean): Promise<T | null> =>
  reading.catch((error: unknown) => {
    if (!(error instanceof Unanswered)) throw error;
    if (last || error.verdict.kind !== "retry") return null;
    throw error;
  });

/** instructions: 渡した手順の文・note: その種類の結果を残す所 */
type Keeping = { instructions: string; note: typeof noteReviews };

export async function keepAnswers(
  { env, d, batch }: Pick<ReviewRun, "env" | "d" | "batch">,
  answers: readonly Reviewed[],
  { instructions, note, ...judgedBy }: Keeping & JudgedBy,
): Promise<void> {
  const secrets = secretsOf(env);
  const kept: KeptReview[] = answers.map((one) => ({
    ...one,
    reason: keepText(one.reason, secrets, KEEP_CHARS),
  }));
  const guide = await guideVersion(instructions);
  await note(env, { batch, now: d.now(), guide, ...judgedBy }, kept);
}
