/**
 * マージの決まり（`.mergify.yml`）を PR に当て、App の名前でチェックを書く頼みの受け手（積むのは受け口と毎時の突き合わせ）
 */
import { isShadow } from "../director/contract.ts";
import { CHECK_NAME, UNREADABLE, type Verdict } from "../github/core/merge-protections.ts";
import type { ProtectionsCheckRequest } from "../github/core/protections-check.ts";
import {
  changesConfig,
  headsToJudge,
  NotFound,
  numbersAt,
  type Read,
  verdictOf,
} from "../github/pull-verdict.ts";
import { usesTrunkMergeProtection } from "../repository/repository.ts";
import { appGithub, RETRY, Unanswered } from "./app-github.ts";
import { type GithubVerdict, writeResult } from "./core/dispatch.ts";
import { answerIn, protectionsCheckRun, sameAnswer, splitChecks } from "./core/protections.ts";
import type { Deps } from "./deps.ts";
import { enqueueReady } from "./trunk-enqueue.ts";

/** 書いた後に読み直して、答えが替わっていれば書き直す回数。これでも替わり続ければ、後で受け直す */
const PASSES = 2;

type Github = {
  read: Read;
  /** この App の今の答え */
  answer: (sha: string) => Promise<ReturnType<typeof answerIn>>;
  write: (sha: string, verdict: Verdict) => Promise<GithubVerdict>;
};

async function githubFor(env: Env, attempts: number, d: Deps): Promise<Github> {
  const { ask, appId } = await appGithub(env, attempts, d);
  const read = async <T>(path: string, query: Record<string, string> = {}): Promise<T> => {
    const { status, verdict, body } = await ask(`GET /repos/{owner}/{repo}/${path}`, query);
    if (status === 404) throw new NotFound(path);
    if (verdict.kind !== "ok") throw new Unanswered(verdict);
    return body as T;
  };
  return {
    read,
    answer: async (sha) => {
      const query = { check_name: CHECK_NAME, per_page: "100" };
      return answerIn(await read(`commits/${sha}/check-runs`, query), appId);
    },
    write: async (sha, verdict) =>
      (await ask("POST /repos/{owner}/{repo}/check-runs", protectionsCheckRun(sha, verdict)))
        .verdict,
  };
}

/** 書いた後にもう一度判定する。読んでから書くまでに PR が替わると、後の頼みの答えを、先の頼みの古い答えが上書きするため。書き終えた答えを返す */
async function writeUntilSame(
  { read, answer, write }: Github,
  sha: string,
): Promise<Verdict | null> {
  for (let pass = 0; ; pass++) {
    const verdict = await verdictOf(read, sha);
    if (verdict === null || sameAnswer(await answer(sha), verdict)) return verdict;
    if (pass === PASSES) throw new Unanswered(RETRY);
    const written = await write(sha, verdict);
    if (written.kind !== "ok") throw new Unanswered(written);
  }
}

/**
 * 「判定できない」を書く commit か。もう書いてあれば書かない（書くとチェックの組の終わりの出来事が届き、読めない設定のままだと、
 * 書き続ける）。PR の無い commit（main など）にも書かない。PR の一覧を読めなければ、前に答えを書いた commit にだけ書く
 * （PR の無い commit に書いた答えは、後で消せない）。前の答えも読めなければ、古い success があるかもしれないので書く
 */
async function needsUnreadable({ read, answer }: Github, sha: string): Promise<boolean> {
  const pulls = await numbersAt(read, sha).catch(() => null);
  if (pulls?.length === 0) return false;
  const before = await answer(sha).catch(() => null);
  if (before === undefined) return pulls !== null;
  return before === null || !sameAnswer(before, UNREADABLE);
}

/** 確かめ終えずに抜けるときは、前に書いた success を残さないように「判定できない」を書く */
async function settle(github: Github, sha: string): Promise<Verdict | null> {
  try {
    return await writeUntilSame(github, sha);
  } catch (error) {
    if (!(await needsUnreadable(github, sha))) throw error;
    const written = await github.write(sha, UNREADABLE);
    throw written.kind === "retry" ? new Unanswered(written) : error;
  }
}

/** キューに 1 度に積める数の上限 */
const BATCH = 100;
/** 1 件の判定で GitHub を 12 回から 25 回ほど読む。Workers の無料の枠は、外への呼び出しが 1 回の起動で 50 回までなので、間を空けて分ける */
const APART_SECONDS = 10;

async function askApart(env: Env, shas: readonly string[], first: number): Promise<void> {
  const requests = shas.map((sha, i) => ({
    body: { kind: "protections-check", sha } satisfies ProtectionsCheckRequest,
    delaySeconds: (first + i) * APART_SECONDS,
  }));
  for (let i = 0; i < requests.length; i += BATCH)
    await env.GITHUB_SYNC_QUEUE.sendBatch(requests.slice(i, i + BATCH));
}

/** 1 回の起動で判定する commit を 1 つにし、ほかは積み直す。積み直せなければ、受けた頼みを全部そのまま返す */
export async function oneProtectionsCheck<M extends { body: unknown; ack: () => void }>(
  messages: readonly M[],
  env: Env,
): Promise<readonly M[]> {
  const { now, dropped, later } = splitChecks(messages);
  try {
    await askApart(env, later, 1);
  } catch (error) {
    console.error("マージの決まりの判定を積み直せませんでした", error);
    return messages;
  }
  for (const message of dropped) message.ack();
  return now;
}

async function recheckAll(env: Env, { read }: Github, merged?: number): Promise<void> {
  if (merged !== undefined && !(await changesConfig(read, merged))) return;
  await askApart(env, await headsToJudge(read), 0);
}

/** 設定を入れていないリポジトリと影では書かない。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる */
export async function handleProtectionsCheck(
  message: Message<unknown>,
  { sha, merged }: ProtectionsCheckRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (!usesTrunkMergeProtection(env) || isShadow(env.DIRECTOR_MODE)) {
    message.ack();
    return;
  }
  let verdict: GithubVerdict = { kind: "ok" };
  try {
    const github = await githubFor(env, message.attempts, d);
    // settle の外で列に入れる。入れられなくても、合否の答えは「判定できない」に替えない
    await (sha === null
      ? recheckAll(env, github, merged)
      : enqueueReady(env, message.attempts, d, { sha, verdict: await settle(github, sha) }));
  } catch (error) {
    console.error(
      "マージの決まりのチェックか、Trunk の列への頼みを終えられませんでした",
      sha,
      error,
    );
    verdict = error instanceof Unanswered ? error.verdict : RETRY;
  }
  const result = writeResult(verdict, "written", message.attempts);
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up")
    console.error("マージの決まりのチェックか、Trunk の列への頼みをあきらめました", sha);
  message.ack();
}
