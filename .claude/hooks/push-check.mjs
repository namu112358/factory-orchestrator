#!/usr/bin/env node
// commit を送る前に、CI の check と同じ検査（typecheck・format:check・lint）を手元で流し、落ちたら送らせない。PreToolUse の Bash で動く。
// 断り方（終了コード 2 と、理由の標準エラー）は https://code.claude.com/docs/en/hooks-reference による。
// テスト（pnpm test）は時間がかかるので流さず、CI に任せる。

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { isMain, readInput, sendsCommits } from "./owner-guard.mjs";

/** 流す順。lint は typecheck が書く型のファイル（wrangler types の worker-configuration.d.ts）が無いと落ちる */
export const CHECKS = ["typecheck", "format:check", "lint"];
/** 理由に載せる、出力の末尾の長さ */
export const TAIL_CHARS = 4_000;

export const NO_DEPS =
  "依存（node_modules）が無いので、push の前の検査を流せない。pnpm install を流してから、もう一度送る。";

/**
 * package.json のスクリプトを流す。pnpm を PATH から探さないよう、今の node の --run で流す
 * @param {string} script
 * @param {string} root
 * @returns {{ status: number | null, output: string }}
 */
export function runScript(script, root) {
  const result = spawnSync(process.execPath, ["--run", script], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // CI の check と同じく、wrangler の利用の記録を Cloudflare へ送らない
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  const error = result.error ? `\n${result.error.message}` : "";
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}${error}` };
}

/**
 * @param {string} script
 * @param {string} output
 */
export function failReason(script, output) {
  const tail = output.length > TAIL_CHARS ? `…${output.slice(-TAIL_CHARS)}` : output;
  return `push の前の検査（pnpm run ${script}）が落ちた。直して commit してから、もう一度送る（フックを回り込まない）。\n${tail.trim()}`;
}

/**
 * フックの判定。commit を送らないコマンドでは、何も流さない。
 * @param {any} input フックの標準入力の JSON
 * @param {{ root?: string, run?: typeof runScript, exists?: (path: string) => boolean }} deps
 * @returns {{ decision: "pass" | "deny", reason?: string }}
 */
export function decide(input, deps = {}) {
  if (input?.tool_name !== "Bash" || !sendsCommits(input?.tool_input?.command)) {
    return { decision: "pass" };
  }
  const root = deps.root || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const run = deps.run ?? runScript;
  const exists = deps.exists ?? existsSync;
  if (!exists(join(root, "node_modules"))) return { decision: "deny", reason: NO_DEPS };
  for (const script of CHECKS) {
    const { status, output } = run(script, root);
    if (status !== 0) return { decision: "deny", reason: failReason(script, output) };
  }
  return { decision: "pass" };
}

async function main() {
  const result = decide(await readInput());
  if (result.decision !== "deny") return 0;
  process.stderr.write(`${result.reason}\n`);
  return 2;
}

if (isMain(import.meta.url)) {
  const code = await main().catch((error) => {
    process.stderr.write(`push-check: 検査を流せなかったので通します（${error?.message ?? error}）\n`);
    return 0;
  });
  process.exit(code);
}
