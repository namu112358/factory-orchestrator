/**
 * 指揮の決め方を、今の姿を読んで決める形（DIRECTOR_ENGINE=plan）にしたときの流れ（Issue #136）。受け口から指揮・キュー・
 * /claim・/done・偽の GitHub まで通す。確かめるのは、起動の回数・GitHub への書き込み・台帳（plan の答え）。
 * 場面の記号は Issue #133 の表（R1〜R8・S1・S2・S5・P1〜P3・B3・E1・E2・T1・T2）と、PR #134 のレビューで足した場面。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AI_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  START_DEADLINE_MS,
} from "../../src/core/rules.ts";
import { READ_RETRY_MS } from "../../src/director-plan.ts";
import {
  clearRecords,
  count,
  Factory,
  HOUR,
  issueLabel,
  MIN,
  PLAN_COALESCE_MS,
  pullRepos,
  rows,
} from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA = (n: number) => n.toString(16).padStart(40, "0");
const PR = (issue: number) => 100 + (issue % 100);
const GO = ["status:ready", "implement:auto"];

type Check = "success" | "failure" | "cancelled" | "pending";

/** 頭の commit のチェック（CI の check と Pullfrog の合否） */
function checks(f: Factory, sha: string, ci: Check, review: Check = ci): void {
  const run = (name: string, state: Check, slug?: string) => ({
    name,
    status: state === "pending" ? "in_progress" : "completed",
    conclusion: state === "pending" ? null : state,
    ...(slug ? { app: { slug } } : {}),
  });
  f.github.checks.set(sha, [run("check", ci), run("pullfrog-approval", review, "pullfrog")]);
}

/** Issue に合図を付けた（人が画面で付けた）。偽の GitHub のラベルを変え、Webhook を 1 つ届ける */
async function label(f: Factory, issue: number, names: string[]): Promise<void> {
  f.github.labels.set(issue, new Set(names));
  await poke(f, issue);
}

/** この Issue を見直せ（ラベルの Webhook を 1 つ。中身は使わない） */
async function poke(f: Factory, issue: number): Promise<void> {
  await f.webhook(issueLabel(issue, "status:ready", f.now, "labeled", f.github.labelsOf(issue)));
}

/** 合図から実装の回を起動し、取る。合言葉を返す */
async function start(f: Factory, issue: number, run = 1): Promise<string> {
  await label(f, issue, GO);
  await f.settle();
  const claim = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(claim, "回を取れた").toMatchObject({ claimed: true });
  await f.settle();
  return claim.token as string;
}

/** 係の PR を開く（draft）。sha は頭の commit */
function openPull(f: Factory, issue: number, sha: string, draft = true): void {
  f.github.pulls.push({
    number: PR(issue),
    ref: `claude/issue-${issue}`,
    sha,
    state: "open",
    draft,
    mergedAt: null,
  });
}

const pullOf = (f: Factory, issue: number) => f.github.pulls.find((p) => p.number === PR(issue));

/** 実装の回で PR を作って終える（レビュー待ちまで） */
async function implemented(f: Factory, issue: number, sha = SHA(issue)): Promise<string> {
  const token = await start(f, issue);
  openPull(f, issue, sha);
  expect(await f.done(issue, 1, "pr-created", token)).toBe(200);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "review-wait" });
  return token;
}

/** Approve 待ちまで（頭の commit で両方が通り、Ready にした） */
async function approvable(f: Factory, issue: number, sha = SHA(issue)): Promise<void> {
  await implemented(f, issue, sha);
  checks(f, sha, "success");
  await poke(f, issue);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "approve-wait" });
  expect(pullOf(f, issue)?.draft, "Ready にした").toBe(false);
}

const fires = (f: Factory, issue: number) =>
  f.fire.calls.filter(
    (c) => (JSON.parse((c.body as { text: string }).text) as { issue: number }).issue === issue,
  );
const labelWrites = (f: Factory, issue: number) =>
  f.github.writes.filter((w) => w.path.includes(`/issues/${issue}/labels`));
const owner = (f: Factory, sessionId: string) => f.stub.owner([sessionId]);

describe("plan の流れ（端から端まで）", () => {
  it("合図 → 起動 → 取る → PR → 通った → Ready → マージして閉じる。起動は 1 回、記録が D1 に残る", async () => {
    const f = await Factory.create("live", "plan");
    await label(f, 9001, GO);
    expect(f.fireQueue, "見直しの前（合図をまとめる間）は起動しない").toHaveLength(0);
    await f.settle();
    expect(f.fire.fired).toBe(1);
    expect(await f.planOf(9001)).toMatchObject({ phase: "implement-wait", run: 1, turn: "ai" });

    const claim = await f.claim(9001, 1, "session-9001");
    expect(claim).toMatchObject({ claimed: true, job: "implement" });
    expect(await f.claim(9001, 1, "session-other"), "2 つめのセッションは取れない").toMatchObject({
      claimed: false,
    });
    await f.settle();
    expect(f.github.labelsOf(9001)).toContain("status:in-progress");
    expect(await f.planOf(9001)).toMatchObject({ phase: "implementing", run: 1 });
    expect(await owner(f, "session-9001")).toBe("current");

    openPull(f, 9001, SHA(1));
    expect(await f.done(9001, 1, "pr-created", claim.token as string)).toBe(200);
    expect(await owner(f, "session-9001"), "終えた回は古い").toBe("stale");
    await f.settle();
    expect(await f.planOf(9001)).toMatchObject({ phase: "review-wait", run: null });

    checks(f, SHA(1), "success");
    await poke(f, 9001);
    await f.settle();
    expect(await f.planOf(9001)).toMatchObject({ phase: "approve-wait" });
    expect(pullOf(f, 9001)?.draft, "Ready にした").toBe(false);

    const pull = pullOf(f, 9001);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    f.github.close(9001);
    await poke(f, 9001);
    await f.settle();
    expect(await f.planOf(9001)).toMatchObject({ phase: "done" });
    expect(
      f.github.labelsOf(9001),
      "係のラベルと人の入力（status:ready・implement:auto）を外した（Issue #155）",
    ).toEqual([]);
    expect(f.fire.fired, "起動は 1 回だけ").toBe(1);

    // 記録: 起動の依頼・回の行・番の移り・見直し（engine = plan）
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM director_actions WHERE issue = 9001 AND type = 'fire'",
      ),
    ).toBe(1);
    expect(
      await rows("SELECT run, job, end_kind, outcome FROM runs WHERE issue = 9001 ORDER BY run"),
    ).toEqual([{ run: 1, job: "implement", end_kind: "done", outcome: "pr-created" }]);
    expect(
      (
        await rows<{ to_turn: string }>(
          "SELECT to_turn FROM turn_transitions WHERE issue = 9001 ORDER BY rowid",
        )
      ).map((r) => r.to_turn),
    ).toEqual(["ai", "outside", "done"]);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = 9001 AND engine = 'plan' AND outcome = 'ok'",
      ),
    ).toBeGreaterThan(3);
    expect(
      await rows("SELECT pr, sha, from_turn, left_turn FROM approval_waits WHERE issue = 9001"),
    ).toEqual([{ pr: PR(9001), sha: SHA(1), from_turn: "outside", left_turn: "done" }]);
  });

  it("同じ Issue の合図が続けて届いても、見直しは 1 回にまとめる", async () => {
    const f = await Factory.create("live", "plan");
    f.github.labels.set(9002, new Set(GO));
    for (let i = 0; i < 5; i++) await poke(f, 9002);
    await f.settle();
    expect(
      await count("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = 9002 AND engine = 'plan'"),
    ).toBe(1);
    expect(f.fire.fired).toBe(1);
  });

  it("同じ見直しを続けて流しても、起動・書き込み・知らせが 2 度出ない", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9003);
    const before = {
      fires: f.fire.calls.length,
      writes: f.github.writes.length,
      actions: await count("SELECT COUNT(*) AS n FROM director_actions WHERE issue = 9003"),
    };
    for (let i = 0; i < 4; i++) {
      await f.stub.planSweep([9003]);
      await poke(f, 9003);
      await f.settle();
    }
    expect(f.fire.calls.length).toBe(before.fires);
    expect(f.github.writes.length).toBe(before.writes);
    expect(await count("SELECT COUNT(*) AS n FROM director_actions WHERE issue = 9003")).toBe(
      before.actions,
    );
  });
});

describe("場面の表（Issue #133）を plan で流す", () => {
  it("R1: チェックの取り消しで人待ち → 人が流し直して両方が通った → Approve 待ち。needs:help を外し、Ready を頼む", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9101);
    checks(f, SHA(9101), "cancelled", "pending");
    await poke(f, 9101);
    await f.settle();
    expect(await f.planOf(9101)).toMatchObject({ phase: "human-wait", wait: "check-halted" });
    expect(f.github.labelsOf(9101)).toContain("needs:help");

    checks(f, SHA(9101), "success");
    await poke(f, 9101);
    await f.settle();
    expect(await f.planOf(9101)).toMatchObject({ phase: "approve-wait", wait: null });
    expect(f.github.labelsOf(9101)).not.toContain("needs:help");
    expect(pullOf(f, 9101)?.draft).toBe(false);
    expect(f.fire.fired).toBe(1);
  });

  it("R2: Routine の失敗で人待ち → 人が手で直して両方が通った → Approve 待ち", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9102);
    expect(await f.done(9102, 1, "failed", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9102)).toMatchObject({ phase: "human-wait", wait: "routine-failed" });
    expect(f.github.labelsOf(9102)).toContain("needs:help");

    openPull(f, 9102, SHA(2), false);
    checks(f, SHA(2), "success");
    await poke(f, 9102);
    await f.settle();
    expect(await f.planOf(9102)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9102)).not.toContain("needs:help");
    expect(f.fire.fired).toBe(1);
  });

  it("R3: PR が通っているのに、人が needs:help を付けて外した → Approve 待ち。起動しない", async () => {
    const f = await Factory.create("live", "plan");
    await approvable(f, 9103);
    f.github.addLabel(9103, "needs:help");
    await poke(f, 9103);
    await f.settle();
    expect(await f.planOf(9103)).toMatchObject({ phase: "human-wait", wait: "human" });
    f.github.removeLabel(9103, "needs:help");
    await poke(f, 9103);
    await f.settle();
    expect(await f.planOf(9103)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9103)).not.toContain("needs:help");
    expect(f.fire.fired).toBe(1);
  });

  it("R4: レビュー待ちの PR に失敗 → 直しの待ち → 関門を通って直しを起動（同じ頭に 2 度は頼まない）", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9104);
    checks(f, SHA(9104), "failure", "success");
    await poke(f, 9104);
    await f.settle();
    expect(await f.planOf(9104)).toMatchObject({ turn: "ai", run: 2 });
    expect(fires(f, 9104)).toHaveLength(2);
    expect(f.fireQueue).toHaveLength(0);
    const fix = await f.claim(9104, 2, "session-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    await f.settle();
    expect(await f.planOf(9104)).toMatchObject({ phase: "fixing" });
    expect(await f.done(9104, 2, "fixed", fix.token as string)).toBe(200);
    await f.settle();
    // 頭の commit がまだ同じで落ちたまま: 同じ頭に直しを 2 度頼まない
    expect(fires(f, 9104)).toHaveLength(2);
  });

  it("R5: 係の PR がマージされずに閉じた → 人待ち → 人が PR を開き直した → レビュー待ち", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9105);
    const pull = pullOf(f, 9105);
    if (pull) pull.state = "closed";
    await poke(f, 9105);
    await f.settle();
    expect(await f.planOf(9105)).toMatchObject({ phase: "human-wait", wait: "pr-closed" });
    if (pull) pull.state = "open";
    await poke(f, 9105);
    await f.settle();
    expect(await f.planOf(9105)).toMatchObject({ phase: "review-wait" });
    expect(f.github.labelsOf(9105)).not.toContain("needs:help");
    expect(f.fire.fired).toBe(1);
  });

  it("R6: 閉じた Issue を人が開き直した → 合図が無ければ人が進めている。付け直したら実装の待ち（新しい回）", async () => {
    const f = await Factory.create("live", "plan");
    await approvable(f, 9106);
    const pull = pullOf(f, 9106);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    f.github.close(9106);
    await poke(f, 9106);
    await f.settle();
    expect(await f.planOf(9106)).toMatchObject({ phase: "done" });
    expect(f.github.labelsOf(9106)).not.toContain("status:ready");

    await f.advance(MIN);
    f.github.closed.delete(9106);
    await poke(f, 9106);
    await f.settle();
    expect(await f.planOf(9106), "マージ済みの PR だけを見て終わりに戻さない").toMatchObject({
      phase: "human-driven",
    });
    expect(f.fire.fired).toBe(1);
    // 閉じたときに implement:auto も外した（Issue #155）ので、人は着手の合図を両方付け直す
    expect(f.github.labelsOf(9106)).toEqual([]);
    f.github.addLabel(9106, "status:ready");
    f.github.addLabel(9106, "implement:auto");
    await poke(f, 9106);
    await f.settle();
    expect(await f.planOf(9106)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
  });

  it("R7: needs:answer を外したが implement:auto が無い → 人待ち（足りないもの）。知らせは 1 回", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9107);
    expect(await f.done(9107, 1, "blocked", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9107)).toMatchObject({ phase: "human-wait", wait: "answer" });
    expect(f.github.labelsOf(9107)).toContain("needs:answer");

    f.github.labels.set(9107, new Set(["status:ready"]));
    await poke(f, 9107);
    await f.settle();
    expect(await f.planOf(9107)).toMatchObject({ phase: "human-wait", wait: "missing" });
    expect(await f.stub.humanEntries()).toEqual([
      expect.objectContaining({ issue: 9107, reason: "missing" }),
    ]);
    const writes = labelWrites(f, 9107).length;
    await poke(f, 9107);
    await f.settle();
    expect(labelWrites(f, 9107).length, "ラベルを付け直さない").toBe(writes);
    expect(f.fire.fired).toBe(1);
  });

  it("R8: 実装中に人が implement:interactive を付けた → 人が進めている。回を降ろし、失敗が来ても起動しない", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9108);
    expect(await owner(f, "session-9108-1")).toBe("current");
    f.github.addLabel(9108, "implement:interactive");
    await poke(f, 9108);
    await f.settle();
    expect(await f.planOf(9108)).toMatchObject({ phase: "human-driven", run: null });
    expect(await owner(f, "session-9108-1"), "止めた回のセッションは降りる").toBe("stale");
    expect(await rows("SELECT end_kind FROM runs WHERE issue = 9108 AND run = 1")).toEqual([
      { end_kind: "superseded" },
    ]);

    openPull(f, 9108, SHA(8));
    checks(f, SHA(8), "failure");
    await poke(f, 9108);
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("R8: レビュー待ちに人が needs:help を付けた → 人待ち（人が止めた）。失敗が来ても起動しない", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9118);
    f.github.addLabel(9118, "needs:help");
    checks(f, SHA(9118), "failure");
    await poke(f, 9118);
    await f.settle();
    expect(await f.planOf(9118)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(f.fire.fired).toBe(1);
  });

  it("S1: Approve 待ち → Ready の失敗で人待ち → 人がラベルを外す → Approve 待ち。直しを起動しない", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9111);
    f.github.graphqlErrors = [{ type: "FORBIDDEN", message: "no" }];
    checks(f, SHA(9111), "success");
    await poke(f, 9111);
    await f.settle();
    expect(await f.planOf(9111)).toMatchObject({ phase: "human-wait", wait: "ready-failed" });
    expect(f.github.labelsOf(9111)).toContain("needs:help");

    f.github.graphqlErrors = null;
    f.github.removeLabel(9111, "needs:help");
    await poke(f, 9111);
    await f.settle();
    expect(await f.planOf(9111)).toMatchObject({ phase: "approve-wait" });
    expect(pullOf(f, 9111)?.draft, "Ready を頼み直した").toBe(false);
    expect(f.fire.fired).toBe(1);
  });

  it("S2: 最初の実装の PR が開いている人待ち → 人がラベルを外す → PR の事実で決める。実装を起動しない", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9112);
    openPull(f, 9112, SHA(12));
    f.github.addLabel(9112, "needs:help");
    await poke(f, 9112);
    await f.settle();
    expect(await f.planOf(9112)).toMatchObject({ phase: "human-wait", wait: "human" });
    f.github.removeLabel(9112, "needs:help");
    await poke(f, 9112);
    await f.settle();
    expect(await f.planOf(9112)).toMatchObject({ phase: "review-wait" });
    expect(f.fire.fired).toBe(1);
  });

  it("S5: 人待ちの間に頭の commit が替わった → 新しい頭で決める（まだならレビュー待ち）", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9115);
    f.github.graphqlErrors = [{ type: "FORBIDDEN", message: "no" }];
    checks(f, SHA(9115), "success");
    await poke(f, 9115);
    await f.settle();
    expect(await f.planOf(9115)).toMatchObject({ phase: "human-wait", wait: "ready-failed" });
    const pull = pullOf(f, 9115);
    if (pull) pull.sha = SHA(9999);
    await poke(f, 9115);
    await f.settle();
    expect(await f.planOf(9115)).toMatchObject({ phase: "review-wait" });
    expect(f.github.labelsOf(9115)).not.toContain("needs:help");
  });

  it("P1・P2: 出来事の順・古い出来事に関わらず、今の姿で決める。差分が無ければ書かない", async () => {
    const f = await Factory.create("live", "plan");
    await approvable(f, 9121);
    const writes = f.github.writes.length;
    // PR を開いた古い出来事が遅れて届く
    const { headRepo, base } = pullRepos();
    await f.webhook({
      event: "pull_request",
      payload: {
        action: "opened",
        pull_request: {
          number: PR(9121),
          created_at: new Date(f.now - HOUR).toISOString(),
          updated_at: new Date(f.now - HOUR).toISOString(),
          closed_at: null,
          merged: false,
          merged_at: null,
          head: { ref: "claude/issue-9121", sha: SHA(9121), repo: headRepo },
          base,
        },
        sender: { login: "someone" },
      },
    });
    await f.settle();
    expect(await f.planOf(9121)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.writes.length).toBe(writes);
    expect(f.fire.fired).toBe(1);
  });

  it("P3: Webhook が落ちた（マージされた・閉じた）→ 毎時の突き合わせで拾う", async () => {
    const f = await Factory.create("live", "plan");
    await approvable(f, 9123);
    const pull = pullOf(f, 9123);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    f.github.close(9123);
    await f.advance(HOUR);
    await f.cron();
    await f.settle();
    expect(await f.planOf(9123)).toMatchObject({ phase: "done" });
  });

  it("P3: 合図のラベルを付けた Webhook が落ちた → 毎時の突き合わせで拾って起動する", async () => {
    const f = await Factory.create("live", "plan");
    f.github.labels.set(9124, new Set(GO));
    await f.cron();
    await f.settle();
    expect(await f.planOf(9124)).toMatchObject({ turn: "ai", run: 1 });
    expect(f.fire.fired).toBe(1);
  });

  it("B3: 係の回が無いのに、Issue のブランチに PR が開いた → 人が進めている。起動しない", async () => {
    const f = await Factory.create("live", "plan");
    openPull(f, 9131, SHA(31));
    checks(f, SHA(31), "failure");
    await label(f, 9131, GO);
    await f.settle();
    expect(await f.planOf(9131)).toMatchObject({ phase: "human-driven" });
    expect(f.fire.fired).toBe(0);
    expect(f.github.writes).toEqual([]);
  });

  it("E1: 起動して 15 分取らない → 出し直し、2 回めは人待ち（期限切れ）", async () => {
    const f = await Factory.create("live", "plan");
    await label(f, 9141, GO);
    await f.settle();
    expect(f.fire.fired).toBe(1);
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(9141)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
    expect(await rows("SELECT run, end_kind FROM runs WHERE issue = 9141 ORDER BY run")).toEqual([
      { run: 1, end_kind: "expired" },
      { run: 2, end_kind: null },
    ]);
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(9141)).toMatchObject({ phase: "human-wait", wait: "expired" });
    expect(f.github.labelsOf(9141)).toContain("needs:help");
    expect(f.fire.fired).toBe(2);
  });

  it("E1: 取って 20 分生存が無い → 出し直し。生存が続く間は出し直さない", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9142);
    await f.advanceWorking(f.now + AI_DEADLINE_MS * 2, [[9142, 1]]);
    await f.settle();
    expect(await f.planOf(9142)).toMatchObject({ phase: "implementing", run: 1 });
    await f.advance(AI_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(9142)).toMatchObject({ phase: "implementing", run: 2 });
    expect(f.fire.fired).toBe(2);
  });

  it("E2: レビュー待ちが 4 時間動かない → レビューの起こし直し。2 回めは人待ち", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9143);
    await f.advance(OUTSIDE_DEADLINE_MS);
    await f.settle();
    expect(fires(f, 9143)).toHaveLength(2);
    expect(f.fireQueue).toHaveLength(0);
    expect(await f.planOf(9143)).toMatchObject({ phase: "review-wait" });
    await f.advance(OUTSIDE_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(9143)).toMatchObject({ phase: "human-wait", wait: "expired" });
    expect(fires(f, 9143)).toHaveLength(2);
  });

  it("T1・T2: ステータス（PLAN_WRITE_STATUS=1）。担当者で Todo になっても起動しない。係が書いた後の status_changed では何もしない", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { PLAN_WRITE_STATUS: "1" };
    f.github.labels.set(9151, new Set());
    f.github.statuses.set(9151, { id: 1, name: "Todo", category: "planned" });
    await poke(f, 9151);
    await f.settle();
    expect(await f.planOf(9151)).toMatchObject({ phase: "human-driven" });
    expect(f.github.writes).toEqual([]);

    await start(f, 9152);
    expect(f.github.statuses.get(9152)).toMatchObject({ name: "In progress" });
    expect(await rows("SELECT name, result FROM status_writes WHERE issue = 9152")).toEqual([
      { name: "Todo", result: "written" },
      { name: "In progress", result: "written" },
    ]);
    const writes = f.github.writes.length;
    await f.webhook({
      event: "issues",
      payload: {
        action: "status_changed",
        issue: { number: 9152, labels: [] },
        sender: { login: "someone" },
      },
    });
    await f.settle();
    expect(f.github.writes.length).toBe(writes);
  });

  it("ステータスは、PLAN_WRITE_STATUS が無ければ書かない（することには残す）", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9153);
    expect(f.github.writes.filter((w) => w.method === "PATCH")).toEqual([]);
    const [row] = await rows<{ actions: string }>(
      "SELECT actions FROM plan_shadow WHERE issue = 9153 AND engine = 'plan' ORDER BY at DESC LIMIT 1",
    );
    expect(JSON.parse(row.actions).some((a: { type: string }) => a.type === "status")).toBe(true);
  });
});

describe("PR #134 のレビューで足した場面を plan で流す", () => {
  it("動いている回を人が止めた → 止めたで終え、期限切れにしない。人が解いたら、関門を通る実装の待ち", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9161);
    f.github.addLabel(9161, "needs:help");
    await poke(f, 9161);
    await f.settle();
    expect(await f.planOf(9161)).toMatchObject({ phase: "human-wait", wait: "human", run: null });
    await f.advance(40 * MIN);
    await f.settle();
    expect(await f.planOf(9161)).toMatchObject({ phase: "human-wait", wait: "human" });
    f.github.removeLabel(9161, "needs:help");
    await poke(f, 9161);
    await f.settle();
    expect(await f.planOf(9161)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
    expect(f.github.labelsOf(9161)).not.toContain("needs:help");
  });

  it("PR を作ったと終えたのに見えない → 外の番の期限までレビュー待ち、過ぎたら人待ち（PR が見えない）", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9162);
    expect(await f.done(9162, 1, "pr-created", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9162)).toMatchObject({ phase: "review-wait" });
    await f.advance(OUTSIDE_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(9162)).toMatchObject({ phase: "human-wait", wait: "pr-missing" });
    expect(f.github.labelsOf(9162)).toContain("needs:help");
  });

  it("リファインメント: refine → 起動 → refined → implement:auto を 1 度だけ書く。status:ready は人が付けるまで待つ", async () => {
    const f = await Factory.create("live", "plan");
    await label(f, 9163, ["refine"]);
    await f.settle();
    const claim = await f.claim(9163, 1, "session-refine");
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    expect(f.github.labelsOf(9163), "refine を外した").toEqual(["status:in-progress"]);
    expect(await f.done(9163, 1, "refined", claim.token as string)).toBe(200);
    await f.settle();
    // 足りないものの人待ち: 係の回が書いた status:in-progress を外す（Issue #147。書き込みは implement:auto と一緒の 1 度）
    expect(f.github.labelsOf(9163)).toEqual(["implement:auto"]);
    expect(await f.planOf(9163)).toMatchObject({ phase: "human-wait", wait: "missing" });
    const writes = labelWrites(f, 9163).length;
    // 足りないものの知らせに、係が書き足す implement:auto を入れない（Issue #147）
    const tells = (
      await rows<{ actions: string }>(
        "SELECT actions FROM plan_shadow WHERE issue = 9163 AND engine = 'plan' ORDER BY at",
      )
    ).flatMap((r) =>
      (JSON.parse(r.actions) as { type: string; missing?: string[] }[]).filter(
        (a) => a.type === "tell",
      ),
    );
    expect(tells).toEqual([{ type: "tell", issue: 9163, missing: ["status:ready"] }]);
    // 人が implement:auto を外しても、付け直さない。status:in-progress も、もう書かない
    f.github.removeLabel(9163, "implement:auto");
    await poke(f, 9163);
    await f.settle();
    expect(f.github.labelsOf(9163)).toEqual([]);
    expect(labelWrites(f, 9163)).toHaveLength(writes);
    f.github.labels.set(9163, new Set(GO));
    await poke(f, 9163);
    await f.settle();
    expect(await f.planOf(9163)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
  });

  it("関門: 人ごとの枠が埋まっていれば待ち、空いたら待ちの順に起動する", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    await label(f, 9171, GO);
    await f.settle();
    await label(f, 9172, GO);
    await f.settle();
    expect(await f.planOf(9172)).toMatchObject({
      phase: "implement-wait",
      run: null,
      turn: "waiting",
    });
    expect(f.fire.fired).toBe(1);
    f.github.close(9171);
    await poke(f, 9171);
    await f.settle();
    expect(await f.planOf(9172)).toMatchObject({ run: 1, turn: "ai" });
    expect(f.fire.fired).toBe(2);
  });
  it("関門: リファインメントと実装の枠を分けて数える（Issue #204）。/state と見直しの記録で、どちらの枠で待つかが分かる", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1", WIP_LIMIT_REFINE_PER_OWNER: "1" };
    await label(f, 9173, GO);
    await f.settle();
    await label(f, 9174, GO);
    await f.settle();
    expect(await f.planOf(9173)).toMatchObject({ turn: "ai", slot: "implement" });
    expect(await f.planOf(9174)).toMatchObject({ turn: "waiting", slot: "implement" });
    expect(f.fire.fired).toBe(1);
    // 実装の枠が埋まっていても、リファインメントの待ちは起動する
    await label(f, 9175, ["refine"]);
    await f.settle();
    expect(await f.planOf(9175)).toMatchObject({ turn: "ai", slot: "refine" });
    expect(f.fire.fired).toBe(2);
    // リファインメントの枠も埋まったので、次のリファインメントは待つ
    await label(f, 9176, ["refine"]);
    await f.settle();
    expect(await f.planOf(9176)).toMatchObject({
      phase: "refine-wait",
      turn: "waiting",
      slot: "refine",
    });
    expect(f.fire.fired).toBe(2);
    const reviews = await rows<{ turn: string; work: string }>(
      "SELECT turn, work FROM plan_shadow WHERE issue = 9176 AND engine = 'plan' ORDER BY at DESC LIMIT 1",
    );
    expect(reviews).toEqual([{ turn: "waiting", work: "refine" }]);
    // リファインメントの枠が空いたら、リファインメントの待ちが起動する（実装の待ちは、まだ待つ）
    f.github.close(9175);
    await poke(f, 9175);
    await f.settle();
    expect(await f.planOf(9176)).toMatchObject({ turn: "ai", slot: "refine" });
    expect(await f.planOf(9174)).toMatchObject({ turn: "waiting", slot: "implement" });
    expect(f.fire.fired).toBe(3);
  });

  it("関門: リファインメントが refined で終わり、同じ見直しで実装に移ったら、リファインメントの待ちを見直して起動する（Issue #204）", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { WIP_LIMIT_REFINE_PER_OWNER: "1" };
    await label(f, 9177, ["refine", ...GO]);
    await f.settle();
    await label(f, 9178, ["refine"]);
    await f.settle();
    expect(await f.planOf(9178)).toMatchObject({ turn: "waiting", slot: "refine" });
    const claim = await f.claim(9177, 1, "session-9177");
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    expect(await f.done(9177, 1, "refined", claim.token as string)).toBe(200);
    await f.settle();
    // 9177 は作業中のまま（リファインメント → 実装）。リファインメントの枠は空いたので、9178 を起動する
    expect(await f.planOf(9177)).toMatchObject({ turn: "ai", slot: "implement" });
    expect(await f.planOf(9178)).toMatchObject({ turn: "ai", slot: "refine" });
    expect(f.fire.fired).toBe(3);
  });
});

describe("壊す試験を plan で流す", () => {
  it("同じ Webhook が 3 回届いても、起動は 1 回", async () => {
    const f = await Factory.create("live", "plan");
    f.github.labels.set(9201, new Set(GO));
    const w = issueLabel(9201, "status:ready", f.now, "labeled", GO);
    await Promise.all([1, 2, 3].map(() => f.webhook(w, "plan-same")));
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("出来事が遅れて届く（見直しの後に古い合図）: 今の姿は変わらないので、何もしない", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9202);
    const writes = f.github.writes.length;
    await f.webhook(issueLabel(9202, "status:ready", f.now - HOUR, "labeled", GO));
    await f.settle();
    expect(f.github.writes.length).toBe(writes);
    expect(f.fire.fired).toBe(1);
  });

  it("GitHub の読みが失敗する → 何も決めず、少し後にもう一度読む", async () => {
    const f = await Factory.create("live", "plan");
    f.github.labels.set(9203, new Set(GO));
    f.github.failNext = { count: 1, status: 502 };
    await poke(f, 9203);
    await f.settle();
    expect(f.fire.fired, "読めなかったので決めない").toBe(0);
    await f.advance(READ_RETRY_MS);
    await f.settle();
    expect(f.fire.fired).toBe(1);
    expect(
      (
        await rows<{ outcome: string }>(
          "SELECT outcome FROM plan_shadow WHERE issue = 9203 ORDER BY at, rowid",
        )
      ).map((r) => r.outcome),
    ).toEqual(["failed", "ok"]);
  });

  it("GitHub の読みが失敗し続ける → 3 回で止めて記録し、毎時の突き合わせで拾う", async () => {
    const f = await Factory.create("live", "plan");
    f.github.labels.set(9204, new Set(GO));
    f.github.failNext = { count: 100, status: 502 };
    await poke(f, 9204);
    await f.settle();
    await f.advance(10 * MIN);
    await f.settle();
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = 9204 AND outcome = 'failed'",
      ),
    ).toBe(3);
    expect(await f.alarmAt(), "見直しを待っていない").toBeNull();
    f.github.failNext = { count: 0, status: 502 };
    await f.advance(HOUR);
    await f.cron();
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("ラベルの書き込みが失敗する・遅れる → キューが受け直して書く。書き終えるまで人待ちを人が解いたと読まない", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9205);
    expect(await f.done(9205, 1, "blocked", token)).toBe(200);
    // 書き込みが遅れる: 見直しの後、キューを流さずに次の見直し
    await f.advance(5_000);
    expect(await f.planOf(9205)).toMatchObject({ phase: "human-wait", wait: "answer" });
    await poke(f, 9205);
    await f.advance(5_000);
    expect(await f.planOf(9205), "ラベルがまだ無いのを、人が解いたと読まない").toMatchObject({
      phase: "human-wait",
      wait: "answer",
    });
    // 書き込みが失敗する（5xx）→ 受け直して書く
    f.github.failNext = { count: 1, status: 502 };
    await f.pump();
    await f.advance(MIN);
    await f.settle();
    expect(f.github.labelsOf(9205)).toContain("needs:answer");
    f.github.removeLabel(9205, "needs:answer");
    await poke(f, 9205);
    await f.settle();
    expect(await f.planOf(9205)).toMatchObject({ turn: "ai", run: 2 });
  });

  it("指揮が途中で作り直されても、台帳と見直しの待ちが残り、続きから進む", async () => {
    const f = await Factory.create("live", "plan");
    f.github.labels.set(9206, new Set(GO));
    await poke(f, 9206);
    await f.restart();
    await f.settle();
    expect(f.fire.fired).toBe(1);
    await f.restart();
    const claim = await f.claim(9206, 1, "session-9206");
    expect(claim).toMatchObject({ claimed: true });
    await f.restart();
    await f.settle();
    expect(await f.planOf(9206)).toMatchObject({ phase: "implementing", run: 1 });
    expect(f.fire.fired).toBe(1);
  });

  it("起動が失敗し続ける → 起動の失敗で人待ち（needs:help）", async () => {
    const f = await Factory.create("live", "plan");
    f.fire.mode = "not-found";
    await label(f, 9207, GO);
    await f.settle();
    expect(await f.planOf(9207)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(9207)).toContain("needs:help");
    expect(await rows("SELECT end_kind FROM runs WHERE issue = 9207")).toEqual([
      { end_kind: "fire-failed" },
    ]);
  });

  it("起動が上限（429）に当たる → 待って起動する。期限切れにしない", async () => {
    const f = await Factory.create("live", "plan");
    f.fire.mode = "rate-limited-once";
    await label(f, 9208, GO);
    await f.settle();
    expect(f.fire.fired).toBe(0);
    await f.advance(f.fire.retryAfterSeconds * 1000);
    await f.settle();
    expect(f.fire.fired).toBe(1);
    expect(await f.planOf(9208)).toMatchObject({ turn: "ai", run: 1 });
    expect(await f.claim(9208, 1)).toMatchObject({ claimed: true });
  });

  it("読む回数の上限を超えたら、急がない見直しを次の時間帯に回す", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { PLAN_READS_PER_HOUR: "2" };
    f.github.labels.set(9209, new Set(GO));
    f.github.labels.set(9210, new Set(GO));
    await f.stub.planSweep([9209, 9210]);
    await f.settle();
    expect(f.fire.fired, "1 本読んだ（2 回）ところで上限").toBe(1);
    await f.advance(HOUR);
    await f.settle();
    expect(f.fire.fired).toBe(2);
  });
});

describe("切り替え（今の決まり → plan）", () => {
  /** 今の決まりで、合図から実装の回を取る */
  async function rulesStart(f: Factory, issue: number): Promise<string> {
    f.github.labels.set(issue, new Set(GO));
    await f.webhook(issueLabel(issue, "status:ready", f.now));
    await f.pump();
    const claim = await f.claim(issue, 1, `session-${issue}`);
    expect(claim).toMatchObject({ claimed: true });
    await f.pump();
    return claim.token as string;
  }

  /** 今の決まりで PR を作って外の番に */
  async function rulesOpened(f: Factory, issue: number, sha: string): Promise<string> {
    const token = await rulesStart(f, issue);
    openPull(f, issue, sha);
    const { headRepo, base } = pullRepos();
    await f.webhook({
      event: "pull_request",
      payload: {
        action: "opened",
        pull_request: {
          number: PR(issue),
          created_at: new Date(f.now).toISOString(),
          updated_at: new Date(f.now).toISOString(),
          closed_at: null,
          merged: false,
          merged_at: null,
          head: { ref: `claude/issue-${issue}`, sha, repo: headRepo },
          base,
        },
        sender: { login: "someone" },
      },
    });
    expect(await f.done(issue, 1, "pr-created", token)).toBe(200);
    expect(await f.stateOf(issue)).toMatchObject({ turn: "outside" });
    return token;
  }

  it("実装中: 切り替えた後の見直しで実装中と導き、/done を受けて続きが進む。起動し直さない", async () => {
    const f = await Factory.create("live");
    const token = await rulesStart(f, 9301);
    expect(await f.stub.engineName()).toBe("rules");
    f.engine = "plan";
    expect(await f.stub.engineName()).toBe("plan");
    await f.settle();
    expect(await f.planOf(9301)).toMatchObject({ phase: "implementing", run: 1 });
    openPull(f, 9301, SHA(301));
    expect(await f.done(9301, 1, "pr-created", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9301)).toMatchObject({ phase: "review-wait" });
    expect(f.fire.fired).toBe(1);
  });

  it("レビュー待ち → 切り替え → レビュー待ち。失敗したら直し（今の決まりの回より上の番号）", async () => {
    const f = await Factory.create("live");
    await rulesOpened(f, 9302, SHA(302));
    f.engine = "plan";
    // 配り直した後の最初の呼び出しで切り替わる
    expect(await f.stub.engineName()).toBe("plan");
    await f.settle();
    expect(await f.planOf(9302)).toMatchObject({ phase: "review-wait" });
    checks(f, SHA(302), "failure", "success");
    await poke(f, 9302);
    await f.settle();
    expect(await f.planOf(9302)).toMatchObject({ turn: "ai", run: 2 });
    expect(await f.claim(9302, 2)).toMatchObject({ claimed: true, job: "fix" });
  });

  it("Approve 待ち → 切り替え → Approve 待ち。起動しない", async () => {
    const f = await Factory.create("live");
    await rulesOpened(f, 9303, SHA(303));
    checks(f, SHA(303), "success");
    const pull = pullOf(f, 9303);
    if (pull) pull.draft = false;
    f.engine = "plan";
    // 配り直した後の最初の呼び出しで切り替わる
    expect(await f.stub.engineName()).toBe("plan");
    await f.settle();
    expect(await f.planOf(9303)).toMatchObject({ phase: "approve-wait" });
    expect(f.fire.fired).toBe(1);
    expect(f.readyQueue).toHaveLength(0);
  });

  it("人待ち → 切り替え → 人待ちのまま。人がラベルを外したら続きが進む", async () => {
    const f = await Factory.create("live");
    const token = await rulesStart(f, 9304);
    expect(await f.done(9304, 1, "blocked", token)).toBe(200);
    await f.pump();
    expect(f.github.labelsOf(9304)).toContain("needs:answer");
    f.engine = "plan";
    // 配り直した後の最初の呼び出しで切り替わる
    expect(await f.stub.engineName()).toBe("plan");
    await f.settle();
    expect(await f.planOf(9304)).toMatchObject({ phase: "human-wait", wait: "answer" });
    f.github.removeLabel(9304, "needs:answer");
    await poke(f, 9304);
    await f.settle();
    // 今の決まりは、回を取ったときに status:ready を外す（係のラベルとして）。plan は status:ready を人の入力として読むので、
    // 付け直すまで足りないものの人待ちになる（PR の本文の「今の決まりから動きが変わる所」）
    expect(f.github.labelsOf(9304)).not.toContain("status:ready");
    expect(await f.planOf(9304)).toMatchObject({ phase: "human-wait", wait: "missing" });
    f.github.addLabel(9304, "status:ready");
    await poke(f, 9304);
    await f.settle();
    expect(await f.planOf(9304)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
  });

  it("切り替えの直後も、関門は今の決まりで作業中の Issue を数える（番号の小さい待ちの Issue を枠を超えて起動しない）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    await rulesStart(f, 9312);
    f.github.labels.set(9311, new Set(GO));
    await f.webhook(issueLabel(9311, "status:ready", f.now));
    await f.pump();
    expect(await f.stateOf(9311)).toMatchObject({ turn: "waiting" });
    f.engine = "plan";
    expect(await f.stub.engineName()).toBe("plan");
    await f.settle();
    expect(await f.planOf(9311)).toMatchObject({ turn: "waiting", run: null });
    expect(f.fire.fired).toBe(1);
  });

  it("Approve 待ちのまま切り替えても、D1 の approval_waits の行は 1 つ（今の決まりの入りを引き継ぎ、出たら閉じる）", async () => {
    const f = await Factory.create("live");
    await rulesOpened(f, 9313, SHA(313));
    checks(f, SHA(313), "success");
    // 今の決まりを Approve 待ちにする（チェックの Webhook の代わりに、指揮へ出来事を渡す）
    const head = { pr: PR(9313), sha: SHA(313) };
    await f.stub.receive({
      deliveryId: "plan-switch-ci",
      issue: 9313,
      event: { type: "ci-passed", head, at: f.now },
    });
    await f.stub.receive({
      deliveryId: "plan-switch-review",
      issue: 9313,
      event: { type: "review-passed", humanCheck: false, head, at: f.now },
    });
    expect(await f.stateOf(9313)).toMatchObject({ turn: "outside", passed: true });
    await f.pump();
    f.engine = "plan";
    expect(await f.stub.engineName()).toBe("plan");
    await f.settle();
    expect(await f.planOf(9313)).toMatchObject({ phase: "approve-wait" });
    const pull = pullOf(f, 9313);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    f.github.close(9313);
    await poke(f, 9313);
    await f.settle();
    expect(await rows("SELECT left_turn FROM approval_waits WHERE issue = 9313")).toEqual([
      { left_turn: "done" },
    ]);
  });

  it("plan → 今の決まりに戻す: plan の番と回の番号を写す（plan の間に始まった回も、今の決まりで取れる）", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9305);
    f.github.addLabel(9305, "needs:help");
    await poke(f, 9305);
    await f.settle();
    f.github.removeLabel(9305, "needs:help");
    await poke(f, 9305);
    await f.settle();
    expect(await f.planOf(9305)).toMatchObject({ run: 2 });
    f.engine = "rules";
    expect(await f.stub.engineName()).toBe("rules");
    expect(await f.stateOf(9305)).toMatchObject({ turn: "ai", run: 2, claimed: false });
    expect(await f.claim(9305, 1), "plan で止めた回は取れない").toMatchObject({ claimed: false });
    expect(await f.claim(9305, 2), "plan が起動した回を、今の決まりで取る").toMatchObject({
      claimed: true,
    });
    expect(await f.stub.planSnapshot()).toEqual([]);
  });

  it("plan → 今の決まりに戻す: 動いている回の期限を今から数え直す（すぐ出し直さない）", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9306);
    await f.advanceWorking(f.now + 30 * MIN, [[9306, 1]]);
    f.engine = "rules";
    expect(await f.stub.engineName()).toBe("rules");
    expect(await f.stateOf(9306)).toMatchObject({ turn: "ai", run: 1, claimed: true });
    await f.advance(10_000);
    await f.pump();
    expect(f.fire.fired, "出し直さない").toBe(1);
    openPull(f, 9306, SHA(306));
    expect(await f.done(9306, 1, "pr-created", token)).toBe(200);
    expect(await f.stateOf(9306)).toMatchObject({ turn: "outside", run: 1 });
  });

  it("plan → 今の決まりに戻す: plan の Approve 待ちは、今の決まりの Approve 待ちとして続く（まとめに残り、行は 1 つ）", async () => {
    const f = await Factory.create("live", "plan");
    await approvable(f, 9308);
    f.engine = "rules";
    expect(await f.stub.engineName()).toBe("rules");
    expect(await f.stateOf(9308)).toMatchObject({ turn: "outside", passed: true, deadline: null });
    expect((await f.stub.approvalEntries()).map((a) => a.issue)).toContain(9308);
    expect(await rows("SELECT left_at FROM approval_waits WHERE issue = 9308")).toEqual([
      { left_at: null },
    ]);
  });

  it("plan → 今の決まりに戻す: /done を送らずに黙った実装の回の Approve 待ちは、外の番（実装を出し直さない）", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9309);
    openPull(f, 9309, SHA(309));
    checks(f, SHA(309), "success");
    await poke(f, 9309);
    await f.settle();
    expect(await f.planOf(9309)).toMatchObject({ phase: "review-wait" });
    // セッションが落ちた（/done も生存も来ない）。回が黙ったら PR の事実で Approve 待ち
    await f.advance(AI_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(9309)).toMatchObject({ phase: "approve-wait" });
    f.engine = "rules";
    expect(await f.stub.engineName()).toBe("rules");
    expect(await f.stateOf(9309)).toMatchObject({ turn: "outside", passed: true });
    await f.advance(HOUR);
    await f.pump();
    expect(f.fire.fired).toBe(1);
  });

  it("plan → 今の決まりに戻す: plan の人待ちは人の番（起動しない）", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9307);
    expect(await f.done(9307, 1, "blocked", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9307)).toMatchObject({ phase: "human-wait", wait: "answer" });
    f.engine = "rules";
    expect(await f.stub.engineName()).toBe("rules");
    expect(await f.stateOf(9307)).toMatchObject({ turn: "human", run: 1 });
    await f.advance(HOUR);
    await f.pump();
    expect(f.fire.fired).toBe(1);
  });
});

describe("親のレビュー（PR #137）で足した場面を plan で流す", () => {
  it("Routine が needs:answer を付けてから /done blocked（同じ見直しにまとまる）: 答え待ち。人が 1 回外せば進む", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9401);
    f.github.addLabel(9401, "needs:answer");
    await poke(f, 9401);
    expect(await f.done(9401, 1, "blocked", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9401)).toMatchObject({ phase: "human-wait", wait: "answer" });
    f.github.removeLabel(9401, "needs:answer");
    await poke(f, 9401);
    await f.settle();
    expect(await f.planOf(9401)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.github.labelsOf(9401)).not.toContain("needs:answer");
  });

  it("/done blocked が先（係が needs:answer を書いた後に Routine も付けた）: 人が 1 回外せば進む", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9402);
    expect(await f.done(9402, 1, "blocked", token)).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(9402)).toContain("needs:answer");
    f.github.addLabel(9402, "needs:answer");
    await poke(f, 9402);
    await f.settle();
    f.github.removeLabel(9402, "needs:answer");
    await poke(f, 9402);
    await f.settle();
    expect(await f.planOf(9402)).toMatchObject({ turn: "ai", run: 2 });
  });

  it("Routine が needs:answer を付け、/done の前に見直した: 人が止めたとして回を降ろす。人が 1 回外せば進む", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9403);
    f.github.addLabel(9403, "needs:answer");
    await poke(f, 9403);
    await f.settle();
    expect(await f.planOf(9403)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(await f.done(9403, 1, "blocked", token), "止めた回の終わりは受けない").toBe(409);
    f.github.removeLabel(9403, "needs:answer");
    await poke(f, 9403);
    await f.settle();
    expect(await f.planOf(9403)).toMatchObject({ turn: "ai", run: 2 });
  });

  it("係が人待ちを解いて needs:help を外す写しを出した後、流れる前に人も外した: 後で人が付けた needs:help を外さない", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9404);
    checks(f, SHA(9404), "cancelled", "pending");
    await poke(f, 9404);
    await f.settle();
    expect(f.github.labelsOf(9404)).toContain("needs:help");
    // 原因が消えて解く（needs:help を外す写しを積む）。写しが流れる前に、人も外す
    checks(f, SHA(9404), "success");
    await poke(f, 9404);
    await f.advance(5_000);
    f.github.removeLabel(9404, "needs:help");
    await poke(f, 9404);
    await f.settle();
    expect(await f.planOf(9404)).toMatchObject({ phase: "approve-wait" });
    // 後で人が needs:help を付ける
    f.github.addLabel(9404, "needs:help");
    await poke(f, 9404);
    await f.settle();
    expect(await f.planOf(9404)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(f.github.labelsOf(9404)).toContain("needs:help");
  });

  it("生存の知らせでは GitHub を読まない。読みの上限があっても、ほかの Issue の合図はすぐ見直す", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { PLAN_READS_PER_HOUR: "10" };
    await start(f, 9405);
    const reads = f.github.calls.filter((c) => c.method === "GET").length;
    for (let i = 0; i < 12; i++) {
      await f.advance(MIN);
      await f.heartbeat(9405, 1, "session-9405-1");
    }
    await f.settle();
    expect(f.github.calls.filter((c) => c.method === "GET").length, "生存では読まない").toBe(reads);
    expect(await f.planOf(9405)).toMatchObject({ phase: "implementing", run: 1 });
    await label(f, 9406, GO);
    await f.settle();
    expect(await f.planOf(9406)).toMatchObject({ turn: "ai", run: 1 });
    // 生存が続く間は、期限で出し直さない（目覚ましを延ばす）
    await f.advanceWorking(f.now + AI_DEADLINE_MS * 2, [[9405, 1]]);
    expect(await f.planOf(9405)).toMatchObject({ run: 1 });
    expect(fires(f, 9405)).toHaveLength(1);
  });

  it("ラベルの写しが失われた: 書き終えないまま時間が過ぎたら、次の見直しで出し直す", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9407);
    expect(await f.done(9407, 1, "blocked", token)).toBe(200);
    await f.advance(5_000);
    expect(f.syncQueue.length).toBeGreaterThan(0);
    f.syncQueue.splice(0, f.syncQueue.length);
    await poke(f, 9407);
    await f.settle();
    expect(f.github.labelsOf(9407), "まだ送り直さない").not.toContain("needs:answer");
    await f.advance(10 * MIN);
    await poke(f, 9407);
    await f.settle();
    expect(f.github.labelsOf(9407)).toContain("needs:answer");
  });

  it("実装の回が /done の前に PR を開いた: CI が落ちても直しを起動せず、回に任せる。/done の後は PR の事実で決める", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9408);
    openPull(f, 9408, SHA(408));
    checks(f, SHA(408), "failure", "success");
    await poke(f, 9408);
    await f.settle();
    expect(await f.planOf(9408)).toMatchObject({ phase: "review-wait" });
    expect(fires(f, 9408)).toHaveLength(1);
    expect(await f.done(9408, 1, "pr-created", token)).toBe(200);
    await f.settle();
    expect(fires(f, 9408)).toHaveLength(2);
    expect(await f.planOf(9408)).toMatchObject({ turn: "ai", run: 2 });
  });

  it("枠が空いたら（Approve 待ちに入った）、待ちの Issue を毎時を待たずに見直して起動する", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    await implemented(f, 9411);
    await label(f, 9410, GO);
    await f.settle();
    expect(await f.planOf(9410)).toMatchObject({ turn: "waiting", run: null });
    checks(f, SHA(9411), "success");
    await poke(f, 9411);
    await f.settle();
    expect(await f.planOf(9411)).toMatchObject({ phase: "approve-wait" });
    expect(await f.planOf(9410)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("理由のラベルを書く写しが流れる前に原因が消えた: 後から付いたラベルは係の消し残しとして外す（人が止めたと読まない）", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9412);
    checks(f, SHA(9412), "cancelled", "pending");
    await poke(f, 9412);
    await f.advance(5_000);
    expect(await f.planOf(9412)).toMatchObject({ phase: "human-wait", wait: "check-halted" });
    // needs:help を書く写しが流れる前に、チェックが通った
    checks(f, SHA(9412), "success");
    await poke(f, 9412);
    await f.advance(5_000);
    expect(await f.planOf(9412)).toMatchObject({ phase: "approve-wait" });
    // 写しが流れて needs:help が付く → 係の消し残しとして外す
    await f.settle();
    expect(await f.planOf(9412)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9412)).not.toContain("needs:help");
  });

  it("PR を開いて /done の前の実装の回を人が止めた: その回も降ろす（/owner は stale・/done は受けない）", async () => {
    const f = await Factory.create("live", "plan");
    const token = await start(f, 9413);
    openPull(f, 9413, SHA(413));
    await poke(f, 9413);
    await f.settle();
    expect(await f.planOf(9413)).toMatchObject({ phase: "review-wait" });
    f.github.addLabel(9413, "needs:help");
    await poke(f, 9413);
    await f.settle();
    expect(await f.planOf(9413)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(await owner(f, "session-9413-1")).toBe("stale");
    expect(await f.done(9413, 1, "pr-created", token)).toBe(409);
  });

  it("古い回のセッションの生存では、今の回の期限を延ばさない", async () => {
    const f = await Factory.create("live", "plan");
    await start(f, 9414);
    // 回 1 が黙って期限切れ → 回 2 を出し直す
    await f.advance(AI_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(9414)).toMatchObject({ turn: "ai", run: 2 });
    expect(await f.claim(9414, 2, "session-9414-2")).toMatchObject({ claimed: true });
    await f.settle();
    // 回 1 のセッションだけが生存を送り続ける。回 2 は黙る → 期限切れが続いて人待ち
    for (let i = 0; i < 3; i++) {
      await f.advance(AI_DEADLINE_MS / 2);
      await f.heartbeat(9414, 1, "session-9414-1");
    }
    await f.settle();
    expect(await f.planOf(9414)).toMatchObject({ phase: "human-wait", wait: "expired" });
  });

  it("毎時の突き合わせは、まだ見直していない Issue（状態の名前が無い）も拾う", async () => {
    const f = await Factory.create("live", "plan");
    expect(await f.stub.engineName()).toBe("plan");
    // 切り替えで移したが、まだ見直せていない Issue（合図のラベルは無い）
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec("INSERT INTO plan_issues (issue, turn) VALUES (9409, 'human')");
    });
    f.github.labels.set(9409, new Set());
    await f.cron();
    await f.settle();
    expect(await f.planOf(9409)).toMatchObject({ phase: "human-driven" });
  });
});

describe("係の回の後の status:in-progress（Issue #147）を plan で流す", () => {
  it("係の PR がマージされ、Issue が開いたまま → status:ready と status:in-progress を 1 度だけ外し、起動しない。合図を付け直したら新しいまとまり", async () => {
    const f = await Factory.create("live", "plan");
    await approvable(f, 9501);
    expect(f.github.labelsOf(9501)).toContain("status:in-progress");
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
    expect(await f.planOf(9501)).toMatchObject({ phase: "human-driven" });
    expect(f.github.labelsOf(9501), "implement:auto は人の入力なので残す").toEqual([
      "implement:auto",
    ]);
    // ラベルの書き込みは 1 度（status:ready と status:in-progress を外す）
    expect(await labelActions()).toBe(before + 1);
    const written = labelWrites(f, 9501).length;
    // その後の見直しでも、書かない・起動しない
    await poke(f, 9501);
    await f.cron();
    await f.settle();
    expect(await labelActions()).toBe(before + 1);
    expect(labelWrites(f, 9501)).toHaveLength(written);
    expect(f.fire.fired, "起動は最初の実装の 1 回だけ").toBe(1);
    // 人が着手の合図を付け直した → 新しいまとまりとして実装を起動する
    await label(f, 9501, GO);
    await f.settle();
    expect(await f.planOf(9501)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
    expect(f.fire.fired).toBe(2);
  });

  it("台帳に回の無い Issue に、人が status:in-progress を付けた → 人が進めている。ラベルを書かない", async () => {
    const f = await Factory.create("live", "plan");
    await label(f, 9502, ["status:in-progress"]);
    await f.settle();
    expect(await f.planOf(9502)).toMatchObject({ phase: "human-driven" });
    expect(labelWrites(f, 9502)).toHaveLength(0);
    expect(f.github.labelsOf(9502)).toEqual(["status:in-progress"]);
  });
});

describe("本物で見つかった小さな残り（Issue #155）を plan で流す", () => {
  /** チェックが終わった Webhook（Issue のブランチの PR に付いたもの） */
  const checkDone = (
    issue: number,
    sha: string,
    name: string,
    slug: string,
    conclusion = "success",
  ) => ({
    event: "check_run",
    payload: {
      action: "completed",
      check_run: {
        id: Math.floor(Math.random() * 1e9),
        name,
        status: "completed",
        conclusion,
        head_sha: sha,
        started_at: new Date(Date.now() - MIN).toISOString(),
        completed_at: new Date().toISOString(),
        app: { slug },
        pull_requests: [
          {
            number: PR(issue),
            head: { ref: `claude/issue-${issue}`, sha, repo: { id: 1 } },
            base: { repo: { id: 1 } },
          },
        ],
      },
      sender: { login: `${slug}[bot]` },
    },
  });
  /** 見直しで GitHub を読んだ回数（見直しの記録 plan_shadow の api_calls の和） */
  const reads = (issue: number) =>
    count(
      "SELECT COALESCE(SUM(api_calls), 0) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'",
      issue,
    );

  it("1: マージの後に status:ready を外し終えた後で、人が付け直した status:ready は外さず、新しいまとまりとして起動する", async () => {
    const f = await Factory.create("live", "plan");
    await approvable(f, 9601);
    const pull = pullOf(f, 9601);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    await poke(f, 9601);
    // 見直し（status:ready と status:in-progress を外す）→ ラベルの写しを書き終える、まで流す
    await f.advance(PLAN_COALESCE_MS);
    await f.pump();
    expect(f.github.labelsOf(9601)).toEqual(["implement:auto"]);
    // 書き終えた後の見直しの前に、人が status:ready を付け直した（Webhook は、見直しの合図と同じ 1 回にまとまる）
    f.github.labels.set(9601, new Set(GO));
    await f.settle();
    expect(f.github.labelsOf(9601), "付け直した status:ready を外さない").toContain("status:ready");
    expect(await f.planOf(9601)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
    expect(f.fire.fired).toBe(2);
  });

  it("2: レビュー待ちの PR に届くチェックの終わりのうち、見直しが読まないもの（Pullfrog の実行・ほかの App）では GitHub を読まない", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9602);
    const sha = SHA(9602);
    // PR が開いてから CI が通るまでに届く、チェックの終わり（本物の並びに近いもの）
    const others = [
      checkDone(9602, sha, "Summary", "mergify"),
      checkDone(9602, sha, "pullfrog", PULLFROG_APP_SLUG),
      checkDone(9602, sha, "Rule: auto-merge", "mergify"),
      checkDone(9602, sha, "pullfrog", PULLFROG_APP_SLUG),
    ];
    const before = await reads(9602);
    for (const w of others) {
      await f.webhook(w);
      await f.settle();
    }
    expect((await reads(9602)) - before, "読まないチェックでは見直さない").toBe(0);
    // 見直しが読むチェック（CI のまとめ・Pullfrog の合否）では、今までどおり見直す
    checks(f, sha, "success");
    await f.webhook(checkDone(9602, sha, "check", "github-actions"));
    await f.settle();
    await f.webhook(checkDone(9602, sha, PULLFROG_CHECK_NAME, PULLFROG_APP_SLUG));
    await f.settle();
    expect((await reads(9602)) - before, "読むチェックの 2 回だけ見直す（1 回に 4 回読む）").toBe(
      8,
    );
    expect(await f.planOf(9602)).toMatchObject({ phase: "approve-wait" });
  });

  it("3: 係の回の後に Issue を閉じた → implement:auto も外す。開き直しても、合図を付け直すまで起動しない", async () => {
    const f = await Factory.create("live", "plan");
    await implemented(f, 9603);
    f.github.close(9603);
    await poke(f, 9603);
    await f.settle();
    expect(await f.planOf(9603)).toMatchObject({ phase: "done" });
    expect(f.github.labelsOf(9603)).toEqual([]);
    expect(f.fire.fired).toBe(1);
  });
});
