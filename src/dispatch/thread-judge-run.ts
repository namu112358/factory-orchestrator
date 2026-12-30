import { THREAD_JUDGE_GUIDE } from "../flow/guides.ts";
import { bodyIssues } from "../github/core/linked.ts";
import {
  REVIEW_THREADS_DELAY_SECONDS,
  type ReviewThreadsRequest,
} from "../github/core/review-threads-request.ts";
import { ENV_NAMES } from "../repository/core/env-names.ts";
import { sha256 } from "./claim-store.ts";
import { secretValues } from "./core/kept-text.ts";
import type { ReviewThread, ThreadsPage } from "./core/review-threads.ts";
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
import type { Deps } from "./deps.ts";
import type { GithubAsk } from "./github-ask.ts";
import { diffOf, issuesOf, MAX_ISSUES } from "./pull-risk-read.ts";
import { readThreads } from "./review-threads-read.ts";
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
async function searchAgain({ env, pr }: JudgeRun): Promise<void> {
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

/** まだ判定していないスレッドの今の姿。頭の commit が替わったか、PR が閉じたか、どれも片付いていれば null（探し直しに回す） */
export async function openBatch(run: JudgeRun): Promise<OpenBatch | null> {
  const { sha, threads: asked } = await openThreads(run.env, run.batch);
  if (asked.length === 0) return null;
  const page = await readThreads(run.env, run.pr, run.ask);
  const same = page.judged && page.headSha === sha;
  const threads = same ? page.threads.filter((t) => asked.includes(t.id)) : [];
  const here = new Set(threads.map((t) => t.id));
  await release(run, { found: [], moved: asked.filter((id) => !here.has(id)) });
  return threads.length === 0 ? null : { page, sha, threads };
}

const NOT_FOUND = [404];

async function headFile({ ask }: JudgeRun, path: string, ref: string): Promise<HeadFile> {
  const params = { path, ref, mediaType: { format: "raw" } };
  return headFileOf(await ask("GET /repos/{owner}/{repo}/contents/{path}", params, NOT_FOUND));
}

async function headFiles(
  run: JudgeRun,
  sha: string,
  threads: readonly ReviewThread[],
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
const guideVersion = async (): Promise<string> =>
  new Uint8Array(await sha256(threadInstructions(GUIDE))).toHex().slice(0, 12);

const SECRETS: ReadonlySet<string> = new Set(
  ENV_NAMES.filter(({ kind }) => kind === "secret").map(({ name }) => name),
);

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

/** 答えを受けて残す。待つ間に頭の commit か返信が替わったスレッドの答えは使わず、判定し直しに回す */
export async function keepAnswers(run: JudgeRun, reply: Reply, judgedBy: JudgedBy): Promise<void> {
  const { env, d, batch, pr } = run;
  const page = await readThreads(env, pr, run.ask);
  const { used, released } = splitSeen(page, reply);
  await release(run, released);
  const answered = used.flatMap(({ seen, thread }) => {
    const answer = reply.answers.get(thread.id);
    return answer === undefined ? [] : [{ thread, settled: settled(answer, seen.whole) }];
  });
  const files = await filesToKeep(
    run,
    reply.sha,
    answered.map(({ thread }) => thread),
  );
  const secrets = secretValues(env as unknown as Record<string, unknown>, SECRETS);
  const now = d.now();
  await noteJudgments(
    env,
    { baseSha: page.baseSha, batch, now, guide: await guideVersion(), judgedBy },
    answered.map((one) => {
      const code = codeAround(files.get(one.thread.path), one.thread.line);
      return { ...one, texts: keptTexts({ ...one, code }, secrets) };
    }),
  );
  if (answered.length < used.length) await noteUndecided(env, { batch, now }, "unusable");
}
