import type { CheckState } from "../../github/core/check-state.ts";
import { mainCiMarker } from "../../github/core/main-ci-request.ts";
import type { FailedCheck } from "../../github/core/observe.ts";

/** open: 自動で作った開いている Issue（mainCiIssues） */
export type MainCiInput = {
  branch: string;
  sha: string | null;
  state: CheckState;
  failed: readonly FailedCheck[];
  open: readonly number[];
};

export type MainCiDecision =
  | { kind: "create"; sha: string; title: string; body: string }
  | { kind: "close"; issues: number[] }
  | { kind: "none" };

/**
 * 土台のブランチの CI が落ちていたら Issue を作り、通ったら自動で作った Issue を閉じる。落ち続けている間は、頭の commit が
 * 変わっても 1 つにまとめる（作るのは開いている Issue が無いときだけ）。pending・none・cancelled・action_required は、
 * 通ったとも落ちたとも読まない
 */
export function decideMainCi(input: MainCiInput, now: number): MainCiDecision {
  if (input.state === "success") {
    return input.open.length === 0 ? { kind: "none" } : { kind: "close", issues: [...input.open] };
  }
  if (input.state !== "failure" || input.open.length > 0 || input.sha === null) {
    return { kind: "none" };
  }
  const sha = input.sha;
  const checks = input.failed.map(
    (c) => `- \`${c.name.replaceAll("`", "'")}\`: ${c.url ?? "（実行の URL がありません）"}`,
  );
  const body = [
    mainCiMarker(sha),
    "",
    `\`${input.branch}\` の頭の commit（${sha}）で、CI のチェックが落ちています（${new Date(now).toISOString()} に突き合わせで見つけました）。`,
    "",
    "落ちたチェック:",
    "",
    ...checks,
    "",
    `\`${input.branch}\` の CI が通ったら、この Issue は自動で閉じます。`,
  ].join("\n");
  return {
    kind: "create",
    sha,
    title: `fix: ${input.branch} の CI が落ちている（${sha.slice(0, 7)}）`,
    body,
  };
}
