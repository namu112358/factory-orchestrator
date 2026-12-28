/**
 * リファインメントと実装で、起動の口を分ける。受け口からオーケストレーター・起動の受け手・/claim・/done まで流す。
 * 外は偽の /fire（口ごとに分ける）と偽の GitHub だけ。ログイン名・URL・トークンはすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/flow/core/rules.ts";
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

/** 送り手と作った人は sender */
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

/** ブランチは `claude/issue-<番号>` */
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

/** 整えの後に、自動で next:implement を写し、同じ見直しで実装（run 2）へ進んだ（人の門は無い） */
async function readied(f: Factory, issue: number): Promise<void> {
  expect(f.github.labelsOf(issue), "自動で next:implement を写した").toEqual(
    expect.arrayContaining(["next:implement"]),
  );
  expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 2 });
}

/** 呼んだ順 */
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
    f.github.addLabel(12901, "next:refine");
    await f.webhook(labeled(12901, "next:refine", f.now, "dev-a"));
    await f.settle();
    const refining = await f.claim(12901, 1);
    expect(refining).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    await f.advance(MIN);
    expect(await f.done(12901, 1, "refined", refining.token!)).toBe(200);
    await f.settle();

    // 整えの後、オーケストレーターが合図を写して実装（run 2）
    await readied(f, 12901);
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
    f.github.addLabel(12911, "next:refine");
    await f.webhook(labeled(12911, "next:refine", f.now, "dev-a"));
    await f.settle();
    const refining = await f.claim(12911, 1);
    await f.settle();
    await f.advance(MIN);
    expect(await f.done(12911, 1, "refined", refining.token!)).toBe(200);
    await f.settle();
    await readied(f, 12911);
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
    f.github.addLabel(12921, "next:implement");
    await f.webhook(labeled(12921, "next:implement", f.now, "dev-a"));
    await f.settle();
    expect(f.fire.calls).toHaveLength(0);
    expect(await f.planOf(12921)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(12921)).toContain("state:needs-help");
    expect(
      await rows("SELECT job, result, port, detail FROM routine_fire_attempts WHERE issue = 12921"),
    ).toEqual([{ job: "implement", result: "fatal", port: null, detail: "no-routine" }]);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM runs WHERE issue = 12921 AND end_kind = 'fire-failed'",
      ),
    ).toBe(1);
  });

  it("手間の小さい Issue の実装は小さい Issue の口、直しは直しの口で起動し、見立てが足りなければ実装の口を使う", async () => {
    const f = await Factory.create("live");
    const [URL_S, URL_F] = [URL_R, "https://fire-f.invalid/v1/claude_code/routines/trig_f/fire"];
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify({
        implement: { url: URL_I, token: "test-token-i" },
        "implement-small": { url: URL_S, token: "test-token-s" },
        fix: { url: URL_F, token: "test-token-f" },
      }),
    };
    for (const url of [URL_I, URL_S, URL_F]) f.fireByUrl.set(url, new FakeFire());
    const start = async (issue: number, labels: string[]) => {
      for (const name of [...labels, "next:implement"]) f.github.addLabel(issue, name);
      await f.webhook(labeled(issue, "next:implement", f.now, "dev-a", labels));
      await f.settle();
    };
    await start(12931, ["effort:low", "risk:minor"]);
    await start(12932, ["effort:low"]);

    const run = await f.claim(12931, 1);
    await f.settle();
    f.github.pulls.push({
      number: 12961,
      ref: "claude/issue-12931",
      sha: SHA1,
      state: "open",
      draft: true,
      mergedAt: null,
    });
    await f.webhook(pullRequest(12931, 12961, f.now + 1000, "opened"));
    expect(await f.done(12931, 1, "pr-created", run.token!)).toBe(200);
    await f.settle();
    await f.advance(5 * MIN);
    checks(f, SHA1, "success", "failure");
    await f.webhook(pullfrogFailed(12931, 12961, f.now));
    await f.settle();

    expect(await attempts(12931)).toEqual([
      { run: 1, job: "implement", port: "login:dev-a/implement-small", result: "fired" },
      { run: 2, job: "fix", port: "login:dev-a/fix", result: "fired" },
    ]);
    expect(await attempts(12932)).toEqual([
      { run: 1, job: "implement", port: "login:dev-a/implement", result: "fired" },
    ]);
  });
});
