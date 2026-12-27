/**
 * 既定のブランチの `.mergify.yml` の merge_protections を PR に当て、満たすかを出す。Mergify の無いリポジトリでも、同じ決まりを使うため
 * （判定は src/github/core/merge-protections.ts）。
 *
 *   GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<repo> node --experimental-strip-types scripts/merge-protections.ts --pr <番号> [--publish]
 *   … --sha <commit>   その commit を頭に持つ、開いている PR
 *   … --all            開いている PR の全部
 *   --publish          commit status「Trunk Merge Protection」を付ける（無ければ表示だけ）。中身は、実行のログに出る
 */
import { resolve } from "node:path";

import {
  CHECK_NAME,
  summaryOf,
  TITLE,
  UNREADABLE,
  type Verdict,
} from "../src/github/core/merge-protections.ts";
import {
  allPages,
  NotFound,
  openPulls,
  type Pull,
  type Read,
  verdictOf,
} from "../src/github/pull-verdict.ts";
import { readArgs } from "./args.ts";
import { type Api, api } from "./release-review.ts";

const USAGE = "--pr <番号> | --sha <commit> | --all [--publish]";

const NONE: Verdict = { outcome: "none", rules: [] };

const readerOf =
  (call: Api): Read =>
  async (path, query) => {
    try {
      return await call(path, query);
    } catch (error) {
      if (error instanceof Error && error.message.endsWith("HTTP 404")) throw new NotFound(path);
      throw error;
    }
  };

/** 判定できないときは通さない */
const STATE: Readonly<Record<Verdict["outcome"], string>> = {
  met: "success",
  none: "success",
  waiting: "pending",
  unmet: "failure",
  unknown: "failure",
};

/** GitHub が受け取る説明の長さの上限 */
const DESCRIPTION_MAX = 140;

function descriptionOf({ outcome, rules }: Verdict): string {
  const names = rules.filter((r) => r.outcome === outcome).map((r) => r.name);
  const text = outcome === "met" ? TITLE.met : [TITLE[outcome], ...names].join(" / ");
  return [...text].slice(0, DESCRIPTION_MAX).join("");
}

/** この判定のログ。Actions の外では無い */
const { GITHUB_SERVER_URL, GITHUB_RUN_ID, GITHUB_REPOSITORY: RUN_REPOSITORY } = process.env;
const LOG =
  GITHUB_RUN_ID === undefined
    ? {}
    : { target_url: `${GITHUB_SERVER_URL}/${RUN_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` };

/**
 * チェック（check run）でなく commit status にする。Actions のトークンで作ったチェックは、同じ commit のどれかのワークフローの組に入り、
 * そのワークフローがもう一度動くと、必須チェックとして数えられなくなる。
 */
const publish = (call: Api, sha: string, verdict: Verdict): Promise<unknown> =>
  call(
    `statuses/${sha}`,
    {},
    {
      method: "POST",
      body: {
        context: CHECK_NAME,
        state: STATE[verdict.outcome],
        description: descriptionOf(verdict),
        ...LOG,
      },
    },
  );

/** 今の答えと同じか。同じ commit に書ける数には上限（1,000 件）があり、当たると、満たさなくなっても前の success が残る */
async function saidAlready(call: Api, sha: string, verdict: Verdict): Promise<boolean> {
  const statuses = await allPages<{ context: string; state: string; description: string | null }>(
    (q) => call(`commits/${sha}/statuses`, q),
  );
  const last = statuses.find((s) => s.context === CHECK_NAME);
  return last?.state === STATE[verdict.outcome] && last.description === descriptionOf(verdict);
}

/** 読めなかったときも、前の success を残さないように書いてから投げる */
export async function checkPull(call: Api, number: number, writes: boolean): Promise<Verdict> {
  const target = await call<Pull>(`pulls/${number}`);
  try {
    const verdict = (await verdictOf(readerOf(call), target.head.sha, [number])) ?? NONE;
    if (writes && !(await saidAlready(call, target.head.sha, verdict)))
      await publish(call, target.head.sha, verdict);
    return verdict;
  } catch (error) {
    if (writes) await publish(call, target.head.sha, UNREADABLE);
    throw error;
  }
}

type Target = { pr?: string | undefined; sha?: string | undefined; all?: boolean | undefined };

export async function numbersOf(call: Api, { pr, sha, all }: Target): Promise<number[]> {
  if (pr !== undefined) {
    if (!/^[1-9]\d*$/u.test(pr)) throw new Error(USAGE);
    return [Number(pr)];
  }
  if (sha === undefined && all !== true) throw new Error(USAGE);
  const open = await openPulls(call);
  return open.filter((p) => all === true || p.head.sha === sha).map((p) => p.number);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  const options = {
    pr: { type: "string" },
    sha: { type: "string" },
    all: { type: "boolean" },
    publish: { type: "boolean" },
  } as const;
  const { values } = readArgs({ options }, USAGE);
  const { GITHUB_REPOSITORY = "", GH_TOKEN = "" } = process.env;
  const call = api(GITHUB_REPOSITORY, GH_TOKEN, fetch);
  for (const number of await numbersOf(call, values)) {
    try {
      const verdict = await checkPull(call, number, values.publish === true);
      console.log(`#${number} ${TITLE[verdict.outcome]}\n${summaryOf(verdict)}`);
    } catch (error) {
      console.error(`#${number} 判定できなかった`, error);
      process.exitCode = 1;
    }
  }
}
