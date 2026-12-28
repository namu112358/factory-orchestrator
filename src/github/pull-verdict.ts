/**
 * 既定のブランチの `.mergify.yml` の merge_protections を、ある commit を頭に持つ開いている PR に当てる。GitHub から読むところ
 * （判定は core/merge-protections.ts）。Actions の道具（scripts/merge-protections.ts）と本体の Worker（dispatch/merge-protections.ts）が使う
 */
import { type CheckRun, mergeFacts, onLowerLayer, type PullFacts } from "./core/merge-facts.ts";
import {
  CONFIG_PATHS,
  judge,
  judgeAutoMerge,
  CHECK_NAME,
  type Config,
  configFrom,
  type Verdict,
} from "./core/merge-protections.ts";
import type { Facts } from "./core/mergify-condition.ts";

/** GET の答え。path は `/repos/{owner}/{repo}/` の後。404 は NotFound、ほかの失敗は別の誤りを投げる */
export type Read = <T>(path: string, query?: Record<string, string>) => Promise<T>;

export class NotFound extends Error {}

const PAGE = 100;

/** 全部のページ。途中で読めなければ投げる（一部だけで決めない） */
export async function allPages<T>(
  read: (query: Record<string, string>) => Promise<T[]>,
  page = 1,
): Promise<T[]> {
  const items = await read({ per_page: String(PAGE), page: String(page) });
  return items.length < PAGE ? items : [...items, ...(await allPages(read, page + 1))];
}

export type Pull = PullFacts["pull"] & {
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
async function brokenConfigOf(read: Read, pull: Pull, facts: Facts): Promise<string | undefined> {
  const files = facts.get("files");
  const paths = typeof files === "object" ? files.values : undefined;
  if (paths === undefined) return "変えたファイルが多く、設定を変えたかを確かめられない";
  if (!CONFIG_PATHS.some((path) => paths.includes(path))) return undefined;
  const source = await configOf(read, pull.head.sha);
  try {
    if (source !== null) configFrom(source);
    return undefined;
  } catch (error) {
    return String(error);
  }
}

const isQueuePull = (pull: Pull): boolean =>
  pull.head.repo?.full_name === pull.base.repo.full_name &&
  QUEUE_PULLS.some((q) => pull.user.login === q.author && pull.head.ref.startsWith(q.head));

/** 設定の無いリポジトリでは null。ref が無ければ既定のブランチ。PR の側の設定では決めない（PR が自分の決まりを変えられないように） */
async function configOf(read: Read, ref?: string): Promise<string | null> {
  for (const path of CONFIG_PATHS) {
    try {
      const file = await read<{ content: string }>(
        `contents/${path}`,
        ref === undefined ? {} : { ref },
      );
      const bytes = Uint8Array.from(atob(file.content), (c) => c.codePointAt(0) ?? 0);
      return new TextDecoder().decode(bytes);
    } catch (error) {
      if (!(error instanceof NotFound)) throw error;
    }
  }
  return null;
}

const WRITE_ROLES = new Set(["admin", "write"]);

/** App（`[bot]`）は協力者でないので権限を聞けない。Approve に数えない */
async function writersOf(read: Read, logins: readonly string[]): Promise<Set<string>> {
  const answers = await Promise.all(
    [...new Set(logins)].map(async (login) => {
      const path = `collaborators/${encodeURIComponent(login)}/permission`;
      const { permission } = await read<{ permission: string }>(path);
      return WRITE_ROLES.has(permission) ? [login] : [];
    }),
  );
  return new Set(answers.flat());
}

type WorkflowRun = { check_suite_id: number; path: string; event: string };
type JobRun = CheckRun & { details_url: string | null };

/** チェックに、付けたジョブのワークフローを添える。API で付けたチェックは、関係の無いワークフローの組に入るので、組からは決めない */
async function checkRunsOf(read: Read, sha: string): Promise<CheckRun[]> {
  const [runs, workflows] = await Promise.all([
    allPages<JobRun>(
      async (q) =>
        (await read<{ check_runs: JobRun[] }>(`commits/${sha}/check-runs`, q)).check_runs,
    ),
    allPages<WorkflowRun>(
      async (q) =>
        (await read<{ workflow_runs: WorkflowRun[] }>("actions/runs", { ...q, head_sha: sha }))
          .workflow_runs,
    ),
  ]);
  const bySuite = new Map(workflows.map((w) => [w.check_suite_id, w]));
  return runs.map(({ details_url: url, ...run }) => {
    if (!/\/actions\/runs\/\d+\/job\//u.test(url ?? "")) return run;
    const { path, event } = bySuite.get(run.check_suite?.id ?? 0) ?? {
      path: `読めない ${run.check_suite?.id}`,
      event: "",
    };
    return { ...run, workflow: { path, event } };
  });
}

async function factsOf(read: Read, pull: Pull): Promise<Facts> {
  const { sha } = pull.head;
  const [files, reviews, runs, statuses, compared] = await Promise.all([
    allPages<PullFacts["files"][number]>((q) => read(`pulls/${pull.number}/files`, q)),
    allPages<PullFacts["reviews"][number]>((q) => read(`pulls/${pull.number}/reviews`, q)),
    checkRunsOf(read, sha),
    allPages<PullFacts["statuses"][number]>((q) => read(`commits/${sha}/statuses`, q)),
    read<{ behind_by: number }>(`compare/${encodeURIComponent(pull.base.ref)}...${sha}`),
  ]);
  const approvers = reviews.flatMap((r) =>
    r.state === "APPROVED" && r.user?.login.endsWith("[bot]") === false ? [r.user.login] : [],
  );
  return mergeFacts({
    repository: pull.base.repo.full_name,
    pull,
    files,
    reviews,
    writers: await writersOf(read, approvers),
    // 自分の答えを条件に数えない
    runs: runs.filter((r) => r.name !== CHECK_NAME),
    // 新しい順に届くので、古い順にして、後のもので上書きする
    statuses: statuses.filter((s) => s.context !== CHECK_NAME).toReversed(),
    commitsBehind: compared.behind_by,
    // Trunk の列の位置は GitHub から読めない。列にいないとみなすと、決まりを当て続ける（厳しい側）
    queuePosition: -1,
  });
}

/** 列のツールの PR は、元の PR が通っているので、決まりを当てずに通す */
const IGNORED: Verdict = { outcome: "met", rules: [] };

function worst(verdicts: readonly Verdict[]): Verdict {
  const found = (["unmet", "unknown", "waiting", "met"] as const)
    .map((o) => verdicts.find((x) => x.outcome === o))
    .find((x) => x !== undefined) ?? { outcome: "none", rules: [] };
  return { ...found, autoMerge: verdicts.flatMap((x) => x.autoMerge ?? []) };
}

/** 設定が無くても、組み込みの決まり（Depends-On・下の層・変えた後の設定を読めるか）は当てる */
const NO_CONFIG: Config = { protections: [], autoMerge: null };

async function verdictOn(
  read: Read,
  pull: Pull,
  { protections, autoMerge }: Config,
): Promise<Verdict> {
  const facts = await factsOf(read, pull);
  const verdict = judge(protections, facts, {
    body: pull.body ?? "",
    stacked: onLowerLayer(pull),
    brokenConfig: await brokenConfigOf(read, pull, facts),
  });
  if (autoMerge === null) return verdict;
  return {
    ...verdict,
    autoMerge: [judgeAutoMerge(autoMerge, facts, { pr: pull.number, own: verdict.outcome })],
  };
}

/** その commit を頭に持つ、開いている PR */
export const numbersAt = async (read: Read, sha: string): Promise<number[]> =>
  (await openPulls(read)).filter((p) => p.head.sha === sha).map((p) => p.number);

/**
 * 答えは commit に付くので、同じ頭の commit の開いている PR を全部見て、いちばん厳しいものを返す。also は、閉じていても見る PR。
 * PR が無ければ null
 */
export async function verdictOf(
  read: Read,
  sha: string,
  also: readonly number[] = [],
): Promise<Verdict | null> {
  const [source, open] = await Promise.all([configOf(read), numbersAt(read, sha)]);
  const pulls = [...also, ...open];
  if (pulls.length === 0) return null;
  const config = source === null ? NO_CONFIG : configFrom(source);
  const one = async (number: number): Promise<Verdict> => {
    // 一覧の答えには、変えたファイルの数が無い
    const pull = await read<Pull>(`pulls/${number}`);
    if (pull.head.sha !== sha) throw new Error("読んでいる間に、頭の commit が替わった");
    return isQueuePull(pull) ? IGNORED : verdictOn(read, pull, config);
  };
  return worst(await Promise.all([...new Set(pulls)].map(one)));
}

/** GitHub が返す、変えたファイルの数の上限 */
const MAX_FILES = 3000;

/** PR が設定のファイルを変えたか。一覧が上限で切れていれば、変えたとみなす */
export async function changesConfig(read: Read, number: number): Promise<boolean> {
  const files = await allPages<PullFacts["files"][number]>((q) => read(`pulls/${number}/files`, q));
  const changed = new Set(files.flatMap((f) => [f.filename, f.previous_filename]));
  return files.length >= MAX_FILES || CONFIG_PATHS.some((path) => changed.has(path));
}

/** 判定し直す commit（開いている PR の頭） */
export const headsToJudge = async (read: Read): Promise<string[]> => [
  ...new Set((await openPulls(read)).map((p) => p.head.sha)),
];

export const openPulls = (read: Read): Promise<Pull[]> =>
  allPages<Pull>((q) => read("pulls", { ...q, state: "open" }));
