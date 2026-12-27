/**
 * マージの決まり（`.mergify.yml`）を PR に当て、App の名前でチェックを書く頼みの受け手（積むのは受け口と毎時の突き合わせ）
 */
import { isShadow } from "../director/contract.ts";
import { UNREADABLE, type Verdict } from "../github/core/merge-protections.ts";
import type { ProtectionsCheckRequest } from "../github/core/protections-check.ts";
import { headsToJudge, NotFound, type Read, verdictOf } from "../github/pull-verdict.ts";
import { appGithub, RETRY, Unanswered } from "./app-github.ts";
import { type GithubVerdict, writeResult } from "./core/dispatch.ts";
import { protectionsCheckRun, sameAnswer } from "./core/protections.ts";
import type { Deps } from "./deps.ts";

/** 書いた後に読み直して、答えが替わっていれば書き直す回数。これでも替わり続ければ、後で受け直す */
const PASSES = 2;

type Github = {
  read: Read;
  /** この App の答えが、もう同じか */
  has: (sha: string, verdict: Verdict) => Promise<boolean>;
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
    has: async (sha, verdict) => {
      const query = { check_name: protectionsCheckRun(sha, verdict).name, per_page: "100" };
      return sameAnswer(await read(`commits/${sha}/check-runs`, query), appId, verdict);
    },
    write: async (sha, verdict) =>
      (await ask("POST /repos/{owner}/{repo}/check-runs", protectionsCheckRun(sha, verdict)))
        .verdict,
  };
}

/** 書いた後にもう一度判定する。読んでから書くまでに PR が替わると、後の頼みの答えを、先の頼みの古い答えが上書きするため */
async function writeUntilSame({ read, has, write }: Github, sha: string): Promise<void> {
  for (let pass = 0; ; pass++) {
    const verdict = await verdictOf(read, sha);
    if (verdict === null || (await has(sha, verdict))) return;
    if (pass === PASSES) throw new Unanswered(RETRY);
    const written = await write(sha, verdict);
    if (written.kind !== "ok") throw new Unanswered(written);
  }
}

/**
 * 確かめ終えずに抜けるときは、前に書いた success を残さないように「判定できない」を書く。もう書いてあれば書かない
 * （書くとチェックの組の終わりの出来事が届き、読めない設定のままだと、書き続ける）
 */
async function settle(github: Github, sha: string): Promise<void> {
  try {
    await writeUntilSame(github, sha);
  } catch (error) {
    if (await github.has(sha, UNREADABLE).catch(() => false)) throw error;
    const written = await github.write(sha, UNREADABLE);
    throw written.kind === "retry" ? new Unanswered(written) : error;
  }
}

/** キューに 1 度に積める数の上限 */
const BATCH = 100;

async function askEach(env: Env, { read }: Github): Promise<void> {
  const requests = (await headsToJudge(read)).map((sha) => ({
    body: { kind: "protections-check", sha } satisfies ProtectionsCheckRequest,
  }));
  for (let i = 0; i < requests.length; i += BATCH)
    await env.GITHUB_SYNC_QUEUE.sendBatch(requests.slice(i, i + BATCH));
}

/** 影では書かない。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる */
export async function handleProtectionsCheck(
  message: Message<unknown>,
  { sha }: ProtectionsCheckRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    message.ack();
    return;
  }
  let verdict: GithubVerdict = { kind: "ok" };
  try {
    const github = await githubFor(env, message.attempts, d);
    await (sha === null ? askEach(env, github) : settle(github, sha));
  } catch (error) {
    console.error("マージの決まりを判定できませんでした", sha, error);
    verdict = error instanceof Unanswered ? error.verdict : RETRY;
  }
  const result = writeResult(verdict, "written", message.attempts);
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") console.error("マージの決まりの答えを書くのをあきらめました", sha);
  message.ack();
}
