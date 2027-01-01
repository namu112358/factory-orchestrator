import {
  REVIEW_THREADS_QUERY,
  type ReviewThread,
  type ThreadsPage,
  threadsPageOf,
} from "../github/core/review-threads.ts";
import { directorOf } from "../repository/scope.ts";
import { RETRY, Unanswered } from "./app-github.ts";
import { repliersOf } from "./core/review-threads.ts";
import type { GithubAsk } from "./github-ask.ts";

/** PR の未解決のレビューのスレッドを GitHub から読む所（対象を見つけるときと、判定するときが使う） */

async function readPage(
  env: Env,
  pr: number,
  ask: GithubAsk,
  after: string | null,
): Promise<ThreadsPage> {
  const [owner, name] = env.GITHUB_REPOSITORY.split("/");
  const variables = { owner, name, number: pr, after };
  const page = threadsPageOf(
    await ask("POST /graphql", { query: REVIEW_THREADS_QUERY, variables }),
  );
  if (page === null) throw new Unanswered(RETRY);
  return page;
}

/** 全部のページ。読んでいる間に頭の commit が替われば、違う版のスレッドを混ぜないよう、受け直す */
export async function readThreads(env: Env, pr: number, ask: GithubAsk): Promise<ThreadsPage> {
  let all = await readPage(env, pr, ask, null);
  while (all.judged && all.next !== null) {
    const page = await readPage(env, pr, ask, all.next);
    if (page.headSha !== all.headSha) throw new Unanswered(RETRY);
    all = {
      ...page,
      threads: [...all.threads, ...page.threads],
      unreadable: all.unreadable + page.unreadable,
    };
  }
  return all;
}

/** 書き込みの権限があるか。聞けなければ受け直す（権限のある人を、無い人として扱わない） */
export async function canWrite(env: Env, login: string): Promise<boolean> {
  const { writer } = await directorOf(env).isWriter(login);
  if (writer === null) throw new Unanswered(RETRY);
  return writer;
}

/** 返信した人のうち、書き込みの権限のある人（小文字） */
export async function writersOf(env: Env, threads: readonly ReviewThread[]): Promise<Set<string>> {
  const writers = new Set<string>();
  for (const login of repliersOf(threads)) {
    if (await canWrite(env, login)) writers.add(login);
  }
  return writers;
}
