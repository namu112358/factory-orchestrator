import { isShadow } from "../director/contract.ts";
import type { GithubClient } from "../github/client.ts";
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  GITHUB_SYNC_MAX_ATTEMPTS,
  type GithubVerdict,
  writeResult,
  type WriteResult,
} from "./core/dispatch.ts";
import type { WriteUse } from "./core/write-permissions.ts";
import type { Deps } from "./deps.ts";
import { writeClient, writeTokenFor } from "./github-call.ts";
import { REPOSITORY } from "./write.ts";

type Settled = {
  verdict: GithubVerdict;
  /** 無ければ written */
  detail?: Parameters<typeof writeResult>[1];
  reason: string;
};

/** ended: 受け直さないと決めた後（書けた・書かなかった・あきらめた）にすること */
type Work = { name: string; about: Record<string, unknown>; ended?: () => Promise<void> };

/** 終えられなければ false */
async function finish({ name, ended }: Work): Promise<boolean> {
  try {
    await ended?.();
    return true;
  } catch (error) {
    console.error("Issue を直す頼みの後始末ができませんでした", name, error);
    return false;
  }
}

/**
 * Issue を直す頼みを 1 件流し、受け直すか受け取る。結果はログに残す（D1 の github_writes の kind は CHECK で label・ready に限られる）。
 * name: ログの見出し（「…する」の形）。about: ログに載せる、頼みの中身。
 * ended が失敗したら、頼みごと受け直す（もう書けた分は、受け直した write が書かない）
 */
export async function settleWrite(
  message: Message<unknown>,
  work: Work,
  write: () => Promise<Settled>,
): Promise<void> {
  const { name, about } = work;
  let outcome: Settled;
  try {
    outcome = await write();
  } catch (error) {
    console.error(`${name}頼みを確かめられませんでした`, error);
    outcome = {
      verdict: { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS },
      reason: "error",
    };
  }
  const { verdict, detail = "written", reason } = outcome;
  const result: WriteResult = writeResult(verdict, detail, message.attempts);
  console.log(`${name}頼み`, { ...about, reason, result, attempts: message.attempts });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") console.error(`${name}のをあきらめました`, message.id);
  if ((await finish(work)) || message.attempts >= GITHUB_SYNC_MAX_ATTEMPTS) message.ack();
  else message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
}

/** 影のときは、書かずに捨てる。ほかは settleWrite と同じ */
export async function settleLiveWrite(
  message: Message<unknown>,
  env: Env,
  what: Work,
  write: () => Promise<Settled>,
): Promise<void> {
  if (!isShadow(env.DIRECTOR_MODE)) return await settleWrite(message, what, write);
  console.warn("影なので、GitHub に書かずに捨てます", what.name, what.about);
  message.ack();
}

/** 書く相手。トークンかリポジトリの名前が置かれていなければ null */
export async function writeTarget(
  env: Env,
  d: Deps,
  use: WriteUse,
): Promise<{ client: GithubClient; repo: { owner: string; repo: string } } | null> {
  const token = await writeTokenFor(env, d, use);
  if (token && REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) return writeClient(env, token, d);
  console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
  return null;
}
