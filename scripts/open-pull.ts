/**
 * 人と進めるセッションの PR を、オーケストレーターの App に作らせる（`POST /pull`。作者を AI の回と同じ bot にそろえる）。
 *
 *   NODE_USE_ENV_PROXY=1 node --experimental-strip-types --no-warnings scripts/open-pull.ts --title "<題>" --body-file <一時のディレクトリの本文のファイル> [--base <下の層のブランチ>]
 *
 * 今のブランチを push してから流す。draft で作り、番号を標準出力に出す。鍵は、クラウドの環境ではプロキシがヘッダに足すので、
 * 環境変数 FACTORY_PULL_KEY は手元だけに要る。
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { readArgs } from "./args.ts";
import { readInside, tempDir } from "./paths.ts";

const USAGE = "--title <題> --body-file <一時のディレクトリのファイル> [--base <ブランチ>]";
const OPTIONS = {
  title: { type: "string" },
  "body-file": { type: "string" },
  base: { type: "string" },
} as const;

const REMOTE = /[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;

type Input = {
  title: string;
  body: string;
  head: string;
  base?: string | undefined;
  remote: string;
};

type Call = { url: string; headers: Record<string, string>; body: string };

const NOT_SET =
  "FACTORY_WORKER_URL か CLAUDE_CODE_SESSION_ID が無いので、bot の名前で作れません。gh で作り、そのことを PR を頼んだ人に伝えます。";

/** 送り先と本文。値が足りなければ理由の文 */
export function callOf(input: Input, env: Record<string, string | undefined>): Call | string {
  const url = env["FACTORY_WORKER_URL"]?.replace(/\/$/u, "");
  const session = env["CLAUDE_CODE_SESSION_ID"];
  if (!url || !session) return NOT_SET;
  const repository = REMOTE.exec(input.remote)?.[1];
  if (repository === undefined) return "origin から owner/name を読めません";
  const key = env["FACTORY_PULL_KEY"];
  const { title, body, head, base } = input;
  return {
    url: `${url}/r/${repository}/pull`,
    headers: {
      "content-type": "application/json",
      ...(key ? { "x-factory-pull-key": key } : {}),
    },
    body: JSON.stringify({ title, body, head, base, session_id: session }),
  };
}

type Ports = { git: (...args: string[]) => string; fetch: typeof fetch };

function git(...args: string[]): string {
  const result = spawnSync("/usr/bin/git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** 本文のファイルは一時のディレクトリのものだけを読む（PR の本文は公開されるので、思わぬファイルを載せない） */
export async function openPull(
  args: string[],
  env: Record<string, string | undefined>,
  ports: Ports,
): Promise<{ ok: boolean; answer: string }> {
  const { values } = readArgs({ args, options: OPTIONS }, USAGE);
  const { title, base, "body-file": file } = values;
  if (title === undefined || file === undefined) throw new Error(USAGE);
  const head = ports.git("symbolic-ref", "--short", "HEAD");
  // push 忘れも Worker の答えは 502 で、gh に倒す理由と見分けられないので、先に確かめる
  if (ports.git("ls-remote", "origin", `refs/heads/${head}`) === "")
    throw new Error(`${head} が origin にありません。push してから流し直します`);
  const body = readInside(file, tempDir(env));
  const remote = ports.git("remote", "get-url", "origin");
  const call = callOf({ title, body, head, base, remote }, env);
  if (typeof call === "string") throw new Error(call);
  const response = await ports.fetch(call.url, {
    method: "POST",
    headers: call.headers,
    body: call.body,
    redirect: "error",
  });
  const answer = await response.text();
  return response.ok
    ? { ok: true, answer }
    : { ok: false, answer: `HTTP ${response.status}: ${answer}` };
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === import.meta.filename) {
  try {
    const { ok, answer } = await openPull(process.argv.slice(2), process.env, { git, fetch });
    (ok ? process.stdout : process.stderr).write(`${answer}\n`);
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`open-pull: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
