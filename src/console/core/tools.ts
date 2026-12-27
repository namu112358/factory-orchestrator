import { PULLFROG_APP_SLUG } from "../../flow/core/rules.ts";
import { isQueueCheck, MERGIFY } from "../../repository/core/merge-queue.ts";
import {
  type Naming,
  isCiCheck,
  isReviewBot,
  isReviewCheck,
} from "../../repository/core/naming.ts";

/**
 * 推奨するツールが、そのリポジトリの PR で動いているかを、届いたチェックから読む（docs/design/console.md の「推奨するツール」）。
 * 表示と注意にだけ使う。オーケストレーターの判定は、ここを読まない
 */
type SeenCheck = { name: string; appSlug: string | null; at: number | null };

/** 直近の PR（src/console/tools.ts の RECENT_PULLS 件まで）に届いたもの */
export type Arrivals = {
  pulls: number;
  checks: readonly SeenCheck[];
  /** レビューを書いた人と bot のログイン名 */
  reviewers: readonly string[];
};

type ToolStatus = {
  name: string;
  state: "running" | "missing" | "unused";
  /** 最後に届いた時刻 */
  at: number | null;
  /** 届いていないときの、分かっていること */
  note: string | null;
};

type Expected = {
  /** 設定で別のツールに替えていれば、そのツールの名前 */
  name: string;
  /** 待つチェックの名前 */
  checks: readonly string[];
  matches: (check: SeenCheck) => boolean;
  /** 1 つでも届けば動いていると読むか、全部が要るか */
  need: "any" | "all";
  /** 待つチェックのほかに、動いている跡があれば、その説明 */
  trace?: (seen: Arrivals) => string | null;
};

type Tool = {
  name: string;
  /** null は、使わない設定 */
  expect: (naming: Naming) => Expected | null;
  /** 届かないまま動かすと、どうなるか */
  risk: string;
};

/** 推奨するツールを増やすときは、ここに足す */
const RECOMMENDED: readonly Tool[] = [
  {
    name: "Pullfrog",
    expect: (naming) => {
      const review = naming.reviewCheck;
      if (review === null) return null;
      return {
        name: review.appSlug === PULLFROG_APP_SLUG ? "Pullfrog" : review.appSlug,
        checks: [review.name],
        matches: (c) => isReviewCheck(c.name, c.appSlug, naming),
        need: "any",
        trace: (seen) =>
          seen.reviewers.some((login) => isReviewBot(login, naming))
            ? "レビューは届いていますが、合否のチェックが届いていません"
            : null,
      };
    },
    risk: "AI の PR は Ready にならず、人の番になります。使わないなら、設定の REVIEW_CHECK を none にします",
  },
  {
    name: "Mergify",
    expect: (naming) => {
      const queue = naming.mergeQueue;
      if (queue === null) return null;
      return {
        name: queue.check === MERGIFY.check ? "Mergify" : queue.check,
        checks: [queue.check],
        matches: (c) => isQueueCheck(c.name, queue),
        need: "any",
      };
    },
    risk: "Ready になった PR は、人がマージすることになります。使わないなら、設定の MERGE_QUEUE_CHECK を none にします",
  },
  {
    name: "CI",
    expect: (naming) => ({
      name: "CI",
      checks: naming.ciChecks,
      matches: (c) => isCiCheck(c.name, naming),
      // レビュー役を使わないと、オーケストレーターは設定の名前が全部そろうまで Ready にしない（github/core/observe.ts の ciOf）
      need: naming.reviewCheck === null ? "all" : "any",
    }),
    risk: "AI の PR は Ready にならず、人の番になります。設定の CI_CHECK_NAMES を、PR に必ず付くチェックの名前に合わせます",
  },
];

/** 待つチェックの名前（D1 から読む範囲を絞るのに使う） */
export const expectedChecks = (naming: Naming): string[] =>
  RECOMMENDED.flatMap((tool) => tool.expect(naming)?.checks ?? []);

const NO_PULLS = "PR の記録がまだないので、確かめられません";

function noteOf(expected: Expected, seen: Arrivals, missing: readonly string[]): string {
  if (seen.pulls === 0) return NO_PULLS;
  const names = `（${missing.join("、")}）`;
  const trace = expected.trace?.(seen) ?? null;
  return trace === null
    ? `直近の PR ${seen.pulls} 件に、チェックが届いていません${names}`
    : `${trace}${names}`;
}

function statusOf(tool: Tool, naming: Naming, seen: Arrivals): ToolStatus {
  const expected = tool.expect(naming);
  if (expected === null) return { name: tool.name, state: "unused", at: null, note: null };
  const { name, checks, need } = expected;
  const arrived = seen.checks.filter((check) => expected.matches(check));
  const missing = checks.filter((check) => !arrived.some((a) => a.name === check));
  const times = arrived.flatMap(({ at }) => (at === null ? [] : [at]));
  const at = times.length === 0 ? null : Math.max(...times);
  const running = need === "all" ? missing.length === 0 : arrived.length > 0;
  return running
    ? { name, state: "running", at, note: null }
    : { name, state: "missing", at, note: noteOf(expected, seen, missing) };
}

export const toolStatuses = (naming: Naming, seen: Arrivals): ToolStatus[] =>
  RECOMMENDED.map((tool) => statusOf(tool, naming, seen));

/** live にする前の気がかり（空なら無い） */
export function toolWarnings(naming: Naming, seen: Arrivals): string[] {
  const missing = RECOMMENDED.flatMap((tool) => {
    const status = statusOf(tool, naming, seen);
    return status.state === "missing" ? [{ ...status, risk: tool.risk }] : [];
  });
  if (missing.length === 0) return [];
  if (seen.pulls === 0) {
    const names = missing.map((m) => m.name).join("、");
    return [`${names} が動いているか分かりません。${NO_PULLS}（使わないものは、設定で切ります）`];
  }
  return missing.map((m) => `${m.name}: ${m.note}。このままだと、${m.risk}`);
}
