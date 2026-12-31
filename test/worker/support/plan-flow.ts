/**
 * オーケストレーター（今の姿を読んで決める形）を、試験の台（factory.ts）で流すための手助け。偽の GitHub の今の姿を人の手の代わりに変え、
 * Webhook を「この Issue を見直せ」の合図として 1 つ届ける。値はすべて作り物。
 */
import { expect } from "vitest";

import type { Factory } from "./factory.ts";
import { issueLabel } from "./inputs.ts";

export const SHA = (n: number) => n.toString(16).padStart(40, "0");
export const PR = (issue: number) => 100 + (issue % 100);
export const GO = ["next:implement"];
export const STOP = ["next:human"];

export type CheckState = "success" | "failure" | "cancelled" | "pending";

/** 頭の commit のチェック（CI の check と Pullfrog の合否。題の形はいつも通る） */
export function checks(f: Factory, sha: string, ci: CheckState, review: CheckState = ci): void {
  const run = (name: string, state: CheckState, slug?: string) => ({
    name,
    status: state === "pending" ? "in_progress" : "completed",
    conclusion: state === "pending" ? null : state,
    ...(slug ? { app: { slug } } : {}),
  });
  f.github.checks.set(sha, [
    run("check", ci),
    run("pr-title", "success"),
    run("pullfrog-approval", review, "pullfrog"),
  ]);
}

/** この Issue を見直せ（ラベルの Webhook を 1 つ。中身は使わない） */
export async function poke(f: Factory, issue: number): Promise<void> {
  await f.webhook(issueLabel(issue, "next:implement", f.now, { others: f.github.labelsOf(issue) }));
}

/** Issue のラベルを変えた（人が画面で変えた）。偽の GitHub のラベルを変え、Webhook を 1 つ届ける */
export async function label(f: Factory, issue: number, names: string[]): Promise<void> {
  f.github.labels.set(issue, new Set(names));
  await poke(f, issue);
}

/** 1 つずつ settle して、待ちに入る順を決める */
export async function put(f: Factory, issues: readonly number[], labels: string[]): Promise<void> {
  for (const issue of issues) {
    await label(f, issue, labels);
    await f.settle();
  }
}

/** 合図から実装の回を起動し、取る。合言葉を返す */
export async function start(f: Factory, issue: number, run = 1): Promise<string> {
  await label(f, issue, GO);
  await f.settle();
  const claim = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(claim, "回を取れた").toMatchObject({ claimed: true });
  await f.settle();
  return claim.token as string;
}

/** AI が作った PR を開く（draft）。sha は頭の commit */
export function openPull(f: Factory, issue: number, sha: string, draft = true): void {
  f.github.pulls.push({
    number: PR(issue),
    ref: `claude/issue-${issue}`,
    sha,
    state: "open",
    draft,
    mergedAt: null,
  });
}

export const pullOf = (f: Factory, issue: number) =>
  f.github.pulls.find((p) => p.number === PR(issue));

/** 実装の回で PR を作って終える（レビュー待ちまで） */
export async function implemented(f: Factory, issue: number, sha = SHA(issue)): Promise<string> {
  const token = await start(f, issue);
  openPull(f, issue, sha);
  expect(await f.done(issue, 1, "pr-created", token)).toBe(200);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "review-wait" });
  return token;
}

/** Approve 待ちまで（頭の commit で両方が通り、Ready にした） */
export async function approvable(f: Factory, issue: number, sha = SHA(issue)): Promise<void> {
  await implemented(f, issue, sha);
  checks(f, sha, "success");
  await poke(f, issue);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "approve-wait" });
  expect(pullOf(f, issue)?.draft, "Ready にした").toBe(false);
}

/** 偽の /fire が受けた、その Issue の起動 */
export const fires = (f: Factory, issue: number) =>
  f.fire.calls.filter(
    (c) => (JSON.parse((c.body as { text: string }).text) as { issue: number }).issue === issue,
  );

export const fired = (f: Factory, issues: readonly number[]) =>
  issues.filter((issue) => fires(f, issue).length > 0);

/** 偽の GitHub が受けた、その Issue のラベルの書き込み */
export const labelWrites = (f: Factory, issue: number) =>
  f.github.writes.filter((w) => w.path.includes(`/issues/${issue}/labels`));

/** 毎時の突き合わせと同じに、見直させる */
export async function sweepOver(f: Factory, ...issues: number[]): Promise<void> {
  await f.stub.planSweep(issues);
  await f.settle();
}

/** hits: 失敗させる呼び出し。reached: GitHub には届き、答えだけを失う。after: 失敗した後、受け直しの前に起きること */
type Fault = { hits: (r: Request) => boolean; reached: boolean; after: () => void };

/** 当たる最初の 1 回だけ、GitHub の呼び出しを 502 にする。答えは、失敗させ終えたか */
export function failOnce(f: Factory, { hits, reached, after }: Fault): () => boolean {
  const real = f.github.fetch;
  let failed = false;
  f.github.fetch = async (input, init) => {
    if (failed || !hits(new Request(input, init))) return real(input, init);
    failed = true;
    if (reached) await real(input, init);
    after();
    return new Response(null, { status: 502 });
  };
  return () => failed;
}
