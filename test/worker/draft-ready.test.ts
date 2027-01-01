/** 付いた、設定に無いチェックを Ready の条件にし、Ready の後に落ちても直しに回す（受け口・偽の GitHub・起動・台帳まで通す）。値はすべて作り物 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_FIXES, OUTSIDE_DEADLINE_MS, ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory } from "./support/factory.ts";
import type { FakePull } from "./support/fake-github.ts";
import { pullRequest } from "./support/inputs.ts";
import { checks, fires, implemented, poke, pullOf, SHA } from "./support/plan-flow.ts";
import { clearRecords, count } from "./support/records.ts";

const OWN_APP = ROUTINE_PR_AUTHOR.replace("[bot]", "");
const HOUR = 60 * 60_000;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** conclusion が null なら流れている途中 */
const extra = (name: string, conclusion: string | null, slug = "extra-app", minute = 0) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: { slug },
  started_at: new Date(Date.UTC(2026, 11, 30, 0, minute)).toISOString(),
});
type Extra = ReturnType<typeof extra>;

/** 衝突した PR で、Socket が見ずに終えた形 */
const SOCKET_SKIPPED = extra("Socket Security: Pull Request Alerts", "neutral", "socket-security");

/** 設定の名前とレビュー役は通り、ほかに more が付いている */
function green(f: Factory, sha: string, more: Extra[]): void {
  checks(f, sha, "success");
  f.github.checks.set(sha, [...(f.github.checks.get(sha) ?? []), ...more]);
}

/** 人待ちに入った回数 */
const told = (issue: number) =>
  count(
    `SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ${issue} AND actions LIKE '%"type":"wait"%'`,
  );

const see = async (f: Factory, issue: number, more: Extra[], sha = SHA(issue)) => {
  green(f, sha, more);
  await poke(f, issue);
  await f.settle();
};

describe("Issue のブランチの PR の、Ready の後", () => {
  /** 通って Ready になった PR */
  const readied = async (issue: number) => {
    const f = await Factory.create("live");
    await implemented(f, issue);
    await see(f, issue, []);
    expect(pullOf(f, issue)?.draft).toBe(false);
    return f;
  };

  /** 列に入っても外れても人待ちのままで、起動せず、チェックが通れば解ける */
  const heldInQueue = async (f: Factory, issue: number, scan: Extra, wait: string) => {
    const { sha } = pullOf(f, issue)!;
    const before = fires(f, issue).length;
    for (const queue of [null, "neutral"]) {
      await see(f, issue, [extra("Mergify Merge Queue", queue, "mergify"), scan], sha);
      expect(await f.planOf(issue)).toMatchObject({ phase: "human-wait", wait });
    }
    expect(fires(f, issue)).toHaveLength(before);
    const passing = [extra("Mergify Merge Queue", null, "mergify"), extra("scan", "success")];
    await see(f, issue, passing, sha);
    expect(await f.planOf(issue)).toMatchObject({ phase: "approve-wait" });
  };

  it("Ready の後に落ちたら、直しの回を起動する。上限を超えたら人の番", async () => {
    const f = await readied(8404);
    const pull = pullOf(f, 8404)!;
    for (let n = 1; n <= MAX_FIXES + 1; n++) {
      await see(f, 8404, [extra("scan", "failure")], pull.sha);
      const claim = await f.claim(8404, n + 1, `session-fix-${n}`);
      expect(claim).toMatchObject({ job: n > MAX_FIXES ? "reassess" : "fix" });
      pull.sha = SHA(84_040 + n);
      expect(await f.done(8404, n + 1, "fixed", claim.token as string)).toBe(200);
      await f.settle();
    }
    await see(f, 8404, [extra("scan", "failure")], pull.sha);
    expect(await f.planOf(8404)).toMatchObject({ phase: "human-wait", wait: "fix-limit" });
    expect(pull.draft).toBe(false);
    await heldInQueue(f, 8404, extra("scan", "failure"), "fix-limit");
  });

  it("列に入って読まなくなっただけでは、止まったチェックの人待ちを解かない", async () => {
    const f = await readied(8416);
    await see(f, 8416, [extra("scan", "cancelled")]);
    await heldInQueue(f, 8416, extra("scan", "cancelled"), "check-halted");
  });

  it("Ready の後に commit status が落ちても、直しの回を起動する", async () => {
    const f = await readied(8412);
    f.github.statuses.set(SHA(8412), [
      { context: "ci/x", state: "failure", creator: { login: "some-ci[bot]" } },
    ]);
    await see(f, 8412, []);
    expect(fires(f, 8412)).toHaveLength(2);
  });

  it("列に入っている間に落ちても何もせず、外れたら直しに回す", async () => {
    const f = await readied(8413);
    const failed = extra("scan", "failure");
    await see(f, 8413, [extra("Mergify Merge Queue", null, "mergify"), failed]);
    expect(await f.planOf(8413)).toMatchObject({ phase: "approve-wait" });
    expect(fires(f, 8413)).toHaveLength(1);
    await see(f, 8413, [extra("Mergify Merge Queue", "neutral", "mergify"), failed]);
    expect(fires(f, 8413)).toHaveLength(2);
  });

  it("Ready の後に、merge-approval・Mergify・checks-passed が落ちていても待っていても、起動しない", async () => {
    const f = await readied(8414);
    for (const conclusion of ["failure", "action_required", null]) {
      await see(f, 8414, [
        extra("merge-approval", conclusion, OWN_APP),
        extra("checks-passed", conclusion, OWN_APP),
        extra("Mergify Merge Protections", conclusion, "mergify"),
      ]);
      expect(await f.planOf(8414)).toMatchObject({ phase: "approve-wait" });
    }
    expect(fires(f, 8414)).toHaveLength(1);
  });

  it("Ready の後に流れ始めて終わらないチェックは、動いてから 4 時間で 1 回だけ人に知らせる", async () => {
    const f = await readied(8415);
    await f.advance(20 * HOUR);
    const scan = { ...extra("scan", null), started_at: new Date(f.now).toISOString() };
    await see(f, 8415, [scan]);
    expect(await f.planOf(8415)).toMatchObject({ phase: "review-wait", wait: null });
    await f.advance(OUTSIDE_DEADLINE_MS + 60_000);
    await f.settle();
    expect(await f.planOf(8415)).toMatchObject({ phase: "human-wait", wait: "expired" });
    await f.advance(OUTSIDE_DEADLINE_MS);
    await f.cron();
    await f.settle();
    expect(await told(8415)).toBe(1);
    expect(fires(f, 8415), "レビューは通っているので起こし直さない").toHaveLength(1);
  });
});

describe("Issue のブランチの draft の PR", () => {
  it("設定に無いチェックが流れている間は draft のまま、飛ばされるか通れば Ready にする", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8401);
    await see(f, 8401, [extra("scan", null), extra("lint", "neutral")]);
    expect(await f.planOf(8401)).toMatchObject({ phase: "review-wait" });
    expect(pullOf(f, 8401)?.draft).toBe(true);
    await see(f, 8401, [extra("scan", "skipped"), extra("lint", "neutral")]);
    expect(pullOf(f, 8401)?.draft).toBe(false);
  });

  it("待っている承認のチェック・マージの列のチェック・流し直す前の cancelled は、Ready を止めない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8402);
    await see(f, 8402, [
      extra("merge-approval", "action_required", OWN_APP),
      extra("Mergify Merge Protections", "failure", "mergify"),
      extra("Mergify Merge Queue", null, "mergify"),
      extra("scan", "success", "extra-app", 9),
      extra("scan", "cancelled", "extra-app", 1),
    ]);
    expect(pullOf(f, 8402)?.draft).toBe(false);
  });

  it("PR の作者が bot でない設定でも、この App のチェックは待たず、ほかの App の同じ名前のチェックは待つ", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_PR_AUTHOR: "someone",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    };
    await implemented(f, 8410);
    const waiting = (id: number) => {
      const check = extra("Trunk Merge Protection", null, "own-app");
      return { ...check, app: { ...check.app, id } };
    };
    await see(f, 8410, [waiting(999)]);
    expect(pullOf(f, 8410)?.draft).toBe(true);
    await see(f, 8410, [waiting(12345)]);
    expect(pullOf(f, 8410)?.draft).toBe(false);
  });

  it("落ちたら直しの回を起動し、上限を超えたら人の番にする", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8403);
    const pull = pullOf(f, 8403);
    for (let n = 1; n <= MAX_FIXES + 1; n++) {
      await see(f, 8403, [extra("scan", "failure")], pull!.sha);
      expect(fires(f, 8403), `${n} 回め`).toHaveLength(n + 1);
      const claim = await f.claim(8403, n + 1, `session-fix-${n}`);
      expect(claim).toMatchObject({ job: n > MAX_FIXES ? "reassess" : "fix" });
      pull!.sha = SHA(84_030 + n);
      expect(await f.done(8403, n + 1, "fixed", claim.token as string)).toBe(200);
      await f.settle();
    }
    await see(f, 8403, [extra("scan", "failure")], pull!.sha);
    expect(await f.planOf(8403)).toMatchObject({ phase: "human-wait", wait: "fix-limit" });
    expect(pull!.draft).toBe(true);
  });

  it("101 件目より後のチェックが落ちていれば、Ready にしない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8405);
    const many = Array.from({ length: 120 }, (_, i) => extra(`scan-${i}`, "success"));
    await see(f, 8405, [...many, extra("last", "failure")]);
    expect(pullOf(f, 8405)?.draft).toBe(true);
    expect(fires(f, 8405)).toHaveLength(2);
  });

  it("CI が始まらない衝突した PR で、設定に無いチェックが流れていても、直しに回す", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8406);
    const pull = pullOf(f, 8406)!;
    pull.mergeable = false;
    pull.mergeableState = "dirty";
    f.github.checks.set(pull.sha, [extra("scan", null)]);
    await poke(f, 8406);
    await f.settle();
    expect(fires(f, 8406)).toHaveLength(2);
  });

  it("CI が始まらない衝突した PR で、Socket の門が neutral で終わっていても、直しに回す", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8408);
    const pull = pullOf(f, 8408)!;
    pull.mergeable = false;
    pull.mergeableState = "dirty";
    f.github.checks.set(pull.sha, [
      SOCKET_SKIPPED,
      extra("pullfrog-approval", "success", "pullfrog"),
    ]);
    await poke(f, 8408);
    await f.settle();
    expect(fires(f, 8408)).toHaveLength(2);
    expect(await f.claim(8408, 2, "session-fix")).toMatchObject({ job: "fix" });
  });

  it("Socket の門が neutral なら、衝突していなくても Ready にせず、直しも頼まない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8409);
    await see(f, 8409, [SOCKET_SKIPPED]);
    expect(await f.planOf(8409)).toMatchObject({ phase: "review-wait" });
    expect(pullOf(f, 8409)?.draft).toBe(true);
    expect(fires(f, 8409)).toHaveLength(1);
  });

  it("直しの回に、直さないチェックの一覧を渡す", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8407);
    await see(f, 8407, [extra("scan", "failure")]);
    expect(await f.claim(8407, 2, "session-fix")).toMatchObject({
      job: "fix",
      tools: {
        uncounted: [
          { app: "mergify", checks: null },
          { app: OWN_APP, checks: expect.arrayContaining(["merge-approval"]) as string[] },
        ],
      },
    });
  });

  it("PR の作者が bot でない設定では、この App のチェックを ID で、直さない一覧に入れて渡す", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_PR_AUTHOR: "someone",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    };
    await implemented(f, 8411);
    await see(f, 8411, [extra("scan", "failure")]);
    expect(await f.claim(8411, 2, "session-fix")).toMatchObject({
      job: "fix",
      tools: {
        uncounted: [
          { app: "mergify", checks: null },
          {
            app_id: "12345",
            checks: ["merge-approval", "Trunk Merge Protection", "checks-passed"],
          },
        ],
      },
    });
  });
});

describe("会話で進めた draft の PR", () => {
  async function deliver(f: Factory, pull: FakePull): Promise<void> {
    const w = pullRequest(1, pull.number, f.now, "opened");
    const was = w.payload.pull_request;
    const pull_request = {
      ...was,
      state: pull.state,
      draft: pull.draft,
      user: { login: ROUTINE_PR_AUTHOR },
      head: { ...was.head, ref: pull.ref, sha: pull.sha },
    };
    await f.webhook({ event: w.event, payload: { ...w.payload, pull_request } });
    await f.settle();
  }
  function opened(f: Factory, number: number): FakePull {
    const pull: FakePull = {
      number,
      ref: "someone/thread-x",
      sha: SHA(number),
      state: "open",
      draft: true,
      mergedAt: null,
      assignees: ["someone"],
    };
    f.github.pulls.push(pull);
    f.github.labels.set(number, new Set());
    return pull;
  }
  it("設定に無いチェックが落ちても直しは頼まず、通れば Ready にする", async () => {
    const f = await Factory.create("live");
    const pull = opened(f, 7501);
    green(f, pull.sha, [extra("scan", "failure")]);
    await deliver(f, pull);
    await f.advance(OUTSIDE_DEADLINE_MS + HOUR);
    await f.cron();
    await f.settle();
    expect([pull.draft, fires(f, 7501).length, await told(7501)]).toEqual([true, 0, 0]);
    green(f, pull.sha, [extra("scan", "success")]);
    await deliver(f, pull);
    expect(pull.draft).toBe(false);
  });

  it("設定に無いチェックが終わらないまま 4 時間で 1 回だけ人待ち。通れば解けて Ready", async () => {
    const f = await Factory.create("live");
    const pull = opened(f, 7503);
    green(f, pull.sha, [extra("scan", null)]);
    await deliver(f, pull);
    expect(await f.planOf(7503)).toMatchObject({ phase: "human-driven", wait: null });
    await f.advance(OUTSIDE_DEADLINE_MS + 60_000);
    await f.settle();
    expect(await f.planOf(7503)).toMatchObject({ phase: "human-wait", wait: "expired" });
    expect(await told(7503)).toBe(1);
    green(f, pull.sha, [extra("scan", "success")]);
    await deliver(f, pull);
    expect([pull.draft, f.github.labelsOf(7503)]).toEqual([false, []]);
  });
});
