/**
 * 今の姿を読んで決める形の影（Issue #133）。PLAN_SHADOW が "1" のときだけ、指揮が偽の GitHub を読み、plan の答えを D1 の
 * plan_shadow に残す。書き込み・起動・ラベルはしない。PLAN_SHADOW が無ければ、今と同じ（GitHub を読まず、行も残さない）。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { TurnEvent } from "../../src/core/types.ts";
import { DIRECTOR_NAME, type Director } from "../../src/director.ts";
import { type ReconcileEnv, runReconcile, runReconcileShadow } from "../../src/reconcile.ts";
import { MAX_SHADOW_CALLS_PER_HOUR } from "../../src/plan-shadow.ts";
import { FAKE_REPOSITORY, FakeGithub } from "./support/fake-github.ts";

/** テストだけの設定（本物の値ではない） */
const SHADOW_VARS = {
  PLAN_SHADOW: "1",
  GITHUB_READ_TOKEN: "test-read-token",
  GITHUB_REPOSITORY: FAKE_REPOSITORY,
  GITHUB_API_URL: "https://github.invalid",
};

type Patchable = { env: Env; githubFetch: typeof fetch };

/** 指揮の設定と、影が GitHub を読む口を差し替える */
async function patch(name: string, github: FakeGithub, vars: Record<string, string> = SHADOW_VARS) {
  const stub = env.DIRECTOR.getByName(name);
  await runInDurableObject(stub, (instance: Director) => {
    const p = instance as unknown as Patchable;
    p.env = { ...p.env, ...vars } as unknown as Env;
    p.githubFetch = github.fetch;
  });
  return stub;
}

const rowsOf = async (issue: number) =>
  (
    await env.DB.prepare(
      `SELECT cause, outcome, api_calls, phase, wait, job, actions, turn, rule_phase, agree,
              status_name, status_category, want_category, status_differs
       FROM plan_shadow WHERE issue = ? ORDER BY at, rowid`,
    )
      .bind(issue)
      .all<{
        cause: string;
        outcome: string;
        api_calls: number;
        phase: string | null;
        wait: string | null;
        job: string | null;
        actions: string | null;
        turn: string | null;
        rule_phase: string;
        agree: number | null;
        status_name: string | null;
        status_category: string | null;
        want_category: string | null;
        status_differs: number | null;
      }>()
  ).results;

let seq = 0;
const event = (stub: DurableObjectStub<Director>, issue: number, e: TurnEvent) =>
  stub.receive({ deliveryId: `shadow-${++seq}`, issue, event: e });

describe("今の姿を読んで決める形の影（PLAN_SHADOW）", () => {
  it("PLAN_SHADOW が無ければ、GitHub を読まず、行も残さない（今と同じ）", async () => {
    const github = new FakeGithub({ 3301: ["status:ready", "implement:auto"] });
    const stub = await patch("plan-shadow-off", github, {});
    await event(stub, 3301, { type: "ready", at: Date.now() });
    await stub.shadowIdle();
    expect(github.calls).toEqual([]);
    expect(await rowsOf(3301)).toEqual([]);
    expect(await stub.planShadow([3301], "reconcile")).toBe(0);
  });

  it("出来事を受けたら、その Issue を読み、plan の答えを今の決まりと並べて残す。GitHub には書かない", async () => {
    const github = new FakeGithub({ 3302: ["status:ready", "implement:auto"] });
    github.statuses.set(3302, { id: 3, name: "Todo", category: "planned" });
    const stub = await patch("plan-shadow-event", github);
    await event(stub, 3302, { type: "ready", at: Date.now() });
    await stub.shadowIdle();
    const [row] = await rowsOf(3302);
    expect(row).toMatchObject({
      cause: "ready",
      outcome: "ok",
      // Issue と PR の一覧（開いた PR が無いので、チェックとレビューは読まない）
      api_calls: 2,
      // 今の決まりは、合図で待ちにして関門を通し、AI の番（実装）にした。plan も、進行中の実装の回から実装中と読む
      turn: "ai",
      rule_phase: "implementing",
      phase: "implementing",
      agree: 1,
      status_name: "Todo",
      status_category: "planned",
      want_category: "started",
      status_differs: 1,
    });
    // するはずだったこと（ラベルを status:in-progress に・ステータスを In progress に）は記録だけで、書かない
    expect(JSON.parse(row.actions ?? "[]").map((a: { type: string }) => a.type)).toEqual([
      "labels",
      "status",
    ]);
    expect(github.writes).toEqual([]);
  });

  it("係の回が無いのに、Issue のブランチに PR が開いた（B3）: 人が進めている。チェックとレビューも読む（4 回）", async () => {
    const github = new FakeGithub({ 3303: ["status:ready", "implement:auto"] });
    github.pulls.push({
      number: 93,
      ref: "claude/issue-3303",
      sha: "s3303",
      state: "open",
      draft: true,
      mergedAt: null,
    });
    github.checks.set("s3303", [{ name: "check", status: "completed", conclusion: "failure" }]);
    const stub = await patch("plan-shadow-human-pr", github);
    expect(await stub.planShadow([3303], "reconcile")).toBe(1);
    const [row] = await rowsOf(3303);
    expect(row).toMatchObject({
      outcome: "ok",
      api_calls: 4,
      phase: "human-driven",
      turn: null,
      rule_phase: "human-driven",
      agree: 1,
    });
    expect(JSON.parse(row.actions ?? "[]")).toEqual([]);
    expect(github.calls.map((c) => c.path)).toEqual([
      `/repos/${FAKE_REPOSITORY}/issues/3303`,
      `/repos/${FAKE_REPOSITORY}/pulls`,
      `/repos/${FAKE_REPOSITORY}/commits/s3303/check-runs`,
      `/repos/${FAKE_REPOSITORY}/pulls/93/reviews`,
    ]);
  });

  it("読めない Issue は、読めなかったこととして残す。上限に当たったら、残りを読まない", async () => {
    const github = new FakeGithub({ 3305: [] });
    const stub = await patch("plan-shadow-missing", github);
    await stub.planShadow([3304], "reconcile");
    expect(await rowsOf(3304)).toMatchObject([
      { outcome: "not-found", api_calls: 1, phase: null, agree: null },
    ]);
    github.failNext = { count: 1, status: 429 };
    expect(await stub.planShadow([3305, 3306], "reconcile")).toBe(1);
    expect(await rowsOf(3305)).toMatchObject([{ outcome: "rate-limited" }]);
    expect(await rowsOf(3306)).toEqual([]);
  });

  it("毎時の突き合わせで、開いている Issue を見直す", async () => {
    const github = new FakeGithub({ 3307: ["refine"] });
    await patch(DIRECTOR_NAME, github);
    const reconcileEnv = { ...env, ...SHADOW_VARS } as unknown as ReconcileEnv;
    const result = await runReconcile(reconcileEnv, Date.now(), github.fetch);
    expect(result.status).toBe("ok");
    expect(result.shadowIssues).toContain(3307);
    // 突き合わせの中では影を流さない（今の記録を先に済ませる）。影は後で流す
    await env.DIRECTOR.getByName(DIRECTOR_NAME).shadowIdle();
    expect((await rowsOf(3307)).filter((r) => r.cause === "reconcile")).toEqual([]);
    expect(await runReconcileShadow(reconcileEnv, result)).toBeGreaterThan(0);
    await env.DIRECTOR.getByName(DIRECTOR_NAME).shadowIdle();
    const rows = await rowsOf(3307);
    // 突き合わせが直した出来事（refine）を指揮が受けたときの見直しと、突き合わせの見直し。どちらもリファインメント中で、今の決まりと同じ
    expect(rows.map((r) => r.cause).toSorted()).toEqual(["reconcile", "refine"]);
    expect(rows.find((r) => r.cause === "reconcile")).toMatchObject({
      outcome: "ok",
      phase: "refining",
      rule_phase: "refining",
      agree: 1,
    });
    expect(github.writes).toEqual([]);
  });

  it("1 本の読みが例外になっても、ほかの Issue の行は残す。PR は head= で絞って読む", async () => {
    const github = new FakeGithub({ 3308: [], 3309: ["refine"] });
    const urls: string[] = [];
    const stub = env.DIRECTOR.getByName("plan-shadow-broken");
    await runInDurableObject(stub, (instance: Director) => {
      const p = instance as unknown as Patchable;
      p.env = { ...p.env, ...SHADOW_VARS } as unknown as Env;
      p.githubFetch = async (input, init) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        urls.push(`${url.pathname}${url.search}`);
        // 3308 の Issue だけ、読めない答え（JSON でない）を返す
        if (url.pathname.endsWith("/issues/3308")) return new Response("not json");
        return github.fetch(input, init);
      };
    });
    expect(await stub.planShadow([3308, 3309], "reconcile")).toBe(2);
    expect(await rowsOf(3308)).toMatchObject([{ outcome: "failed", phase: null }]);
    expect(await rowsOf(3309)).toMatchObject([{ outcome: "ok", phase: "refine-wait" }]);
    expect(urls).toContain(
      `/repos/${FAKE_REPOSITORY}/pulls?state=all&head=${encodeURIComponent("owner:claude/issue-3309")}&per_page=100`,
    );
  });

  it("1 時間に読む回数の上限（出来事ごとの見直しも合わせて）に達したら、読まない", async () => {
    const github = new FakeGithub({ 3310: ["refine"] });
    const stub = await patch("plan-shadow-hourly", github);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS shadow_reads (hour INTEGER PRIMARY KEY, calls INTEGER NOT NULL)",
      );
      state.storage.sql.exec(
        "INSERT INTO shadow_reads (hour, calls) VALUES (?, ?)",
        Math.floor(Date.now() / 3_600_000),
        MAX_SHADOW_CALLS_PER_HOUR,
      );
    });
    expect(await stub.planShadow([3310], "issues")).toBe(0);
    expect(github.calls).toEqual([]);
  });
});
