import { THREAD_JUDGE_GUIDE } from "../flow/guides.ts";
import { bodyIssues } from "../github/core/linked.ts";
import {
  REVIEW_THREADS_DELAY_SECONDS,
  type ReviewThreadsRequest,
} from "../github/core/review-threads-request.ts";
import { type ReviewThread, type ThreadsPage } from "../github/core/review-threads.ts";
import { ENV_NAMES } from "../repository/core/env-names.ts";
import { sha256 } from "./claim-store.ts";
import { secretValues } from "./core/kept-text.ts";
import { lastReplyOf } from "./core/review-threads.ts";
import {
  type Answered,
  codeAround,
  type HeadFile,
  headFileOf,
  type JudgeMaterial,
  judgeMaterial,
  keptTexts,
  markOf,
  type Seen,
  settled,
  threadInstructions,
} from "./core/thread-judge.ts";
import { type ThreadPostRequest, threadPostOf } from "./core/thread-post.ts";
import type { Deps } from "./deps.ts";
import type { GithubAsk } from "./github-ask.ts";
import { diffOf, issuesOf, MAX_ISSUES } from "./pull-risk-read.ts";
import { readThreads, writersOf } from "./review-threads-read.ts";
import {
  type JudgedBy,
  noteJudgments,
  noteUndecided,
  openThreads,
  releaseThreads,
} from "./thread-judge-store.ts";

/** 1 つの PR のスレッドの判定の、どちら（Routine・Claude API）でしても同じ所: 材料を読む・答えを待つ間の変化を確かめる・残す */

export type JudgeRun = { env: Env; d: Deps; ask: GithubAsk; pr: number; batch: string };

export type OpenBatch = { page: ThreadsPage; sha: string; threads: ReviewThread[] };

/** 判定し直すスレッドを探す頼み。積めなくても、found のものは PR の次のきっかけで拾う */
export async function searchAgain({ env, pr }: Pick<JudgeRun, "env" | "pr">): Promise<void> {
  const body: ReviewThreadsRequest = { kind: "review-threads", pr };
  try {
    await env.GITHUB_SYNC_QUEUE.sendBatch([{ body, delaySeconds: REVIEW_THREADS_DELAY_SECONDS }]);
  } catch (error) {
    console.error("判定し直すスレッドを探す頼みを積めませんでした", pr, error);
  }
}

type Released = { found: string[]; moved: string[] };

async function release(run: JudgeRun, released: Released): Promise<void> {
  if (released.found.length + released.moved.length === 0) return;
  await releaseThreads(run.env, { batch: run.batch, now: run.d.now() }, released);
  await searchAgain(run);
}

/**
 * まだ判定していないスレッドの今の姿。頭の commit が替わったか、PR が閉じたか、どれも片付いていれば null（探し直しに回す）。
 * 対象にした後に返信が増えたスレッドも外す。その返信の分が別の対象になるので、ここで判定すると、同じやり取りを 2 度判定する
 */
export async function openBatch(run: JudgeRun): Promise<OpenBatch | null> {
  const { sha, threads: asked } = await openThreads(run.env, run.batch);
  if (asked.size === 0) return null;
  const page = await readThreads(run.env, run.pr, run.ask);
  const same = page.judged && page.headSha === sha;
  const open = same ? page.threads.filter((t) => asked.has(t.id)) : [];
  const writers = await writersOf(run.env, open);
  const threads = open.filter((t) => lastReplyOf(t, writers) === asked.get(t.id));
  const here = new Set(threads.map((t) => t.id));
  await release(run, { found: [], moved: [...asked.keys()].filter((id) => !here.has(id)) });
  return threads.length === 0 ? null : { page, sha, threads };
}

const NOT_FOUND = [404];

type Asking = Pick<JudgeRun, "ask">;

async function headFile({ ask }: Asking, path: string, ref: string): Promise<HeadFile> {
  const params = { path, ref, mediaType: { format: "raw" } };
  return headFileOf(await ask("GET /repos/{owner}/{repo}/contents/{path}", params, NOT_FOUND));
}

export async function headFiles(
  run: Asking,
  sha: string,
  threads: readonly Pick<ReviewThread, "path">[],
): Promise<Map<string, HeadFile>> {
  const paths = [...new Set(threads.map((t) => t.path))];
  const files = new Map<string, HeadFile>();
  for (const path of paths) files.set(path, await headFile(run, path, sha));
  // 中身を読む権限が無いときも 404 になる。「消えた」と取り違えて閉じないよう、commit を読めることを確かめる
  if ([...files.values()].some((file) => "gone" in file))
    await run.ask("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { commit_sha: sha });
  return files;
}

export async function materialOf(
  run: JudgeRun,
  { page, sha, threads }: OpenBatch,
): Promise<JudgeMaterial> {
  const linked = bodyIssues(page.body, run.env.GITHUB_REPOSITORY);
  return judgeMaterial({
    pull: { number: run.pr, title: page.title },
    issues: await issuesOf(run.ask, linked),
    moreIssues: linked.length > MAX_ISSUES,
    threads,
    files: await headFiles(run, sha, threads),
    diff: await diffOf(run.ask, run.pr),
  });
}

export const GUIDE: string = THREAD_JUDGE_GUIDE;

/** 判定の手順の版。文を直すと、手で上げなくても変わる */
export const guideVersion = async (instructions: string): Promise<string> =>
  new Uint8Array(await sha256(instructions)).toHex().slice(0, 12);

const SECRETS: ReadonlySet<string> = new Set(
  ENV_NAMES.filter(({ kind }) => kind === "secret").map(({ name }) => name),
);

/** 残す文から伏せる、環境の秘密の値 */
export const secretsOf = (env: Env): string[] =>
  secretValues(env as unknown as Record<string, unknown>, SECRETS);

/** 控えの前後の行のために読む。読めなくても、判定は残す */
async function filesToKeep(
  run: JudgeRun,
  sha: string,
  threads: readonly ReviewThread[],
): Promise<Map<string, HeadFile>> {
  try {
    return await headFiles(run, sha, threads);
  } catch (error) {
    console.error("判定の控えに残すファイルを読めませんでした", run.pr, error);
    return new Map();
  }
}

type Reply = { sha: string; seen: readonly Seen[]; answers: Map<string, Answered> };

/** 見せたときと、頭の commit もやり取りも同じスレッドだけを used に入れる */
function splitSeen(page: ThreadsPage, { sha, seen }: Reply) {
  const same = page.judged && page.headSha === sha;
  const now = new Map(same ? page.threads.map((t) => [t.id, t]) : []);
  const used: { seen: Seen; thread: ReviewThread }[] = [];
  const released: Released = { found: [], moved: [] };
  for (const one of seen) {
    const thread = now.get(one.thread);
    if (thread === undefined) released.moved.push(one.thread);
    else if (markOf(thread) === one.mark) used.push({ seen: one, thread });
    else released.found.push(one.thread);
  }
  return { used, released };
}

/** 判定を D1 に残し終えるまで待たせる */
const POST_DELAY_SECONDS = 30;

/**
 * 判定をスレッドに書く頼み。書く文は秘密らしい名前を含みうるので、D1 に置かず、頼みに載せる。判定を残す前に積み、積めなければ投げる
 * （残した後では、積み損ねた文を作り直せない）。残せなかった判定の頼みは、印が合わないので、受け手が捨てる
 */
async function askPosts(env: Env, posts: readonly ThreadPostRequest[]): Promise<void> {
  // まとめて送ると、1 度に送れる大きさを超えることがある
  for (const post of posts)
    await env.GITHUB_SYNC_QUEUE.send(post, { delaySeconds: POST_DELAY_SECONDS });
}

/** 答えを受けて残す。待つ間に頭の commit か返信が替わったスレッドの答えは使わず、判定し直しに回す */
export async function keepAnswers(run: JudgeRun, reply: Reply, judgedBy: JudgedBy): Promise<void> {
  const { env, d, batch, pr } = run;
  const page = await readThreads(env, pr, run.ask);
  const { used, released } = splitSeen(page, reply);
  await release(run, released);
  const answered = used.flatMap(({ seen, thread }) => {
    const answer = reply.answers.get(thread.id);
    if (answer === undefined) return [];
    const postId = crypto.randomUUID();
    return [{ thread, seen, postId, settled: settled(answer, seen.whole) }];
  });
  const files = await filesToKeep(
    run,
    reply.sha,
    answered.map(({ thread }) => thread),
  );
  const secrets = secretsOf(env);
  await askPosts(
    env,
    answered.map((one) => threadPostOf({ pr, sha: reply.sha, ...one }, secrets)),
  );
  const now = d.now();
  await noteJudgments(
    env,
    {
      baseSha: page.baseSha,
      batch,
      now,
      guide: await guideVersion(threadInstructions(GUIDE)),
      judgedBy,
    },
    answered.map((one) => {
      const code = codeAround(files.get(one.thread.path), one.thread.line);
      return { ...one, texts: keptTexts({ ...one, code }, secrets) };
    }),
  );
  if (answered.length < used.length) await noteUndecided(env, { batch, now }, "unusable");
}
