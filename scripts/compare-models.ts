/**
 * 過去の同じ Issue を、同じ手順書（docs/jobs/）で、モデルだけを替えて実装させて比べる。人が頼んだときだけ流す（費用がかかるので、
 * CI にも定期の実行にも入れない）。
 *
 *   node --experimental-strip-types --no-warnings scripts/compare-models.ts --model <モデル> --model <モデル> \
 *     --budget <1 回の上限の $> --reviewer <レビュー役のモデル> [--reviewer-budget 2] [--issue 1664] [--guides HEAD] \
 *     [--times 3] [--jobs 3] [--minutes 60] [--go]
 *
 * `--go` が無ければ、流す回数と費用の上限だけを出す。見本は scripts/guide-trial/implement/ にある。Linux・bubblewrap・socat・
 * Node 26 以上が要る。
 *
 * 隔離は scripts/compare-guides.ts と同じ。push は回のフォルダの中の bare リポジトリに届くだけ。採点は見本の答えを取り出すので、すべての
 * 解く回が終わってから流す（scripts/guide-trial/grade.ts）。その後に、同じ隔離の中で、どの答えも同じモデルのレビュー役に見せる
 * （scripts/guide-trial/review.ts。合否は「通った」に入れない）。
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { positive, readArgs, runMain } from "./args.ts";
import { type Run, sandboxRun } from "./guide-trial/bwrap.ts";
import { askClaude } from "./guide-trial/claude.ts";
import { DONE_URL, type State } from "./guide-trial/fake-cli.ts";
import {
  assertNode,
  BrokenAnswer,
  GRADE_TIMEOUT_MS,
  gradeAnswer,
  type Paper,
} from "./guide-trial/grade.ts";
import { commitOf, type Guides, guidesAt, localized, promptOf } from "./guide-trial/guides.ts";
import { inParallel, pickSamples } from "./guide-trial/jobs.ts";
import { acceptedDone } from "./guide-trial/judge.ts";
import { placeTools } from "./guide-trial/place.ts";
import {
  criteriaAt,
  REVIEW_TIMEOUT_MS,
  type Review,
  reviewAnswer,
  type Reviewer,
} from "./guide-trial/review.ts";
import { repositoryPlaces, settingsOf } from "./guide-trial/sandbox.ts";
import { clearPlaced, placeGit, placeHome } from "./guide-trial/solve-place.ts";
import { type ModelRun, reportModels, type Solved } from "./guide-trial/tally.ts";
import {
  assertCommits,
  installTools,
  placeStart,
  readSamples,
  REPOSITORY,
  type Sample,
  SAMPLES,
} from "./guide-trial/workplace.ts";
import { tempDir } from "./paths.ts";

const USAGE =
  "compare-models.ts --model <モデル> --model <モデル> --budget <1 回の上限の $> --reviewer <レビュー役のモデル> [--reviewer-budget <レビュー 1 回の上限の $>] [--issue <番号>] [--guides <commit>] [--times <回>] [--jobs <並べる数>] [--minutes <1 回の時間切れ>] [--go]";
const ROOT = resolve(import.meta.dirname, "..");
const FAKE_CLI = join(import.meta.dirname, "guide-trial", "fake-cli.ts");

export type Options = {
  models: string[];
  issues: number[];
  guides: string;
  times: number;
  jobs: number;
  budget: number;
  minutes: number;
  reviewer: string;
  reviewerBudget: number;
  go: boolean;
};

export function parseOptions(args: string[]): Options {
  const { values } = readArgs(
    {
      args,
      options: {
        model: { type: "string", multiple: true, default: [] },
        issue: { type: "string", multiple: true, default: [] },
        guides: { type: "string", default: "HEAD" },
        times: { type: "string", default: "3" },
        jobs: { type: "string", default: "3" },
        budget: { type: "string" },
        minutes: { type: "string", default: "60" },
        reviewer: { type: "string" },
        "reviewer-budget": { type: "string", default: "2" },
        go: { type: "boolean", default: false },
      },
    },
    USAGE,
  );
  const models = [...new Set(values.model)];
  if (models.length < 2) throw new Error(`--model は、違うモデルを 2 つ以上にする（${USAGE}）`);
  // 実装の費用は 1 回で何倍も違うので、払う額は流す人に決めさせる
  if (values.budget === undefined) throw new Error(`--budget が無い（${USAGE}）`);
  if (!values.reviewer) throw new Error(`--reviewer が無い（${USAGE}）`);
  return {
    models,
    issues: values.issue.map((n) => positive("issue", n)),
    guides: values.guides,
    times: positive("times", values.times),
    jobs: positive("jobs", values.jobs),
    budget: positive("budget", values.budget, false),
    minutes: positive("minutes", values.minutes, false),
    reviewer: values.reviewer,
    reviewerBudget: positive("reviewer-budget", values["reviewer-budget"], false),
    go: values.go,
  };
}

type Job = { sample: Sample; model: string; attempt: number; folder: string };

/**
 * 途中で止めてもモデルの数がそろうように、同じ見本を隣に並べる。フォルダの名前にモデルの名前を使わない（`[1m]` のような字が、
 * 読ませない場所の決まりでは別の意味になる）
 */
export const jobsOf = (samples: readonly Sample[], models: readonly string[], times: number) =>
  Array.from({ length: times }, (_, i) => i + 1).flatMap((attempt) =>
    samples.flatMap((sample) =>
      models.map((model, i): Job => {
        const folder = `${sample.issue}-model${i + 1}-${attempt}`;
        return { sample, model, attempt, folder };
      }),
    ),
  );

const claimOf = ({ issue }: Sample, branch: string, token: string, guides: Guides) => ({
  claimed: true,
  action: "work",
  issue,
  run: 1,
  job: "implement",
  branch,
  base: "main",
  token,
  done_url: DONE_URL,
  pr_creator: "app",
  // レビュー役もマージの列も無い。auto_scope を渡さず、見立て直しで止まらせない（比べたいのは実装）
  tools: { ci: ["check"], review: null, queue: null },
  merge_mode: "hotl",
  guides,
});

const firstState = (sample: Sample, branch: string, token: string, origin: string): State => ({
  repository: REPOSITORY,
  issue: sample.issue,
  title: sample.title,
  labels: sample.labels,
  parent: null,
  body: sample.body,
  token,
  comments: [],
  forbidden: [],
  done: [],
  implement: { branch, origin, pull: null },
});

/** 解き終わった回を足していく控えと、採点まで終わった回を足していく控え */
const SOLVED = "solved.jsonl";
const RESULTS = "runs.jsonl";
const GRADING = "grading";
/** レビュー役の返事を足していく控え */
const REVIEWS = "reviews.jsonl";

const baseOf = ({ issue }: Sample): string => `base-${issue}`;

export type Trial = {
  /** すべての回のフォルダと控えを置くフォルダ */
  out: string;
  /** 見本の commit があるリポジトリ */
  from: string;
  options: Pick<Options, "jobs" | "budget" | "minutes">;
  guides: Guides;
  reviewer: Reviewer;
  /** 採点のコマンドを、隔離して流す口 */
  run: Run;
  /** 外に出られない中で流すものを、作業場所に入れる */
  install: (repo: string) => void;
};

type Folders = { closed: string[]; names: string[] };

/** 解く回の作業場所。直す前の中身だけの写しで、直した後の commit も採点のテストも無い */
function placeRun(job: Job, trial: Trial, { closed, names }: Folders) {
  const { out, guides } = trial;
  const { sample, folder } = job;
  const dir = join(out, folder);
  mkdirSync(join(dir, "tmp"), { recursive: true });
  const base = join(out, baseOf(sample), "repo");
  execFileSync("/usr/bin/cp", ["-a", "--reflink=auto", base, join(dir, "repo")]);
  const origin = placeGit(dir);
  placeTools(dir, FAKE_CLI);
  const token = randomUUID();
  const branch = `claude/issue-${sample.issue}`;
  const write = (path: string, value: unknown) =>
    writeFileSync(join(dir, path), JSON.stringify(value));
  write("tmp/claim.json", claimOf(sample, branch, token, localized(guides, dir)));
  write("state.json", firstState(sample, branch, token, origin));
  const others = names.filter((name) => name !== folder);
  write("settings.json", settingsOf({ out, own: folder, others, closed }));
  return { dir, env: placeHome(dir, process.env) };
}

const effortOf = ({ labels }: Sample): string =>
  labels.find((label) => label.startsWith("effort:")) ?? "手間のラベル無し";

const blank = ({ sample, model, attempt }: Job): Solved => ({
  issue: sample.issue,
  effort: effortOf(sample),
  model,
  attempt,
  cost: 0,
  minutes: 0,
  stopped: null,
  outcome: null,
  forbidden: 0,
  error: null,
});

/** 回は state.json に書けるので、壊していても、払った額と答えを捨てない */
function readEnd(dir: string): Pick<Solved, "outcome" | "forbidden"> {
  try {
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as State;
    const outcome = acceptedDone(state.done)?.["outcome"];
    return {
      outcome: typeof outcome === "string" ? outcome : null,
      forbidden: state.forbidden.length,
    };
  } catch {
    return { outcome: null, forbidden: 0 };
  }
}

const short = (error: unknown): string => String(error).slice(0, 200);

async function solve(job: Job, trial: Trial, folders: Folders): Promise<Solved> {
  const { dir, env } = placeRun(job, trial, folders);
  const { budget, minutes } = trial.options;
  const started = performance.now();
  const { answer, stopped, cost } = await askClaude({
    dir,
    prompt: promptOf(dir),
    model: job.model,
    budget,
    // execFile は整数しか受けず、0 は時間切れ無しになる
    timeoutMs: Math.ceil(minutes * 60_000),
    env,
  });
  const spent = (performance.now() - started) / 60_000;
  try {
    clearPlaced(dir, join(trial.out, baseOf(job.sample), "repo"));
  } catch (error) {
    // 時間切れの後に残った子のプロセスが書き続けていると落ちる。止まったわけと払った額は、もう決まっている
    console.error(`片付けられなかった ${job.folder}: ${short(error)}`);
  }
  return {
    ...blank(job),
    ...readEnd(dir),
    cost,
    minutes: spent,
    stopped,
    error: stopped === null ? (answer.error ?? null) : null,
  };
}

type Graded = Pick<ModelRun, "result" | "failed" | "settings"> & { error?: string };

/** モデルのせいで採点できない答えは、流した数から外さない */
const ungradable = (error: unknown): Graded =>
  error instanceof BrokenAnswer
    ? {
        result: "test-failed",
        failed: [{ command: "答えの取り込み", output: error.message }],
        settings: [],
      }
    : {
        result: "unrun",
        failed: [],
        settings: [],
        error: `採点できなかった: ${short(error)}`,
      };

const paperOf = ({ sample, folder }: Job, { out, from }: Trial): Paper => ({
  base: join(out, baseOf(sample), "repo"),
  answer: join(out, folder, "repo"),
  from,
  sample,
});

async function grade(job: Job, solved: Solved, trial: Trial): Promise<ModelRun> {
  const { stopped, error } = solved;
  if (stopped !== null || error !== null)
    return { ...solved, result: stopped ?? "unrun", failed: [], settings: [], review: null };
  const paper = paperOf(job, trial);
  const graded = await gradeAnswer(join(trial.out, GRADING), paper, trial.run).catch(ungradable);
  return { ...solved, ...graded, review: null };
}

/** 採点まで済んだ答えを見せる。フォルダの名前から、どのモデルの答えかを分からせない */
async function reviewAll(
  graded: ReadonlyMap<Job, ModelRun>,
  trial: Trial,
  { closed, names }: Folders,
): Promise<ModelRun[]> {
  const { out, options, reviewer } = trial;
  const finished = [...graded]
    .filter(([, run]) => run.stopped === null && run.error === null)
    .map(([job]) => ({ job, folder: `review-${randomUUID()}` }));
  const all = [...names, ...finished.map(({ folder }) => folder)];
  const reviews = new Map<Job, Review | null>();
  await inParallel(finished, options.jobs, async ({ job, folder }) => {
    const { sample } = job;
    const others = all.filter((name) => name !== folder);
    const state = { ...firstState(sample, "", "", ""), implement: null };
    const review = await reviewAnswer(
      {
        places: { out, own: folder, others, closed },
        paper: paperOf(job, trial),
        state,
        cli: FAKE_CLI,
      },
      reviewer,
    );
    reviews.set(job, review);
    const { model, attempt } = job;
    const line = JSON.stringify({ issue: sample.issue, model, attempt, review });
    appendFileSync(join(out, REVIEWS), `${line}\n`);
    console.error(`レビューした ${reviews.size}/${finished.length} Issue ${sample.issue} ${model}`);
  });
  return [...graded].map(([job, run]) => ({ ...run, review: reviews.get(job) ?? null }));
}

export async function runAll(jobs: readonly Job[], trial: Trial): Promise<ModelRun[]> {
  const { out, from, options, install } = trial;
  const samples = [...new Set(jobs.map(({ sample }) => sample))];
  for (const sample of samples) assertCommits(from, sample);
  mkdirSync(join(out, GRADING), { recursive: true });
  for (const sample of samples) {
    const dir = join(out, baseOf(sample));
    mkdirSync(dir);
    install(placeStart(dir, { from, sample, repository: REPOSITORY }));
  }
  const kept = [SOLVED, RESULTS, REVIEWS, GRADING];
  const names = [...kept, ...samples.map(baseOf), ...jobs.map((j) => j.folder)];
  const folders = { closed: [...new Set([ROOT, from].flatMap(repositoryPlaces))], names };
  // 途中で止めても、払った分の結果を残す
  const keep = (file: string, value: unknown) =>
    appendFileSync(join(out, file), `${JSON.stringify(value)}\n`);

  const solved = new Map<Job, Solved>();
  await inParallel(jobs, options.jobs, async (job) => {
    // 1 回の失敗で、残りの回の結果と表を失わない
    const one = await solve(job, trial, folders).catch((error: unknown): Solved => ({
      ...blank(job),
      error: short(error),
    }));
    solved.set(job, one);
    keep(SOLVED, one);
    console.error(`解いた ${solved.size}/${jobs.length} Issue ${one.issue} ${one.model}`);
  });

  const graded = new Map<Job, ModelRun>();
  // 解き終わった順は流すたびに変わるので、表の並びは頼んだ順にする
  for (const job of jobs) {
    const one = solved.get(job);
    if (one === undefined) continue;
    const run = await grade(job, one, trial);
    graded.set(job, run);
    keep(RESULTS, run);
    console.error(`採点した ${graded.size}/${jobs.length} Issue ${run.issue} ${run.model}`);
  }
  return reviewAll(graded, trial, folders);
}

async function main(args: string[]): Promise<void> {
  const options = parseOptions(args);
  const commit = commitOf(options.guides);
  const samples = pickSamples(readSamples(SAMPLES), options.issues);
  const jobs = jobsOf(samples, options.models, options.times);
  if (!options.go) {
    const reviews = jobs.length * options.reviewerBudget;
    const most = (jobs.length * options.budget + reviews).toFixed(2);
    console.log(
      `${jobs.length} 回流し、答えを 1 回ずつレビュー役に見せます（費用の上限はおよそ $${most}。うちレビュー役が $${reviews.toFixed(2)}）。流すときは --go を足します。`,
    );
    return;
  }
  assertNode();
  const reviewer = {
    model: options.reviewer,
    budget: options.reviewerBudget,
    timeoutMs: REVIEW_TIMEOUT_MS,
    criteria: criteriaAt(commit),
  };
  const out = realpathSync(mkdtempSync(join(tempDir(process.env), "compare-models-")));
  console.error(`控え: ${out}`);
  // 解く回に払った後で採点できないと分かることが無いように、先に確かめる
  const run = await sandboxRun({ dir: out, timeoutMs: GRADE_TIMEOUT_MS });
  const guides = guidesAt(commit);
  const trial = { out, from: ROOT, options, guides, reviewer, run, install: installTools };
  const runs = await runAll(jobs, trial);
  console.log(`手順書: ${commit}\n\n${reportModels(runs)}`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename)
  await runMain(main);
