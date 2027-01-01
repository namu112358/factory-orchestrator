/** 人と進めるセッションが、本体の Worker の口（`POST /pull`・`POST /work`）を呼ぶ形 */
import { spawnSync } from "node:child_process";

const REMOTE = /[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;

export type Call = { url: string; headers: Record<string, string>; body: string };
export type Ports = { git: (...args: string[]) => string; fetch: typeof fetch };

export function git(...args: string[]): string {
  const result = spawnSync("/usr/bin/git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

type Asked = { path: string; body: object; remote: string; notSet: string };

/** 送り先と本文。値が足りなければ理由の文（送り先かセッションの ID が無ければ notSet） */
export function sessionCall(
  { path, body, remote, notSet }: Asked,
  env: Record<string, string | undefined>,
): Call | string {
  // リポジトリの頭（`/r/<owner>/<name>`）まで入れてある環境でも、重ねて足さない
  const url = env["FACTORY_WORKER_URL"]?.replace(/(?:\/r\/[^/]+\/[^/]+)?\/?$/u, "");
  const session = env["CLAUDE_CODE_SESSION_ID"];
  if (!url || !session) return notSet;
  const repository = REMOTE.exec(remote)?.[1];
  if (repository === undefined) return "origin から owner/name を読めません";
  const key = env["FACTORY_PULL_KEY"];
  return {
    url: `${url}/r/${repository}${path}`,
    headers: {
      "content-type": "application/json",
      ...(key ? { "x-factory-pull-key": key } : {}),
    },
    body: JSON.stringify({ ...body, session_id: session }),
  };
}

/** notice: 送った後にすることの知らせ。答えを読む側の邪魔をしないよう、標準エラーに出す */
export type Sent = { ok: boolean; status: number; answer: string; notice?: string };

export async function sendCall(call: Call | string, ports: Ports): Promise<Sent> {
  if (typeof call === "string") throw new Error(call);
  const response = await ports.fetch(call.url, {
    method: "POST",
    headers: call.headers,
    body: call.body,
    redirect: "error",
  });
  const answer = await response.text();
  const { ok, status } = response;
  return { ok, status, answer: ok ? answer : `HTTP ${status}: ${answer}` };
}

/** コマンドとして流す。断られたら終了コード 1 */
export async function runCall(name: string, send: () => Promise<Sent>): Promise<void> {
  try {
    const { ok, answer, notice } = await send();
    (ok ? process.stdout : process.stderr).write(`${answer}\n`);
    if (notice !== undefined) process.stderr.write(`${notice}\n`);
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${name}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
