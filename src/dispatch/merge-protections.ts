/**
 * マージの決まり（`.mergify.yml`）を PR に当て、App の名前でチェックを書く頼みの受け手（積むのは受け口と毎時の突き合わせ）
 */
import { isShadow } from "../director/contract.ts";
import { CHECK_NAME, UNREADABLE, type Verdict } from "../github/core/merge-protections.ts";
import type { ProtectionsCheckRequest } from "../github/core/protections-check.ts";
import {
  changesConfig,
  headsToJudge,
  numbersAt,
  type Read,
  verdictOf,
} from "../github/pull-verdict.ts";
import { usesTrunkMergeProtection } from "../repository/repository.ts";
import { appGithub, readVia, RETRY, settleWork, Unanswered } from "./app-github.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import {
  answerIn,
  type CommitRequest,
  protectionsCheckRun,
  type Run,
  sameRun,
  splitChecks,
} from "./core/protections.ts";
import type { Deps } from "./deps.ts";
import { enqueueReady } from "./trunk-enqueue.ts";

/** 書いた後に読み直して、答えが替わっていれば書き直す回数。これでも替わり続ければ、後で受け直す */
const PASSES = 2;

/** commit ごとに判定して、App の名前で書くチェック */
export type CommitCheck<V> = {
  name: string;
  runOf: (sha: string, verdict: V) => Run;
  /** この commit に書くか（開いている PR の頭か） */
  marks: (read: Read, sha: string) => Promise<boolean>;
  /** 書かない commit では null */
  judge: (read: Read, sha: string) => Promise<V | null>;
  unreadable: V;
};

const PROTECTIONS: CommitCheck<Verdict> = {
  name: CHECK_NAME,
  runOf: protectionsCheckRun,
  marks: async (read, sha) => (await numbersAt(read, sha)).length > 0,
  judge: (read, sha) => verdictOf(read, sha),
  unreadable: UNREADABLE,
};

type Github<V> = CommitCheck<V> & {
  read: Read;
  /** この App の今の答え */
  answer: (sha: string) => Promise<ReturnType<typeof answerIn>>;
  write: (sha: string, verdict: V) => Promise<GithubVerdict>;
};

export async function githubFor<V>(
  env: Env,
  attempts: number,
  d: Deps,
  check: CommitCheck<V>,
): Promise<Github<V>> {
  const { ask, appId } = await appGithub(env, attempts, d);
  const read = readVia(ask);
  return {
    ...check,
    read,
    answer: async (sha) => {
      const query = { check_name: check.name, per_page: "100" };
      return answerIn(await read(`commits/${sha}/check-runs`, query), appId, check.name);
    },
    write: async (sha, verdict) =>
      (await ask("POST /repos/{owner}/{repo}/check-runs", check.runOf(sha, verdict))).verdict,
  };
}

/** 書いた後にもう一度判定する。読んでから書くまでに PR が替わると、後の頼みの答えを、先の頼みの古い答えが上書きするため。書き終えた答えを返す */
async function writeUntilSame<V>(
  { read, judge, runOf, answer, write }: Github<V>,
  sha: string,
): Promise<V | null> {
  for (let pass = 0; ; pass++) {
    const verdict = await judge(read, sha);
    if (verdict === null || sameRun(await answer(sha), runOf(sha, verdict))) return verdict;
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
async function needsUnreadable<V>(
  { read, marks, runOf, answer, unreadable }: Github<V>,
  sha: string,
): Promise<boolean> {
  const marked = await marks(read, sha).catch(() => null);
  if (marked === false) return false;
  const before = await answer(sha).catch(() => null);
  if (before === undefined) return marked !== null;
  return before === null || !sameRun(before, runOf(sha, unreadable));
}

/** 確かめ終えずに抜けるときは、前に書いた success を残さないように「判定できない」を書く */
export async function settle<V>(github: Github<V>, sha: string): Promise<V | null> {
  try {
    return await writeUntilSame(github, sha);
  } catch (error) {
    if (!(await needsUnreadable(github, sha))) throw error;
    const written = await github.write(sha, github.unreadable);
    throw written.kind === "retry" ? new Unanswered(written) : error;
  }
}

/** キューに 1 度に積める数の上限 */
const BATCH = 100;
/** 1 件の判定で GitHub を 12 回から 25 回ほど読む。Workers の無料の枠は、外への呼び出しが 1 回の起動で 50 回までなので、間を空けて分ける */
const APART_SECONDS = 10;

async function askApart(env: Env, bodies: readonly CommitRequest[], first: number): Promise<void> {
  const requests = bodies.map((body, i) => ({
    body,
    delaySeconds: (first + i) * APART_SECONDS,
  }));
  for (let i = 0; i < requests.length; i += BATCH)
    await env.GITHUB_SYNC_QUEUE.sendBatch(requests.slice(i, i + BATCH));
}

/** 1 回の起動で判定する commit を 1 つにし、ほかは積み直す。積み直せなければ、受けた頼みを全部そのまま返す */
export async function oneCommitCheck<M extends { body: unknown; ack: () => void }>(
  messages: readonly M[],
  env: Env,
): Promise<readonly M[]> {
  const { now, dropped, later } = splitChecks(messages);
  try {
    await askApart(env, later, 1);
  } catch (error) {
    console.error("commit の判定を積み直せませんでした", error);
    return messages;
  }
  for (const message of dropped) message.ack();
  return now;
}

/** commit ごとに 1 つずつ、間を空けて頼み直す。first は、先に空けておく数 */
export const askEach = (
  env: Env,
  kind: CommitRequest["kind"],
  shas: readonly string[],
  first = 0,
): Promise<void> =>
  askApart(
    env,
    shas.map((sha) => ({ kind, sha })),
    first,
  );

async function recheckAll(env: Env, read: Read, merged?: number): Promise<void> {
  if (merged !== undefined && !(await changesConfig(read, merged))) return;
  await askEach(env, "protections-check", await headsToJudge(read));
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
  await settleWork(message, "マージの決まりのチェックか、Trunk の列への頼み", async () => {
    const github = await githubFor(env, message.attempts, d, PROTECTIONS);
    // settle の外で列に入れる。入れられなくても、合否の答えは「判定できない」に替えない
    await (sha === null
      ? recheckAll(env, github.read, merged)
      : enqueueReady(env, message.attempts, d, { sha, verdict: await settle(github, sha) }));
  });
}
