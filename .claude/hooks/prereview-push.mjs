// git の pre-push フック（.claude/git-hooks/pre-push）の中身。レビュー役の合格がある commit だけを送らせる。
// PreToolUse のフックで見ないのは、`git commit && git push` や `git push origin <ほかのブランチ>`・gh stack で、
// 実際に送られる commit をコマンドの文字列から決められないため。git は、送る commit を標準入力で渡す。

import { git, verdictOf } from "./findings.mjs";
import { isMain, readClaim, runCredential } from "./owner-guard.mjs";

const NO_COMMIT = /^0+$/u;
/** main の取り込みを重ねた commit をたどる上限 */
const MAX_MERGES = 50;

/**
 * @param {string} dir
 * @param {string} sha
 */
const onOrigin = (dir, sha) => {
  const refs = ["for-each-ref", "--count=1", "--contains", sha, "refs/remotes/origin/"];
  return (git(dir, refs) ?? "") !== "";
};

/**
 * origin/main を取り込んだマージの commit なら、取り込む前の commit（衝突を直した中身までは見ない）
 * @param {string} dir
 * @param {string} sha
 */
function beforeMainMerge(dir, sha) {
  const [, first, second, ...rest] = (git(dir, ["rev-list", "--parents", "-n", "1", sha]) ?? "").split(" ");
  if (first === undefined || second === undefined || rest.length > 0) return null;
  const inMain = git(dir, ["merge-base", "--is-ancestor", second, "origin/main"]) !== null;
  return inMain ? first : null;
}

/**
 * もう origin にある commit を通すのは、合格の記録が手元にしか無く、別のセッションは前の合格を読めないため
 * @param {string} dir
 * @param {string} sha
 * @returns {"pass" | "stop" | "none"}
 */
export function reviewState(dir, sha) {
  /** @type {string | null} */
  let current = sha;
  for (let i = 0; i < MAX_MERGES && current !== null; i++) {
    const verdict = verdictOf(dir, current);
    if (verdict !== null) return verdict;
    if (onOrigin(dir, current)) return "pass";
    current = beforeMainMerge(dir, current);
  }
  return "none";
}

const ASK =
  "レビュー役の合格が無い。Agent ツールで subagent_type が factory-prereview のサブエージェントを呼び、作業ディレクトリ・目的（Issue の番号か、変更の目的）・向き先のブランチを渡す。";
const FIX = "レビュー役が差し戻した。止める指摘を直して commit し、もう一度レビュー役に見せる。";
const NO_DETOUR = "合格の記録を自分で書く・--no-verify を付ける、で回り込まない。";

/**
 * git が渡す `<手元の ref> <手元の SHA> <送り先の ref> <送り先の SHA>` の行。
 * 手元の ref は `HEAD@{1 day ago}` のように空白を含むことがあるので、後ろから読む
 * @param {string} line
 */
function pushed(line) {
  const [local = "", ...ref] = line.trim().split(" ").slice(0, -2).toReversed();
  return { local, name: ref.toReversed().join(" ") };
}

/**
 * @param {string} dir
 * @param {string} local
 */
function stateOf(dir, local) {
  // 注釈付きのタグは、指す commit で見る
  const sha = git(dir, ["rev-parse", "--verify", "-q", `${local}^{commit}`]);
  return sha === null ? "none" : reviewState(dir, sha);
}

/**
 * AI の回は、レビュー役を呼べなければ飛ばして進む決まり（docs/jobs/prereview.md）なので、記録が無いだけでは止めない
 * @param {string} dir
 * @param {string} lines
 * @param {boolean} inRun AI の回か
 * @returns {string | null} 断る理由
 */
export function refusal(dir, lines, inRun) {
  const why = { pass: null, stop: FIX, none: inRun ? null : ASK };
  for (const { local, name } of lines.split("\n").map(pushed)) {
    if (local === "" || NO_COMMIT.test(local)) continue;
    const reason = why[stateOf(dir, local)];
    if (reason !== null) return `${name} の commit ${local.slice(0, 7)}: ${reason}${NO_DETOUR}`;
  }
  return null;
}

async function main() {
  let lines = "";
  for await (const chunk of process.stdin) lines += chunk;
  const reason = refusal(process.cwd(), lines, runCredential(readClaim(process.env)) !== null);
  if (reason === null) return 0;
  process.stderr.write(`${reason}\n`);
  return 1;
}

if (isMain(import.meta.url)) process.exitCode = await main();
