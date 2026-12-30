/**
 * 手順書の比べの 1 回で、Claude Code を起こして答えを読む部品。どの仕事の比べでも同じに使う（違うところは引数で受ける）。
 */
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

/** `refine` の実際の回は 2 分ほどで終わる。止まった回を待ち続けない */
export const DEFAULT_TIMEOUT_MS = 20 * 60_000;

/** GitHub の認証と FACTORY_* を渡さない。Claude Code が動くのに要るものだけを通す（起こした側のセッションの口は除く） */
const PASSED =
  /^(?:HOME|USER|LANG|LC_\w+|TERM|SHELL|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|\w+_proxy)$/iu;
const PASSED_CLAUDE = /^(?:ANTHROPIC|CLAUDE)_(?!CODE_MESSAGING_)/u;

export const childEnv = (env: NodeJS.ProcessEnv, bin: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(env).filter(([name]) => PASSED.test(name) || PASSED_CLAUDE.test(name)),
  ),
  PATH: `${bin}:${env["PATH"] ?? ""}`,
});

type Ask = {
  /** place.ts の部品と settings.json を置いた回のフォルダ */
  dir: string;
  prompt: string;
  model: string;
  /** 費用の上限（$） */
  budget: number;
  timeoutMs: number;
  /** 通すもののほかに足す環境変数 */
  env?: Readonly<Record<string, string>>;
};

const claudeArgs = ({ dir, prompt, model, budget }: Ask): string[] => [
  "--print",
  "--output-format",
  "json",
  "--model",
  model,
  "--max-budget-usd",
  String(budget),
  "--permission-mode",
  "dontAsk",
  "--tools",
  "Bash,Read,Grep,Glob,Write,Edit",
  "--setting-sources",
  "project",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--settings",
  join(dir, "settings.json"),
  "--add-dir",
  join(dir, "tmp"),
  "--",
  prompt,
];

type Answer = { cost: number; error?: string };

/** 予算を使い切った・回が続きすぎたのは手順のせいのことがあるので、流せなかったことにせず、残した物で決める */
export function answerOf(stdout: string): Answer {
  try {
    const result = JSON.parse(stdout) as Record<string, unknown>;
    const cost = Number(result["total_cost_usd"] ?? 0);
    const subtype = String(result["subtype"]);
    const text = result["result"];
    const broken = result["is_error"] === true && !subtype.startsWith("error_max_");
    return broken
      ? { cost, error: (typeof text === "string" ? text : subtype).slice(0, 200) }
      : { cost };
  } catch {
    return { cost: 0, error: "Claude Code の答えを読めない" };
  }
}

type Failure = { stdout?: string; stderr?: string; killed?: boolean };

/** Claude Code が 0 で終わらなかったとき。答えが読めれば答えから、読めなければ止まり方から理由を決める */
export function failedAnswer(
  { stdout, stderr, killed }: Failure,
  message: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Answer {
  if (killed === true)
    return {
      cost: 0,
      error: `${timeoutMs / 60_000} 分で時間切れ（費用は分からず、表に入っていない）`,
    };
  if (stdout) return answerOf(stdout);
  return { cost: 0, error: (stderr || message).slice(0, 200) };
}

/** 回が、終わる前に止められたわけ */
export type Stopped = "timeout" | "budget";

export function stoppedBy({ stdout, killed }: Failure): Stopped | null {
  if (killed === true) return "timeout";
  try {
    const result = JSON.parse(stdout ?? "") as Record<string, unknown>;
    return result["subtype"] === "error_max_budget_usd" ? "budget" : null;
  } catch {
    return null;
  }
}

/** 使った額（$）。答えを読めなければ、0 と混ぜずに null */
function knownCost(stdout = ""): number | null {
  try {
    const cost = (JSON.parse(stdout) as Record<string, unknown>)["total_cost_usd"];
    return typeof cost === "number" ? cost : null;
  } catch {
    return null;
  }
}

const execFileAsync = promisify(execFile);

export async function askClaude(
  ask: Ask,
): Promise<{ answer: Answer; stopped: Stopped | null; cost: number | null }> {
  const { dir } = ask;
  const started = execFileAsync("claude", claudeArgs(ask), {
    cwd: join(dir, "repo"),
    env: { ...childEnv(process.env, join(dir, "bin")), ...ask.env },
    timeout: ask.timeoutMs,
    maxBuffer: 2 ** 26,
  });
  started.child.stdin?.end();
  try {
    const { stdout } = await started;
    writeFileSync(join(dir, "answer.json"), stdout);
    return { answer: answerOf(stdout), stopped: stoppedBy({ stdout }), cost: knownCost(stdout) };
  } catch (error) {
    const failure = error as Failure;
    writeFileSync(join(dir, "answer.json"), failure.stdout ?? "");
    return {
      answer: failedAnswer(failure, String(error), ask.timeoutMs),
      stopped: stoppedBy(failure),
      cost: knownCost(failure.stdout),
    };
  }
}
