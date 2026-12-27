/**
 * 既定のブランチの `.mergify.yml` の merge_protections を PR に当て、満たすかを出す。Mergify の無いリポジトリでも、同じ決まりを使うため
 * （判定は src/github/core/merge-protections.ts）。
 *
 *   GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<repo> node --experimental-strip-types scripts/merge-protections.ts --pr <番号> [--publish]
 *   … --sha <commit>   その commit を頭に持つ、開いている PR
 *   … --all            開いている PR の全部
 *   --publish          commit status「Merge Protections」を付ける（無ければ表示だけ）。中身は、実行のログに出る
 */
import { resolve } from "node:path";

import {
  type CheckRun,
  mergeFacts,
  onLowerLayer,
  type PullFacts,
} from "../src/github/core/merge-facts.ts";
import {
  CONFIG_PATHS,
  judge,
  protectionsOf,
  type Verdict,
} from "../src/github/core/merge-protections.ts";
import type { Facts, Outcome } from "../src/github/core/mergify-condition.ts";
import { readArgs } from "./args.ts";
import { type Api, api } from "./release-review.ts";

const CHECK_NAME = "Merge Protections";
const USAGE = "--pr <番号> | --sha <commit> | --all [--publish]";

const PAGE = 100;

/** 全部のページ。途中で読めなければ投げる（一部だけで決めない） */
async function allPages<T>(
  read: (query: Record<string, string>) => Promise<T[]>,
  page = 1,
): Promise<T[]> {
  const items = await read({ per_page: String(PAGE), page: String(page) });
  return items.length < PAGE ? items : [...items, ...(await allPages(read, page + 1))];
}

type Pull = PullFacts["pull"] & {
  state: string;
  head: { sha: string };
  base: { sha: string; repo: { default_branch: string; full_name: string } };
};

/** 列のツールが、まとめて試すために作る PR。元の PR が決まりを通っているので当てない */
const QUEUE_PULLS = [
  { author: "trunk-io[bot]", head: "trunk-merge/" },
  { author: "mergify[bot]", head: "mergify/merge-queue/" },
];

/** PR が設定を変えるなら、変えた後の設定を読めない理由。読めない設定が入ると、後の PR が全部止まるため */
async function brokenConfigOf(call: Api, pull: Pull, facts: Facts): Promise<string | undefined> {
  const files = facts.get("files");
  const paths = typeof files === "object" ? files.values : undefined;
  if (paths === undefined) return "変えたファイルが多く、設定を変えたかを確かめられない";
  if (!CONFIG_PATHS.some((path) => paths.includes(path))) return undefined;
  const source = await configOf(call, pull.head.sha);
  try {
    if (source !== null) protectionsOf(source);
    return undefined;
  } catch (error) {
    return String(error);
  }
}

const isQueuePull = (pull: Pull): boolean =>
  pull.head.repo?.full_name === pull.base.repo.full_name &&
  QUEUE_PULLS.some((q) => pull.user.login === q.author && pull.head.ref.startsWith(q.head));

/** 設定の無いリポジトリでは null。PR の側の設定は読まない（PR が自分の決まりを変えられないように） */
async function configOf(call: Api, ref: string): Promise<string | null> {
  for (const path of CONFIG_PATHS) {
    try {
      const file = await call<{ content: string }>(`contents/${path}`, { ref });
      return Buffer.from(file.content, "base64").toString("utf8");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.endsWith("HTTP 404")) throw error;
    }
  }
  return null;
}

const WRITE_ROLES = new Set(["admin", "write"]);

/** App（`[bot]`）は協力者でないので権限を聞けない。Approve に数えない */
async function writersOf(call: Api, logins: readonly string[]): Promise<Set<string>> {
  const answers = await Promise.all(
    [...new Set(logins)].map(async (login) => {
      const path = `collaborators/${encodeURIComponent(login)}/permission`;
      const { permission } = await call<{ permission: string }>(path);
      return WRITE_ROLES.has(permission) ? [login] : [];
    }),
  );
  return new Set(answers.flat());
}

async function factsOf(call: Api, pull: Pull): Promise<Facts> {
  const { sha } = pull.head;
  const [files, reviews, runs, statuses, compared] = await Promise.all([
    allPages<PullFacts["files"][number]>((q) => call(`pulls/${pull.number}/files`, q)),
    allPages<PullFacts["reviews"][number]>((q) => call(`pulls/${pull.number}/reviews`, q)),
    allPages<CheckRun>(
      async (q) =>
        (await call<{ check_runs: CheckRun[] }>(`commits/${sha}/check-runs`, q)).check_runs,
    ),
    allPages<PullFacts["statuses"][number]>((q) => call(`commits/${sha}/statuses`, q)),
    call<{ behind_by: number }>(`compare/${encodeURIComponent(pull.base.ref)}...${sha}`),
  ]);
  const approvers = reviews.flatMap((r) =>
    r.state === "APPROVED" && r.user?.login.endsWith("[bot]") === false ? [r.user.login] : [],
  );
  return mergeFacts({
    repository: pull.base.repo.full_name,
    pull,
    files,
    reviews,
    writers: await writersOf(call, approvers),
    // 自分の答えを条件に数えない
    runs: runs.filter((r) => r.name !== CHECK_NAME),
    // 新しい順に届くので、古い順にして、後のもので上書きする
    statuses: statuses.filter((s) => s.context !== CHECK_NAME).toReversed(),
    commitsBehind: compared.behind_by,
    // Trunk の列の位置は GitHub から読めない。列にいないとみなすと、決まりを当て続ける（厳しい側）
    queuePosition: -1,
  });
}

const MARK: Readonly<Record<Outcome, string>> = {
  met: "満たした",
  waiting: "チェックを待っている",
  unmet: "満たしていない",
  unknown: "判定できない",
};

const summaryOf = ({ rules }: Verdict): string =>
  rules
    .map(({ name, outcome, left }) =>
      [`### ${MARK[outcome]}: ${name}`, ...left.map((c) => `- \`${c}\``)].join("\n"),
    )
    .join("\n\n");

const TITLE: Readonly<Record<Verdict["outcome"], string>> = {
  ...MARK,
  met: "マージの決まりをすべて満たした",
  none: "当たる決まりが無い",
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

/** 列のツールの PR は、元の PR が通っているので、決まりを当てずに通す */
const IGNORED: Verdict = { outcome: "met", rules: [] };

const worst = (verdicts: readonly Verdict[]): Verdict =>
  (["unmet", "unknown", "waiting", "met"] as const)
    .map((o) => verdicts.find((x) => x.outcome === o))
    .find((x) => x !== undefined) ?? { outcome: "none", rules: [] };

/** 答えは commit に付くので、同じ頭の commit の開いている PR を全部見て、いちばん厳しいものを返す */
async function verdictOf(call: Api, target: Pull): Promise<Verdict> {
  const source = await configOf(call, target.base.repo.default_branch);
  const protections = source === null ? [] : protectionsOf(source);
  const { sha } = target.head;
  const open = await openPulls(call);
  const pulls = [target.number, ...open.filter((p) => p.head.sha === sha).map((p) => p.number)];
  const one = async (number: number): Promise<Verdict> => {
    // 一覧の答えには、変えたファイルの数が無い
    const pull = await call<Pull>(`pulls/${number}`);
    if (pull.head.sha !== sha) throw new Error("読んでいる間に、頭の commit が替わった");
    if (isQueuePull(pull)) return IGNORED;
    const facts = await factsOf(call, pull);
    return judge(protections, facts, {
      body: pull.body ?? "",
      stacked: onLowerLayer(pull),
      brokenConfig: await brokenConfigOf(call, pull, facts),
    });
  };
  return worst(await Promise.all([...new Set(pulls)].map(one)));
}

const openPulls = (call: Api): Promise<Pull[]> =>
  allPages<Pull>((q) => call("pulls", { ...q, state: "open" }));

const UNREADABLE: Verdict = {
  outcome: "unknown",
  rules: [{ name: "設定か PR を読めなかった", outcome: "unknown", left: [] }],
};

/** 読めなかったときも、前の success を残さないように書いてから投げる */
export async function checkPull(call: Api, number: number, writes: boolean): Promise<Verdict> {
  const target = await call<Pull>(`pulls/${number}`);
  try {
    const verdict = await verdictOf(call, target);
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
