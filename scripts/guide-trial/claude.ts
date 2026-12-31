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

/** 回のシェルから消す環境変数の名前（Claude Code 自身の認証・送り先と、URL に合言葉の入りうるプロキシ） */
export const hiddenNames = (env: NodeJS.ProcessEnv): string[] =>
  Object.keys(childEnv(env, "")).filter(
    (name) => PASSED_CLAUDE.test(name) || /_proxy$/iu.test(name),
  );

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
  /** 使わせる道具 */
  tools?: string;
  /** 設定・CLAUDE.md・`.claude/` を読む所（空なら、作業フォルダのものも読まない） */
  settingSources?: string;
};

const claudeArgs = ({
  dir,
  prompt,
  model,
  budget,
  tools = "Bash,Read,Grep,Glob,Write,Edit",
  settingSources = "project",
}: Ask): string[] => [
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
  tools,
  "--setting-sources",
  settingSources,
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

/** Claude Code が出した答えの JSON。読めなければ null */
function resultIn(stdout = ""): Record<string, unknown> | null {
  try {
    return JSON.parse(stdout) as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

/** 予算を使い切った・回が続きすぎたのは手順のせいのことがあるので、流せなかったことにせず、残した物で決める */
export function answerOf(stdout: string): Answer {
  const result = resultIn(stdout);
  if (result === null) return { cost: 0, error: "Claude Code の答えを読めない" };
  const cost = Number(result["total_cost_usd"] ?? 0);
  const subtype = String(result["subtype"]);
  const text = result["result"];
  const broken = result["is_error"] === true && !subtype.startsWith("error_max_");
  return broken
    ? { cost, error: (typeof text === "string" ? text : subtype).slice(0, 200) }
    : { cost };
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
  return resultIn(stdout)?.["subtype"] === "error_max_budget_usd" ? "budget" : null;
}

export type Asked = {
  answer: Answer;
  stopped: Stopped | null;
  /** 使った額（$）。答えを読めなければ、0 と混ぜずに null */
  cost: number | null;
  /** 最後の返事の文 */
  text: string | null;
};

function endOf(ended: Failure): Omit<Asked, "answer"> {
  const result = resultIn(ended.stdout);
  const cost = result?.["total_cost_usd"];
  const text = result?.["result"];
  return {
    stopped: stoppedBy(ended),
    cost: typeof cost === "number" ? cost : null,
    text: typeof text === "string" ? text : null,
  };
}

const execFileAsync = promisify(execFile);

export async function askClaude(ask: Ask): Promise<Asked> {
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
    return { answer: answerOf(stdout), ...endOf({ stdout }) };
  } catch (error) {
    const failure = error as Failure;
    writeFileSync(join(dir, "answer.json"), failure.stdout ?? "");
    return { answer: failedAnswer(failure, String(error), ask.timeoutMs), ...endOf(failure) };
  }
}
