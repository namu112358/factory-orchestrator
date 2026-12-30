/**
 * オーケストレーターの決め方の流れ（AI が作った PR の状態と、本物で見つかった残り）。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { initPlanTables, loadLedger, saveLedger } from "../../src/director/plan-store.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import { CONFLICT_FIX_GAP_MS, MAX_FIXES } from "../../src/flow/core/rules.ts";
import type { DmNotice } from "../../src/slack/core/slack.ts";
import { clearRecords, count, Factory, HOUR, MIN, T0 } from "./support/factory.ts";
import {
  approvable,
  checks,
  fires,
  GO,
  implemented,
  label,
  labelWrites,
  openPull,
  poke,
  PR,
  pullOf,
  SHA,
} from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AI の回の後の state:working（Issue #147）を plan で流す", () => {
  it("AI が作った PR がマージされ、Issue が開いたまま → 人待ち pr-merged で next:implement と state:working を 1 度だけ外し、起動しない。人が解いて合図を付け直したら新しいまとまり", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9501);
    expect(f.github.labelsOf(9501)).toContain("state:working");
    const labelActions = () =>
      count("SELECT COUNT(*) AS n FROM director_actions WHERE issue = 9501 AND type = 'label'");
    const before = await labelActions();
    const pull = pullOf(f, 9501);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    await poke(f, 9501);
    await f.settle();
    // まず人待ち pr-merged で知らせる
    expect(await f.planOf(9501)).toMatchObject({ phase: "human-wait", wait: "pr-merged" });
    expect(f.github.labelsOf(9501)).toEqual(["state:needs-help"]);
    // ラベルの書き込みは 1 度（state:needs-help を付け、next:implement と state:working を外す）
    expect(await labelActions()).toBe(before + 1);
    const written = labelWrites(f, 9501).length;
    // その後の見直しでも、書かない・起動しない
    await poke(f, 9501);
    await f.cron();
    await f.settle();
    expect(await labelActions()).toBe(before + 1);
    expect(labelWrites(f, 9501)).toHaveLength(written);
    expect(f.fire.fired, "起動は最初の実装の 1 回だけ").toBe(1);
    // 人が state:needs-help を外した → 解いて、仕事のまとまりを終える（出し直さない・起動しない）
    await label(f, 9501, []);
    await f.settle();
    expect(await f.planOf(9501)).toMatchObject({ phase: "human-driven" });
    expect(f.fire.fired).toBe(1);
    // 人が着手の合図を付け直した → 新しいまとまりとして実装を起動する
    await label(f, 9501, GO);
    await f.settle();
    expect(await f.planOf(9501)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
    expect(f.fire.fired).toBe(2);
  });

  it("台帳に回の無い Issue に、人が state:working を付けた → 人が進めている。ラベルを書かない", async () => {
    const f = await Factory.create("live");
    await label(f, 9502, ["state:working"]);
    await f.settle();
    expect(await f.planOf(9502)).toMatchObject({ phase: "human-driven" });
    expect(labelWrites(f, 9502)).toHaveLength(0);
    expect(f.github.labelsOf(9502)).toEqual(["state:working"]);
  });
});

describe("土台と衝突した AI が作った PR（Issue #237）を plan で流す", () => {
  /** 見直しで GitHub を読んだ回数（見直しの記録 plan_shadow の api_calls の和） */
  const reads = (issue: number) =>
    count(
      "SELECT COALESCE(SUM(api_calls), 0) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'",
      issue,
    );

  it("Approve 待ちの PR が土台と衝突した → 直しの回を起動する。直しが土台を取り込んで送り、通ると Approve 待ちに戻る", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9701);
    // 土台が進んで衝突した（頭の commit も、チェックの合否も前のまま）
    const pull = pullOf(f, 9701);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    await poke(f, 9701);
    await f.settle();
    expect(await f.planOf(9701)).toMatchObject({ turn: "ai", run: 2, job: "fix" });
    expect(fires(f, 9701)).toHaveLength(2);
    const fix = await f.claim(9701, 2, "session-9701-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    await f.settle();
    // 直しが土台を取り込んで送った（新しい頭。衝突は解けた）→ チェックがまだ → レビュー待ち
    const merged = SHA(97012);
    if (pull) {
      pull.sha = merged;
      pull.mergeable = true;
      pull.mergeableState = "clean";
    }
    checks(f, merged, "pending");
    expect(await f.done(9701, 2, "fixed", fix.token as string)).toBe(200);
    await f.settle();
    expect(await f.planOf(9701)).toMatchObject({ phase: "review-wait" });
    // 通った → Approve 待ちに戻る。起動は 2 回のまま
    checks(f, merged, "success");
    await poke(f, 9701);
    await f.settle();
    expect(await f.planOf(9701)).toMatchObject({ phase: "approve-wait" });
    expect(fires(f, 9701)).toHaveLength(2);
  });

  it("衝突した PR で CI が起動されず check が無い（Pullfrog だけ通った）→ レビュー待ちで止めず、直しの回を起動する", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9705);
    // 本物の形: 頭の commit に pullfrog-approval だけが success で付き、check の check run が 1 つも無い
    f.github.checks.set(SHA(9705), [
      {
        name: "pullfrog-approval",
        status: "completed",
        conclusion: "success",
        app: { slug: "pullfrog" },
      },
    ]);
    const pull = pullOf(f, 9705);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    const before = await reads(9705);
    await poke(f, 9705);
    await f.settle();
    expect(await f.planOf(9705)).toMatchObject({ turn: "ai", run: 2, job: "fix" });
    expect(fires(f, 9705)).toHaveLength(2);
    expect((await reads(9705)) - before, "CI のチェックが無いので、衝突を 1 回足して読む").toBe(5);
    const fix = await f.claim(9705, 2, "session-9705-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
  });

  it("GitHub が計算中（mergeable が null・unknown）の間は起動しない。次の見直しで衝突と読めたら起動する", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9702);
    const pull = pullOf(f, 9702);
    if (pull) {
      pull.mergeable = null;
      pull.mergeableState = "unknown";
    }
    await poke(f, 9702);
    await f.settle();
    expect(await f.planOf(9702)).toMatchObject({ phase: "approve-wait" });
    expect(fires(f, 9702)).toHaveLength(1);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    await poke(f, 9702);
    await f.settle();
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", job: "fix" });
    expect(fires(f, 9702)).toHaveLength(2);
  });

  it("人が進めている PR（AI の回が無い）が衝突しても、起動しない・人待ちにしない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9703, new Set(["next:human"]));
    openPull(f, 9703, SHA(9703), false);
    checks(f, SHA(9703), "success");
    const pull = pullOf(f, 9703);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    await poke(f, 9703);
    await f.settle();
    expect(await f.planOf(9703)).toMatchObject({ phase: "human-driven", wait: null });
    expect(fires(f, 9703)).toHaveLength(0);
    expect(labelWrites(f, 9703)).toHaveLength(0);
  });

  it("読む回数: CI が流れている途中・落ちた PR では衝突を読まない（今までどおり 4 回）。通った PR と CI のチェックが無い PR でだけ、PR 1 つの答えを 1 回足して読む", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9704);
    const step = async (ci: "pending" | "failure" | "success", review = ci) => {
      checks(f, SHA(9704), ci, review);
      const before = await reads(9704);
      await poke(f, 9704);
      await f.settle();
      return (await reads(9704)) - before;
    };
    f.github.checks.set(SHA(9704), []);
    {
      const before = await reads(9704);
      await poke(f, 9704);
      await f.settle();
      expect((await reads(9704)) - before, "CI のチェックが無い（衝突なら CI は動かない）").toBe(5);
      expect(await f.planOf(9704)).toMatchObject({ phase: "review-wait" });
    }
    expect(await step("pending"), "まだ").toBe(4);
    expect(await step("success", "pending"), "片方だけ通った").toBe(4);
    expect(
      await step("success"),
      "両方が通った（衝突と、開き直した時刻の出来事。Issue #225）",
    ).toBe(6);
    expect(await f.planOf(9704)).toMatchObject({ phase: "approve-wait" });
    expect(await step("failure", "success"), "落ちた").toBe(4);
    expect(await f.planOf(9704)).toMatchObject({ job: "fix" });
  });
});

describe("土台との衝突だけの直しの間を空ける（Issue #1835）を plan で流す", () => {
  const conflicts = (f: Factory, issue: number, yes: boolean) => {
    const pull = pullOf(f, issue);
    if (!pull) throw new Error("PR が無い");
    pull.mergeable = !yes;
    pull.mergeableState = yes ? "dirty" : "clean";
    return pull;
  };
  const see = async (f: Factory, issue: number) => {
    await poke(f, issue);
    await f.settle();
    return await f.planOf(issue);
  };
  /** 衝突の直しの回が、土台を取り込んで送り、検査が通ったところ */
  const solve = async (f: Factory, issue: number, run: number) => {
    const fix = await f.claim(issue, run, `session-${issue}-${run}`);
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    const pull = conflicts(f, issue, false);
    pull.sha = SHA(issue * 10 + run);
    checks(f, pull.sha, "success");
    expect(await f.done(issue, run, "fixed", fix.token as string)).toBe(200);
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "approve-wait" });
  };

  it("上限の回数を超えて衝突しても、1 時間に 1 回ずつ起動し続ける。待つ間は枠を空け、人に知らせない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9721);
    conflicts(f, 9721, true);
    await see(f, 9721);
    const rounds = MAX_FIXES + 1;
    for (let n = 1; n <= rounds; n++) {
      const run = n + 1;
      expect(await f.planOf(9721), `${n} 回め`).toMatchObject({ turn: "ai", run });
      const askedAt = await runInDurableObject(
        f.stub,
        (_instance: Director, state) =>
          loadLedger(state.storage.sql, 9721).runs.at(-1)?.requestedAt ?? 0,
      );
      await solve(f, 9721, run);
      if (n === rounds) break;
      // 1 時間たたずに、何度も衝突した
      conflicts(f, 9721, true);
      for (let again = 0; again < 2; again++) {
        await f.advance(10 * MIN);
        expect(await see(f, 9721)).toMatchObject({
          phase: "fix-wait",
          wait: null,
          job: null,
          turn: "outside",
          nextAt: askedAt + CONFLICT_FIX_GAP_MS,
          slot: null,
        });
      }
      expect(fires(f, 9721)).toHaveLength(run);
      expect(f.github.labelsOf(9721)).toEqual(["next:implement", "state:working"]);
      // 合図が無くても、その時刻に起きて 1 回だけ起動する
      await f.advance(askedAt + CONFLICT_FIX_GAP_MS - Date.now() - MIN);
      await f.settle();
      expect(fires(f, 9721)).toHaveLength(run);
      await f.advance(2 * MIN);
      await f.settle();
      expect(fires(f, 9721)).toHaveLength(run + 1);
    }
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = 9721 AND (phase = 'human-wait' OR job = 'reassess')",
      ),
    ).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM turn_transitions WHERE issue = 9721 AND to_turn = 'human'",
      ),
    ).toBe(0);
  });

  it("待つ間は Approve 待ちに数えず、検査が落ちたら 1 時間を待たずに直しを起動する", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9722);
    conflicts(f, 9722, true);
    await see(f, 9722);
    await solve(f, 9722, 2);
    const approving = () =>
      count("SELECT COUNT(*) AS n FROM approval_waits WHERE issue = 9722 AND left_at IS NULL");
    expect(await approving()).toBe(1);
    const pull = conflicts(f, 9722, true);
    expect(await see(f, 9722)).toMatchObject({ phase: "fix-wait", job: null });
    expect(await approving()).toBe(0);
    checks(f, pull.sha, "failure", "success");
    expect(await see(f, 9722)).toMatchObject({ turn: "ai", run: 3, job: "fix" });
  });

  it("前の版の plan_runs に列を足し、前の行は印なし（理由が分からない）で読む", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9723);
    await runInDurableObject(f.stub, (_instance: Director, state) => {
      const { sql } = state.storage;
      expect(loadLedger(sql, 9723).runs.map((r) => r.conflictOnly)).toEqual([false]);
      sql.exec("ALTER TABLE plan_runs DROP COLUMN conflict_only");
      initPlanTables(sql);
      initPlanTables(sql);
      const before = loadLedger(sql, 9723);
      expect(before.runs.map((r) => r.conflictOnly)).toEqual([undefined]);
      saveLedger(sql, before);
      expect(loadLedger(sql, 9723)).toStrictEqual(before);
      const marked = { ...before, runs: before.runs.map((r) => ({ ...r, conflictOnly: true })) };
      saveLedger(sql, marked);
      expect(loadLedger(sql, 9723)).toEqual(marked);
    });
  });
});

describe("題と本文のチェックだけを直した後（Issue #1112）を plan で流す", () => {
  /** check とレビューの合否に、題か本文のチェックを足す */
  const withBody = (
    f: Factory,
    issue: number,
    name: string,
    states: { body: "success" | "failure"; check: "success" | "failure" },
  ) => {
    checks(f, SHA(issue), states.check, "success");
    const app = { slug: "github-actions" };
    const body = { name, status: "completed", conclusion: states.body, app };
    f.github.checks.set(SHA(issue), [...(f.github.checks.get(SHA(issue)) ?? []), body]);
  };

  it.each([
    ["issue-link", 9711],
    ["pr-title", 9712],
  ])(
    "%s を直した後に同じ頭で check が落ちたら、すぐ直しの回を起動する。くり返さない",
    async (name, issue) => {
      const f = await Factory.create("live");
      await implemented(f, issue);
      withBody(f, issue, name, { body: "failure", check: "success" });
      await poke(f, issue);
      await f.settle();
      expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 2, job: "fix" });
      const first = await f.claim(issue, 2, `session-${issue}-2`);
      withBody(f, issue, name, { body: "success", check: "failure" });
      expect(await f.done(issue, 2, "fixed", first.token as string)).toBe(200);
      await f.settle();
      expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 3, job: "fix" });
      const second = await f.claim(issue, 3, `session-${issue}-3`);
      expect(await f.done(issue, 3, "fixed", second.token as string)).toBe(200);
      await f.settle();
      expect(await f.planOf(issue)).toMatchObject({ phase: "review-wait" });
      expect(fires(f, issue)).toHaveLength(3);
    },
  );

  it("本文のチェックが落ちたまま土台と衝突した → 衝突を読み、直しの回を起動する", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9713);
    withBody(f, 9713, "issue-link", { body: "failure", check: "success" });
    await poke(f, 9713);
    await f.settle();
    const first = await f.claim(9713, 2, "session-9713-2");
    const pull = pullOf(f, 9713);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    expect(await f.done(9713, 2, "fixed", first.token as string)).toBe(200);
    await f.settle();
    expect(await f.planOf(9713)).toMatchObject({ turn: "ai", run: 3, job: "fix" });
  });

  it("前の版の plan_runs に列を足し、前の行は印なしで読む。印は書いて読み戻せる", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9714);
    await runInDurableObject(f.stub, (_instance: Director, state) => {
      const { sql } = state.storage;
      sql.exec("ALTER TABLE plan_runs DROP COLUMN body_only");
      initPlanTables(sql);
      initPlanTables(sql);
      const before = loadLedger(sql, 9714);
      expect(before.runs.map((r) => r.bodyOnly)).toEqual([false]);
      const marked = { ...before, runs: before.runs.map((r) => ({ ...r, bodyOnly: true })) };
      saveLedger(sql, marked);
      expect(loadLedger(sql, 9714)).toEqual(marked);
    });
  });
});

describe("閉じて開き直した AI が作った PR（Issue #225）を plan で流す", () => {
  /** 見直しで GitHub を読んだ回数（見直しの記録 plan_shadow の api_calls の和） */
  const reads = (issue: number) =>
    count(
      "SELECT COALESCE(SUM(api_calls), 0) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'",
      issue,
    );
  const eventReads = (f: Factory, pr: number) =>
    f.github.calls.filter((c) => c.method === "GET" && c.path.endsWith(`/issues/${pr}/events`));

  /** 試験のオーケストレーターを作り、DM の知らせを箱に入れる */
  async function director() {
    const f = await Factory.create("live");
    const box = { notices: [] as DmNotice[] };
    await runInDurableObject(f.stub, (instance: Director) => {
      (instance as unknown as { notify: (n: DmNotice[]) => Promise<void> }).notify = (n) =>
        promiseOf(() => {
          box.notices.push(...n);
        });
    });
    return { f, box };
  }

  /** PR を閉じて（オーケストレーターは人待ち pr-closed）、開き直す（出来事に reopened を積む） */
  async function closeAndReopen(f: Factory, issue: number): Promise<void> {
    const pull = pullOf(f, issue);
    if (pull) pull.state = "closed";
    await poke(f, issue);
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "human-wait", wait: "pr-closed" });
    vi.setSystemTime(Date.now() + 10 * MIN);
    if (pull) pull.state = "open";
    const at = (ms: number) => new Date(ms).toISOString();
    f.github.events.set(PR(issue), [
      { event: "ready_for_review", created_at: at(Date.now() - 2 * HOUR) },
      { event: "closed", created_at: at(Date.now() - 10 * MIN) },
      { event: "reopened", created_at: at(Date.now()) },
    ]);
    vi.setSystemTime(Date.now() + MIN);
  }

  it("レビュー役もマージの列も使わないリポジトリでは、CI だけで Ready になり、開き直しても人待ちにしない", async () => {
    const { f, box } = await director();
    f.extraVars = { REVIEW_CHECK: "none", MERGE_QUEUE_CHECK: "none" };
    await implemented(f, 9804);
    f.github.checks.set(
      SHA(9804),
      ["check", "pr-title"].map((name) => ({ name, status: "completed", conclusion: "success" })),
    );
    await poke(f, 9804);
    await f.settle();
    expect(pullOf(f, 9804)?.draft).toBe(false);
    await closeAndReopen(f, 9804);
    await poke(f, 9804);
    await f.settle();
    expect(await f.planOf(9804)).toMatchObject({ phase: "approve-wait", wait: null });
    expect(box.notices.filter((n) => n.reason === "reopened")).toEqual([]);
    expect(eventReads(f, PR(9804))).toEqual([]);
  });

  it("チェックが通った PR を開き直した → 人待ち reopened（state:needs-help）。Slack の DM は reason: reopened。頭が替わると Approve 待ちに戻る", async () => {
    const { f, box } = await director();
    await approvable(f, 9801);
    await closeAndReopen(f, 9801);
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(f.github.labelsOf(9801)).toContain("state:needs-help");
    expect(box.notices.map((n) => n.reason)).toEqual(["pr-closed", "reopened"]);
    expect(box.notices[1]).toMatchObject({ kind: "dm", issue: 9801, reason: "reopened" });
    expect(eventReads(f, PR(9801)).length).toBeGreaterThan(0);
    // 同じ頭のまま見直しても、知らせは出し直さない
    await poke(f, 9801);
    await f.settle();
    expect(box.notices).toHaveLength(2);
    // 開き直しで同じ頭の CI が走り直しても（pending）解かず、通った後も人待ちのまま（知らせも出し直さない）
    checks(f, SHA(9801), "pending");
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(f.github.labelsOf(9801)).toContain("state:needs-help");
    checks(f, SHA(9801), "success");
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(f.github.labelsOf(9801)).toContain("state:needs-help");
    expect(box.notices).toHaveLength(2);

    // 人が土台を取り込んだ（新しい頭の commit）→ 自動で解く。新しい頭で通れば Approve 待ち
    const pull = pullOf(f, 9801);
    if (pull) pull.sha = SHA(98012);
    checks(f, SHA(98012), "success");
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9801)).not.toContain("state:needs-help");
    expect(fires(f, 9801)).toHaveLength(1);
  });

  it("人が state:needs-help を外しても解け、同じ頭では出し直さない（Approve 待ち）", async () => {
    const { f, box } = await director();
    await approvable(f, 9802);
    await closeAndReopen(f, 9802);
    await poke(f, 9802);
    await f.settle();
    expect(await f.planOf(9802)).toMatchObject({ wait: "reopened" });
    f.github.labels.get(9802)?.delete("state:needs-help");
    await poke(f, 9802);
    await f.settle();
    expect(await f.planOf(9802)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9802)).not.toContain("state:needs-help");
    expect(box.notices.map((n) => n.reason)).toEqual(["pr-closed", "reopened"]);
  });

  it("チェックが通っていない PR では、出来事の API を読まない（開き直してもレビュー待ち）", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9803);
    checks(f, SHA(9803), "pending");
    await closeAndReopen(f, 9803);
    await poke(f, 9803);
    await f.settle();
    expect(await f.planOf(9803)).toMatchObject({ phase: "review-wait" });
    expect(eventReads(f, PR(9803))).toHaveLength(0);
    const before = await reads(9803);
    await poke(f, 9803);
    await f.settle();
    expect((await reads(9803)) - before, "Issue・PR・チェック・レビューの 4 回").toBe(4);
    // 落ちた PR でも読まない
    checks(f, SHA(9803), "failure", "success");
    await poke(f, 9803);
    await f.settle();
    expect(eventReads(f, PR(9803))).toHaveLength(0);
  });

  it("出来事が 100 件を超えたら、いちばん後ろのページも読み、新しいほうの reopened を使う", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9804);
    await closeAndReopen(f, 9804);
    const recent = f.github.events.get(PR(9804)) ?? [];
    const old = Array.from({ length: 120 }, () => ({
      event: "labeled",
      created_at: new Date(T0).toISOString(),
    }));
    f.github.events.set(PR(9804), [...old, ...recent]);
    await poke(f, 9804);
    await f.settle();
    expect(await f.planOf(9804)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    const seen = eventReads(f, PR(9804)).length;
    const before = await reads(9804);
    await poke(f, 9804);
    await f.settle();
    expect(eventReads(f, PR(9804)).length - seen, "1 ページめと、いちばん後ろのページ").toBe(2);
    expect((await reads(9804)) - before, "衝突の 1 回と出来事の 2 ページを足して 7 回").toBe(7);
  });
});
