/**
 * 実装の見本（scripts/guide-trial/implement/）が採点に使えるかを、モデルを呼ばずに確かめる。見本のテストが、直す前では落ち、元の直しでは
 * 通り、元の直しで「コマンド」の 4 つも通れば使える。
 *
 *   node --experimental-strip-types --no-warnings scripts/check-samples.ts [--issue 1664]
 *
 * Linux・bubblewrap・Node 26 以上が要る。1 件に数分かかる（4 つの検査を全部流すため）。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { positive, readArgs, runMain } from "./args.ts";
import { sandboxRun, type Run } from "./guide-trial/bwrap.ts";
import { assertNode, GRADE_TIMEOUT_MS, gradeAnswer, testFailures } from "./guide-trial/grade.ts";
import { pickSamples } from "./guide-trial/jobs.ts";
import { git } from "./guide-trial/place.ts";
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

const USAGE = "check-samples.ts [--issue <番号>]";
const ROOT = resolve(import.meta.dirname, "..");

/** 元の PR の中身を、答えの作業フォルダと同じ形に置く */
function placeFix(dir: string, from: string, { after }: Sample): string {
  const fix = join(dir, "fix");
  mkdirSync(fix);
  const archive = join(dir, "fix.tar");
  git(from, "archive", "--output", archive, after);
  execFileSync("/usr/bin/tar", ["-xf", archive, "-C", fix]);
  return fix;
}

const LOCKFILE = "pnpm-lock.yaml";

type Tools = { run: Run; install: (repo: string) => void };

/** 見本を使えない理由。空なら使える */
export async function sampleProblems(
  dir: string,
  from: string,
  sample: Sample,
  { run, install }: Tools,
): Promise<string[]> {
  assertCommits(from, sample);
  if (git(from, "diff", "--name-only", sample.before, sample.after, "--", LOCKFILE) !== "")
    return ["依存を変えた PR（外に出られない採点では、足した依存が入らない）"];
  const base = placeStart(dir, { from, sample, repository: REPOSITORY });
  install(base);
  const paper = { base, from, sample };
  if ((await testFailures(dir, { ...paper, answer: base }, run)).length === 0)
    return ["見本のテストが、直す前から通る"];
  const answer = placeFix(dir, from, sample);
  const { result, failed } = await gradeAnswer(dir, { ...paper, answer }, run);
  if (result === "passed") return [];
  const what = result === "test-failed" ? "見本のテスト" : "検査";
  return failed.map(({ command, output }) => `元の直しで${what}が落ちる: ${command}\n${output}`);
}

async function checkSample(sample: Sample): Promise<boolean> {
  const dir = realpathSync(mkdtempSync(join(tempDir(process.env), "check-samples-")));
  try {
    const run = await sandboxRun({ dir, timeoutMs: GRADE_TIMEOUT_MS });
    const problems = await sampleProblems(dir, ROOT, sample, { run, install: installTools });
    console.log(`Issue ${sample.issue}: ${problems.length === 0 ? "使える" : "使えない"}`);
    for (const problem of problems) console.log(`- ${problem}`);
    return problems.length === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(args: string[]): Promise<void> {
  assertNode();
  const { values } = readArgs(
    { args, options: { issue: { type: "string", multiple: true, default: [] } } },
    USAGE,
  );
  for (const sample of pickSamples(
    readSamples(SAMPLES),
    values.issue.map((n) => positive("issue", n)),
  ))
    if (!(await checkSample(sample))) process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename)
  await runMain(main);
