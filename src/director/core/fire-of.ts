import type { Job } from "../../flow/core/types.ts";
import type { Observed } from "../../github/core/observe.ts";
import { findingsMark, type FixRun, reasonMark } from "./reassess.ts";

type Fire = {
  type: "fire";
  issue: number;
  run: number;
  job: Job;
  pr: number | null;
  sha: string | null;
} & ReturnType<typeof reasonMark> &
  ReturnType<typeof findingsMark>;

/** 今の PR に向けて起動する仕事（PR と頭を渡す） */
const PULL_JOBS: ReadonlySet<Job> = new Set<Job>(["fix", "rereview", "reassess"]);

/** 起動の書き込み。job が null（起動しない）なら無い */
export function fireOf(
  job: Job | null,
  runs: readonly (FixRun & { run: number })[],
  obs: Observed,
): Fire[] {
  if (job === null) return [];
  const pull = obs.pull?.state === "open" ? obs.pull : null;
  const pr = PULL_JOBS.has(job) ? (pull?.number ?? null) : null;
  const sha = pull?.headSha ?? null;
  const run = Math.max(0, ...runs.map((r) => r.run)) + 1;
  const mark = { ...reasonMark(job, runs, pull), ...findingsMark(job, pull) };
  return [{ type: "fire", issue: obs.issue, run, job, pr, sha, ...mark }];
}
