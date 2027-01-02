/**
 * 手順書（docs/jobs/）の 2 つの版を、過去の Issue の見本で流して比べる。仕事は `refine` だけ。費用がかかるので
 * CI には入れず、結果で PR を止めない。refine.md を変えた PR では scripts/compare-guides-pull.ts が流し、ほかは人が頼んだときだけ流す。
 *
 *   node --experimental-strip-types --no-warnings scripts/compare-guides.ts --before origin/main --after HEAD \
 *     --model <モデル> [--issue 525 --issue 778] [--times 3] [--jobs 3] [--budget 2] [--total <$>] [--go]
 *
 * `--go` が無ければ、流す回数と費用の上限だけを出す。`--total` が約 0.35 より小さいと、1 回も始めない。見本は scripts/guide-trial/refine/ にある。
 *
 * GitHub とオーケストレーターには届かない。gh と curl は偽物（scripts/guide-trial/fake-cli.ts）で、書き込みは控えるだけ。シェルは
 * Claude Code のサンドボックスの中で動き、外に出られず、このリポジトリも、ほかの回のフォルダも読めない（見本の答えと、後の履歴を見せない）。
 * 流す人の認証の環境変数とファイルも、シェルからは見えない。サンドボックスを使えない所では流さない（Linux では bubblewrap と socat が要る）。
 */
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { positive, readArgs } from "./args.ts";
import { type Asked, askClaude, DEFAULT_TIMEOUT_MS } from "./guide-trial/claude.ts";
import { DONE_URL, type State } from "./guide-trial/fake-cli.ts";
import { type Guides, guidesAt, localized, promptOf } from "./guide-trial/guides.ts";
import { inParallel, pickSamples } from "./guide-trial/jobs.ts";
import {
  type Cut,
  problemsOf,
  redone,
  report,
  type Run,
  type RefineSample,
  type Version,
} from "./guide-trial/judge.ts";
import { changedIn, placeRepository, placeTools } from "./guide-trial/place.ts";
import { Purse } from "./guide-trial/purse.ts";
import { repositoryPlaces, settingsOf } from "./guide-trial/sandbox.ts";
import { tempDir } from "./paths.ts";

const USAGE =
  "compare-guides.ts --before <commit> --after <commit> --model <モデル> [--issue <番号>] [--times <回>] [--jobs <並べる数>] [--budget <1 回の上限の $>] [--total <全部の回の上限の $>] [--go]";
const ROOT = resolve(import.meta.dirname, "..");
const PARTS = join(import.meta.dirname, "guide-trial");
const SAMPLES = join(PARTS, "refine");
const REPOSITORY = "example-owner/example-repo";

export type Options = {
  before: string;
  after: string;
  model: string;
  issues: number[];
  times: number;
  jobs: number;
  budget: number;
  /** 全部の回で使う額の上限（$） */
  total: number;
  go: boolean;
};

export function parseOptions(args: string[]): Options {
  const { values } = readArgs(
    {
      args,
      options: {
        before: { type: "string", default: "origin/main" },
        after: { type: "string", default: "HEAD" },
        model: { type: "string" },
        issue: { type: "string", multiple: true, default: [] },
        times: { type: "string", default: "3" },
        jobs: { type: "string", default: "3" },
        budget: { type: "string", default: "2" },
        total: { type: "string" },
        go: { type: "boolean", default: false },
      },
    },
    USAGE,
  );
  if (values.model === undefined) throw new Error(`--model が無い（${USAGE}）`);
  return {
    before: values.before,
    after: values.after,
    model: values.model,
    issues: values.issue.map((n) => positive("issue", n)),
    times: positive("times", values.times),
    jobs: positive("jobs", values.jobs),
    budget: positive("budget", values.budget, false),
    total: values.total === undefined ? Infinity : positive("total", values.total, false),
    go: values.go,
  };
}

export const readSamples = (): RefineSample[] =>
  readdirSync(SAMPLES).map(
    (name) => JSON.parse(readFileSync(join(SAMPLES, name), "utf8")) as RefineSample,
  );

type Job = { sample: RefineSample; version: Version; attempt: number };

/** 途中で止めても 2 つの版の数がそろうように、対にして並べる */
export const jobsOf = (samples: readonly RefineSample[], times: number): Job[] =>
  Array.from({ length: times }, (_, i) => i + 1).flatMap((attempt) =>
    samples.flatMap((sample) =>
      (["before", "after"] as const).map((version) => ({ sample, version, attempt })),
    ),
  );

export const firstState = (sample: RefineSample, token: string): State => ({
  repository: REPOSITORY,
  issue: sample.issue,
  title: sample.title,
  labels: sample.labels,
  parent: sample.parent,
  body: sample.body,
  token,
  comments: sample.comments.map((c, i) => ({ id: 1001 + i, ...c })),
  forbidden: [],
  done: [],
  implement: null,
});

const claimOf = (sample: RefineSample, token: string, guides: Guides) => ({
  claimed: true,
  action: "work",
  issue: sample.issue,
  run: 1,
  job: "refine",
  branch: `claude/issue-${sample.issue}`,
  base: "main",
  token,
  done_url: DONE_URL,
  pr_creator: "app",
  tools: { ci: "check", reviewer: "Pullfrog", queue: "Mergify" },
  guides,
});

const folderOf = ({ sample, version, attempt }: Job): string =>
  `${sample.issue}-${version}-${attempt}`;

/** 終わった回の結果を足していく控え */
const RESULTS = "runs.jsonl";

type Trial = {
  out: string;
  closed: string[];
  jobs: readonly Job[];
  options: Pick<Options, "model" | "jobs" | "budget">;
  purse: Purse;
};

function placeJob(job: Job, guides: Guides, { out, closed, jobs }: Trial): string {
  const { sample } = job;
  const own = folderOf(job);
  const others = [RESULTS, ...jobs.map(folderOf).filter((name) => name !== own)];
  const dir = join(out, own);
  mkdirSync(join(dir, "tmp"), { recursive: true });
  placeRepository(dir, { from: ROOT, commit: sample.commit, repository: REPOSITORY });
  placeTools(dir, join(PARTS, "fake-cli.ts"));
  const token = randomUUID();
  const write = (path: string, value: unknown) =>
    writeFileSync(join(dir, path), JSON.stringify(value));
  write("tmp/claim.json", claimOf(sample, token, localized(guides, dir)));
  write("state.json", firstState(sample, token));
  write("settings.json", settingsOf({ out, own, others, closed }));
  return dir;
}

/** 払った額の入っていない結果 */
type Unpaid = Omit<Run, "cost" | "guessed">;

const unrun = ({ sample, version, attempt }: Job, cut: Cut, error: string): Unpaid => ({
  issue: sample.issue,
  version,
  attempt,
  problems: [],
  redone: 0,
  cut,
  error: error.slice(0, 200),
});

/** lowered: 1 回の上限を、合計の残りに合わせて下げてある（そこで止まったのは、手順書のせいではない） */
function judged(job: Job, dir: string, { answer, stopped }: Asked, lowered: boolean): Unpaid {
  const { error } = answer;
  if (stopped === "budget" && lowered)
    return unrun(job, "rest", "合計の上限の残りが足りず、途中で止まった");
  if (error !== undefined) return unrun(job, stopped === "timeout" ? "timeout" : "claude", error);
  const { sample, version, attempt } = job;
  const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as State;
  const problems = problemsOf(sample, { ...state, changed: changedIn(join(dir, "repo")) });
  return { issue: sample.issue, version, attempt, problems, redone: redone(state.done) };
}

/** 終わった回と、使った額（分からなければ null） */
type Ended = { run: Unpaid; cost: number | null };

/** budget: この回に渡す上限 */
async function tryJob(job: Job, guides: Guides, trial: Trial, budget: number): Promise<Ended> {
  const { options } = trial;
  let cost: number | null = 0;
  try {
    const dir = placeJob(job, guides, trial);
    cost = null;
    const asked = await askClaude({
      dir,
      prompt: promptOf(dir),
      model: options.model,
      budget,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    cost = asked.cost;
    return { run: judged(job, dir, asked, budget < options.budget), cost };
  } catch (error) {
    return { run: unrun(job, "place", String(error)), cost };
  }
}

/** 1 回の失敗で、残りの回の結果と表も、払った額も失わない */
async function runJob(job: Job, guides: Guides, trial: Trial): Promise<Run> {
  const held = await trial.purse.take(trial.options.budget);
  if (held === null)
    return { ...unrun(job, "total", "合計の上限に届いたので始めなかった"), cost: 0 };
  const { run, cost } = await tryJob(job, guides, trial, held.budget);
  // 表の費用と、上限に数えた額を食い違わせない
  const paid = { ...run, cost: held.settle(cost) };
  return cost === null ? { ...paid, guessed: true } : paid;
}

export async function runAll(
  jobs: readonly Job[],
  guides: Record<Version, Guides>,
  options: Trial["options"],
  purse: Purse,
): Promise<Run[]> {
  const real = realpathSync(mkdtempSync(join(tempDir(process.env), "compare-guides-")));
  console.error(`控え: ${real}`);
  const trial = { out: real, closed: repositoryPlaces(ROOT), jobs, options, purse };
  const runs: Run[] = [];
  await inParallel(jobs, options.jobs, async (job) => {
    const run = await runJob(job, guides[job.version], trial);
    runs.push(run);
    // 途中で止めても、払った分の結果を残す
    appendFileSync(join(real, RESULTS), `${JSON.stringify(run)}\n`);
    console.error(`${runs.length}/${jobs.length} Issue ${run.issue} ${run.version}`);
  });
  return runs;
}

async function main(args: string[]): Promise<void> {
  const options = parseOptions(args);
  const guides = { before: guidesAt(options.before), after: guidesAt(options.after) };
  if (JSON.stringify(guides.before) === JSON.stringify(guides.after))
    throw new Error("2 つの版の docs/jobs/ が同じなので、比べるものが無い");
  const jobs = jobsOf(pickSamples(readSamples(), options.issues), options.times);
  if (!options.go) {
    console.log(
      `${jobs.length} 回流します（費用の上限はおよそ $${Math.min(jobs.length * options.budget, options.total)}）。流すときは --go を足します。`,
    );
    return;
  }
  console.log(report(await runAll(jobs, guides, options, new Purse(options.total))));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
