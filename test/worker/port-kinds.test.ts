/**
 * リファインメントと実装で、起動の口を分ける（Issue #129）。受け口から指揮・起動の受け手・/claim・/done まで流す。
 * 外は偽の /fire（口ごとに分ける）と偽の GitHub だけ。ログイン名・URL・トークンはすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/core/rules.ts";
import { clearRecords, count, Factory, MIN, pullRequest, rows } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { checks } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const URL_R = "https://fire-r.invalid/v1/claude_code/routines/trig_r/fire";
const URL_I = "https://fire-i.invalid/v1/claude_code/routines/trig_i/fire";
const SHA1 = "1".repeat(40);

const iso = (t: number) => new Date(t).toISOString();

/** Issue のラベルを付けた（送り手と作った人は sender） */
const labeled = (
  issue: number,
  label: string,
  at: number,
  sender: string,
  others: string[] = [],
) => ({
  event: "issues",
  payload: {
    action: "labeled",
    issue: {
      number: issue,
      updated_at: iso(at),
      labels: [label, ...others].map((name) => ({ name })),
      user: { login: sender },
    },
    label: { name: label },
    sender: { login: sender },
  },
});

/** Pullfrog の合否のチェックが終わった（ブランチは `claude/issue-<番号>`） */
const pullfrogFailed = (issue: number, pr: number, at: number) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      name: PULLFROG_CHECK_NAME,
      conclusion: "failure",
      status: "completed",
      head_sha: SHA1,
      completed_at: iso(at),
      app: { slug: PULLFROG_APP_SLUG },
      pull_requests: [
        {
          number: pr,
          head: { ref: `claude/issue-${issue}`, sha: SHA1, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    },
    sender: { login: `${PULLFROG_APP_SLUG}[bot]` },
  },
});

/** 整えの後に、sender が status:ready を付けた（係が implement:auto を書いた後。足りないものの人待ちを解く） */
async function ready(f: Factory, issue: number, sender: string): Promise<void> {
  expect(await f.planOf(issue)).toMatchObject({ phase: "human-wait", wait: "missing" });
  expect(f.github.labelsOf(issue), "係が implement:auto を書いた").toContain("implement:auto");
  f.github.addLabel(issue, "status:ready");
  await f.webhook(labeled(issue, "status:ready", f.now, sender, ["implement:auto"]));
  await f.settle();
}

/** 起動の試みの記録（呼んだ口・仕事。呼んだ順） */
const attempts = (issue: number) =>
  rows(
    `SELECT run, job, port, result FROM routine_fire_attempts
     WHERE issue = ${issue} AND result IS NOT NULL ORDER BY called_at, rowid`,
  );

describe("種類ごとの口", () => {
  it("リファインメントの回は refine の口、実装・直しの回は implement の口で起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify({
        refine: [{ url: URL_R, token: "test-token-r" }],
        implement: [{ url: URL_I, token: "test-token-i" }],
      }),
    };
    const [refinePort, implementPort] = [new FakeFire(), new FakeFire()];
    f.fireByUrl.set(URL_R, refinePort);
    f.fireByUrl.set(URL_I, implementPort);

    // リファインメント（run 1）
    f.github.addLabel(12901, "refine");
    await f.webhook(labeled(12901, "refine", f.now, "dev-a"));
    await f.settle();
    const refining = await f.claim(12901, 1);
    expect(refining).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    await f.advance(MIN);
    expect(await f.done(12901, 1, "refined", refining.token!)).toBe(200);
    await f.settle();

    // 整えの後、人が status:ready を付けて実装（run 2）
    await ready(f, 12901, "dev-a");
    const implementing = await f.claim(12901, 2);
    expect(implementing).toMatchObject({ claimed: true, job: "implement" });
    await f.settle();
    f.github.pulls.push({
      number: 12951,
      ref: "claude/issue-12901",
      sha: SHA1,
      state: "open",
      draft: true,
      mergedAt: null,
    });
    await f.webhook(pullRequest(12901, 12951, f.now + 1000, "opened"));
    expect(await f.done(12901, 2, "pr-created", implementing.token!)).toBe(200);
    await f.settle();

    // Pullfrog の失敗で直し（run 3）
    await f.advance(5 * MIN);
    checks(f, SHA1, "success", "failure");
    await f.webhook(pullfrogFailed(12901, 12951, f.now));
    await f.settle();
    expect(await f.planOf(12901)).toMatchObject({ turn: "ai", run: 3, job: "fix" });

    expect(refinePort.calls.map((c) => c.authorization)).toEqual(["Bearer test-token-r"]);
    expect(implementPort.calls.map((c) => c.authorization)).toEqual([
      "Bearer test-token-i",
      "Bearer test-token-i",
    ]);
    expect(f.fire.calls).toHaveLength(0);
    expect(await attempts(12901)).toEqual([
      { run: 1, job: "refine", port: "login:dev-a/refine", result: "fired" },
      { run: 2, job: "implement", port: "login:dev-a/implement", result: "fired" },
      { run: 3, job: "fix", port: "login:dev-a/implement", result: "fired" },
    ]);
  });

  it("種類を書かない値（#128 の形）は、リファインメントにも実装にも同じ口を使う", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([{ url: URL_R, token: "test-token-shared" }]),
    };
    const shared = new FakeFire();
    f.fireByUrl.set(URL_R, shared);
    f.github.addLabel(12911, "refine");
    await f.webhook(labeled(12911, "refine", f.now, "dev-a"));
    await f.settle();
    const refining = await f.claim(12911, 1);
    await f.settle();
    await f.advance(MIN);
    expect(await f.done(12911, 1, "refined", refining.token!)).toBe(200);
    await f.settle();
    await ready(f, 12911, "dev-a");
    expect(await attempts(12911)).toEqual([
      { run: 1, job: "refine", port: "login:dev-a", result: "fired" },
      { run: 2, job: "implement", port: "login:dev-a", result: "fired" },
    ]);
    expect(shared.calls).toHaveLength(2);
  });

  it("片方の種類だけを書いた人の、書いていない種類の仕事は、既定の口でも起動せずに人待ち（起動の失敗）にする", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify({ refine: { url: URL_R, token: "test-token-r" } }),
    };
    f.fireByUrl.set(URL_R, new FakeFire());
    f.github.addLabel(12921, "implement:auto");
    f.github.addLabel(12921, "status:ready");
    await f.webhook(labeled(12921, "implement:auto", f.now, "dev-a"));
    await f.webhook(labeled(12921, "status:ready", f.now + 1, "dev-a", ["implement:auto"]));
    await f.settle();
    expect(f.fire.calls).toHaveLength(0);
    expect(await f.planOf(12921)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(12921)).toContain("needs:help");
    expect(
      await rows("SELECT job, result, port, detail FROM routine_fire_attempts WHERE issue = 12921"),
    ).toEqual([{ job: "implement", result: "fatal", port: null, detail: "no-routine" }]);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM runs WHERE issue = 12921 AND end_kind = 'fire-failed'",
      ),
    ).toBe(1);
  });
});
