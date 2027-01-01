/**
 * 人と進めるセッションの PR を、オーケストレーターの App に作らせる（`POST /pull`。作者を AI の回と同じ bot にそろえる）。
 *
 *   NODE_USE_ENV_PROXY=1 node --experimental-strip-types --no-warnings scripts/open-pull.ts --title "<題>" --body-file <一時のディレクトリの本文のファイル> [--base <下の層のブランチ>]
 *
 * 今のブランチを push してから流す。draft で作り、番号を標準出力に出す。鍵は環境変数 FACTORY_PULL_KEY から渡す。無くても
 * 流すのは、プロキシが鍵をヘッダに足す環境があるため。
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { readArgs } from "./args.ts";
import { readInside, tempDir } from "./paths.ts";
import {
  type Call,
  git,
  type Ports,
  runCall,
  sendCall,
  type Sent,
  sessionCall,
} from "./session-call.ts";

const USAGE = "--title <題> --body-file <一時のディレクトリのファイル> [--base <ブランチ>]";
const OPTIONS = {
  title: { type: "string" },
  "body-file": { type: "string" },
  base: { type: "string" },
} as const;

type Input = {
  title: string;
  body: string;
  head: string;
  base?: string | undefined;
  remote: string;
};

const NOT_SET = "FACTORY_WORKER_URL か CLAUDE_CODE_SESSION_ID が無いので、bot の名前で作れません。";

const TELL =
  "人の名義の PR は main に入らないので、gh や GitHub のコネクタでは作りません。ブランチは残し、この理由と、直ったら同じコマンドを流し直せることを、PR を頼んだ人に伝えます。";
const FIX = "渡した値の誤りです。直して流し直します。";
const RETRY = `一時的な失敗のことがあるので、2 回まで流し直します（PR は重なりません）。それでも続くなら: ${TELL}`;

/** Bash の時間切れで止められると、次にすることを出せないので、先に諦める */
const TIMEOUT_MS = 20_000;

/** 断られたときに、次にすること */
function nextOf(status: number): string {
  if (status === 400) return FIX;
  return status === 502 ? RETRY : TELL;
}

/** 送り先と本文。値が足りなければ理由の文 */
export function callOf(input: Input, env: Record<string, string | undefined>): Call | string {
  const { remote, ...body } = input;
  return sessionCall({ path: "/pull", body, remote, notSet: NOT_SET }, env);
}

/** 作れなければ、答えに次にすることを添える */
async function sendPull(call: Call, ports: Ports): Promise<Sent> {
  const limited: typeof fetch = (url, init) =>
    ports.fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const sent = await sendCall(call, { ...ports, fetch: limited }).catch((error: unknown) => {
    throw new Error(`Worker に届きません（${String(error)}）\n${RETRY}`);
  });
  return sent.ok ? sent : { ...sent, answer: `${sent.answer}\n${nextOf(sent.status)}` };
}

/** 本文のファイルは一時のディレクトリのものだけを読む（PR の本文は公開されるので、思わぬファイルを載せない） */
export async function openPull(
  args: string[],
  env: Record<string, string | undefined>,
  ports: Ports,
): Promise<Sent> {
  const { values } = readArgs({ args, options: OPTIONS }, USAGE);
  const { title, base, "body-file": file } = values;
  if (title === undefined || file === undefined) throw new Error(USAGE);
  const head = ports.git("symbolic-ref", "--short", "HEAD");
  // push 忘れも Worker の答えは 502 で、ほかの失敗と見分けられないので、先に確かめる
  if (ports.git("ls-remote", "origin", `refs/heads/${head}`) === "")
    throw new Error(`${head} が origin にありません。push してから流し直します`);
  const body = readInside(file, tempDir(env));
  const remote = ports.git("remote", "get-url", "origin");
  const call = callOf({ title, body, head, base, remote }, env);
  if (typeof call === "string") throw new Error(`${call}\n${TELL}`);
  return await sendPull(call, ports);
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === import.meta.filename) {
  await runCall("open-pull", () => openPull(process.argv.slice(2), process.env, { git, fetch }));
}
