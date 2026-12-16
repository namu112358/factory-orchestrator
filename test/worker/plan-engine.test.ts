/**
 * 指揮の決め方（今の姿を読んで決める形。Issue #136）の流れ。受け口から指揮・キュー・
 * /claim・/done・偽の GitHub まで通す。確かめるのは、起動の回数・GitHub への書き込み・台帳（plan の答え）。
 * 場面の記号は Issue #133 の表（R1〜R8・S1・S2・S5・P1〜P3・B3・E1・E2・T1・T2）と、PR #134 のレビューで足した場面。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AI_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  START_DEADLINE_MS,
} from "../../src/core/rules.ts";
import type { DmNotice } from "../../src/core/slack.ts";
import type { Director } from "../../src/director.ts";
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
  T0,
} from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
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
  start,
} from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const owner = (f: Factory, sessionId: string) => f.stub.owner([sessionId]);

describe("plan の流れ（端から端まで）", () => {
  it("合図 → 起動 → 取る → PR → 通った → Ready → マージして閉じる。起動は 1 回、記録が D1 に残る", async () => {
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
    f.github.labels.set(9002, new Set(GO));
    for (let i = 0; i < 5; i++) await poke(f, 9002);
    await f.settle();
    expect(
      await count("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = 9002 AND engine = 'plan'"),
    ).toBe(1);
    expect(f.fire.fired).toBe(1);
  });

  it("同じ見直しを続けて流しても、起動・書き込み・知らせが 2 度出ない", async () => {
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
    await implemented(f, 9118);
    f.github.addLabel(9118, "needs:help");
    checks(f, SHA(9118), "failure");
    await poke(f, 9118);
    await f.settle();
    expect(await f.planOf(9118)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(f.fire.fired).toBe(1);
  });

  it("S1: Approve 待ち → Ready の失敗で人待ち → 人がラベルを外す → Approve 待ち。直しを起動しない", async () => {
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
    f.github.labels.set(9124, new Set(GO));
    await f.cron();
    await f.settle();
    expect(await f.planOf(9124)).toMatchObject({ turn: "ai", run: 1 });
    expect(f.fire.fired).toBe(1);
  });

  it("B3: 係の回が無いのに、Issue のブランチに PR が開いた → 人が進めている。起動しない", async () => {
    const f = await Factory.create("live");
    openPull(f, 9131, SHA(31));
    checks(f, SHA(31), "failure");
    await label(f, 9131, GO);
    await f.settle();
    expect(await f.planOf(9131)).toMatchObject({ phase: "human-driven" });
    expect(f.fire.fired).toBe(0);
    expect(f.github.writes).toEqual([]);
  });

  it("E1: 起動して 15 分取らない → 出し直し、2 回めは人待ち（期限切れ）", async () => {
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    // 見直しの記録では、状態の名前と待ちの仕事で分かる（turn・work の列は Issue #154 から書かない）
    const reviews = await rows<{ phase: string; job: string; turn: null; work: null }>(
      "SELECT phase, job, turn, work FROM plan_shadow WHERE issue = 9176 AND engine = 'plan' ORDER BY at DESC LIMIT 1",
    );
    expect(reviews).toEqual([{ phase: "refine-wait", job: "refine", turn: null, work: null }]);
    // リファインメントの枠が空いたら、リファインメントの待ちが起動する（実装の待ちは、まだ待つ）
    f.github.close(9175);
    await poke(f, 9175);
    await f.settle();
    expect(await f.planOf(9176)).toMatchObject({ turn: "ai", slot: "refine" });
    expect(await f.planOf(9174)).toMatchObject({ turn: "waiting", slot: "implement" });
    expect(f.fire.fired).toBe(3);
  });

  it("関門: リファインメントが refined で終わり、同じ見直しで実装に移ったら、リファインメントの待ちを見直して起動する（Issue #204）", async () => {
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
    f.github.labels.set(9201, new Set(GO));
    const w = issueLabel(9201, "status:ready", f.now, "labeled", GO);
    await Promise.all([1, 2, 3].map(() => f.webhook(w, "plan-same")));
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("出来事が遅れて届く（見直しの後に古い合図）: 今の姿は変わらないので、何もしない", async () => {
    const f = await Factory.create("live");
    await start(f, 9202);
    const writes = f.github.writes.length;
    await f.webhook(issueLabel(9202, "status:ready", f.now - HOUR, "labeled", GO));
    await f.settle();
    expect(f.github.writes.length).toBe(writes);
    expect(f.fire.fired).toBe(1);
  });

  it("GitHub の読みが失敗する → 何も決めず、少し後にもう一度読む", async () => {
    const f = await Factory.create("live");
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

  it("見直しの記録に、読む時間と全体の時間を残す（読めなかった見直しも。Issue #196）", async () => {
    const f = await Factory.create("live");
    // 偽の GitHub を呼ぶたびに時計を 7 ミリ秒進める（Date は偽なので、進めないと時間は 0 になる）
    const fetchGithub = f.github.fetch;
    f.github.fetch = async (input, init) => {
      vi.setSystemTime(Date.now() + 7);
      return fetchGithub(input, init);
    };
    await f.attach();
    f.github.labels.set(9205, new Set(GO));
    f.github.failNext = { count: 1, status: 502 };
    await poke(f, 9205);
    await f.settle();
    await f.advance(READ_RETRY_MS);
    await f.settle();
    const reviews = await rows<{
      outcome: string;
      read_ms: number | null;
      total_ms: number | null;
    }>(
      "SELECT outcome, read_ms, total_ms FROM plan_shadow WHERE issue = 9205 AND engine = 'plan' ORDER BY at, rowid",
    );
    expect(reviews.map((r) => r.outcome)).toEqual(["failed", "ok"]);
    for (const r of reviews) {
      expect(r.read_ms, r.outcome).toBeGreaterThan(0);
      expect(r.read_ms! % 7, "呼んだ回数ぶん進んだ").toBe(0);
      expect(r.total_ms, r.outcome).toBeGreaterThanOrEqual(r.read_ms!);
    }
  });

  it("GitHub の読みが失敗し続ける → 3 回で止めて記録し、毎時の突き合わせで拾う", async () => {
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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

describe("親のレビュー（PR #137）で足した場面を plan で流す", () => {
  it("Routine が needs:answer を付けてから /done blocked（同じ見直しにまとまる）: 答え待ち。人が 1 回外せば進む", async () => {
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
    // 台帳はあるが、まだ見直せていない Issue（前の決まりから plan に切り替えたときに移した Issue など。合図のラベルは無い）
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec("INSERT INTO plan_issues (issue, turn) VALUES (9409, 'human')");
    });
    f.github.labels.set(9409, new Set());
    await f.cron();
    await f.settle();
    expect(await f.planOf(9409)).toMatchObject({ phase: "human-driven" });
  });
});

describe("配り直し（Issue #154。前の決まりと影を消した版を配る）", () => {
  it("前の決まりの表が残った指揮でも、動いている回はそのまま生存を送り、/done を受けて続きが進む", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9601);
    // 配る前の版が作っていた表（前の決まりの台帳・切り替えの控え）が残っている指揮を、作り直す（配り直しと同じ）
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS issues (issue INTEGER PRIMARY KEY, turn TEXT NOT NULL, deadline INTEGER,
          expired INTEGER NOT NULL, run INTEGER NOT NULL, claimed INTEGER NOT NULL, waiting_since INTEGER);
        INSERT INTO issues VALUES (9601, 'ai', 0, 0, 1, 1, NULL);
        CREATE TABLE IF NOT EXISTS director_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO director_meta VALUES ('engine', 'plan');
        CREATE TABLE IF NOT EXISTS approval_entries (issue INTEGER PRIMARY KEY, id TEXT NOT NULL,
          since INTEGER NOT NULL, pr INTEGER, sha TEXT, remind_at INTEGER NOT NULL, queued INTEGER NOT NULL);
      `);
    });
    await f.restart();
    // 動いている回は、生存の知らせで続き（前の決まりの期限 0 で、期限切れにしない）、/owner は current のまま
    await f.advance(AI_DEADLINE_MS / 2);
    expect(await f.heartbeat(9601, 1, "session-9601-1")).toBe(200);
    await f.advance(AI_DEADLINE_MS / 2);
    await f.settle();
    expect(await f.planOf(9601)).toMatchObject({ phase: "implementing", run: 1 });
    expect(await owner(f, "session-9601-1")).toBe("current");
    // /done を受けて、レビュー待ちに進む。起動し直さない
    openPull(f, 9601, SHA(9601));
    expect(await f.done(9601, 1, "pr-created", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9601)).toMatchObject({ phase: "review-wait" });
    expect(fires(f, 9601)).toHaveLength(1);
  });

  it("台帳の無い Issue を初めて見直すとき、起動する回は、前に使った回の番号（取った記録）より上にする", async () => {
    const f = await Factory.create("live");
    // 前の決まりの回 3 を取った記録だけが残っている Issue（plan の台帳は無い）
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO claims (issue, run, job, token_hash, claimed_at, outcome, done_at)
         VALUES (9602, 3, 'implement', 'x', 0, 'blocked', 1)`,
      );
    });
    await label(f, 9602, GO);
    await f.settle();
    expect(await f.planOf(9602)).toMatchObject({ turn: "ai", run: 4 });
    expect(await f.claim(9602, 4, "session-9602-4")).toMatchObject({ claimed: true });
  });

  it("前の決まりの時代に終わった Issue（台帳の表 issues にだけ回があり、起動の依頼・取った記録が無い）も、その回より上で起動する", async () => {
    const f = await Factory.create("live");
    // 前の決まりの回 1（影の間のリファインメント。起動の依頼は指揮に残っていない）。D1 の runs と、前の決まりの表 issues にだけある
    await env.DB.prepare(
      "INSERT INTO runs (repository, issue, run, job, end_kind) VALUES (?, 9701, 1, 'refine', 'superseded')",
    )
      .bind(FAKE_REPOSITORY)
      .run();
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS issues (issue INTEGER PRIMARY KEY, turn TEXT NOT NULL, deadline INTEGER,
          expired INTEGER NOT NULL, run INTEGER NOT NULL, claimed INTEGER NOT NULL, waiting_since INTEGER);
        INSERT INTO issues VALUES (9701, 'done', NULL, 0, 1, 0, NULL);
      `);
    });
    const token = await start(f, 9701, 2);
    openPull(f, 9701, SHA(9701));
    expect(await f.done(9701, 2, "pr-created", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9701)).toMatchObject({ phase: "review-wait" });
    // 前の回の行はそのまま、今回の回は新しい行に、起動と終わりが入る
    expect(
      await rows("SELECT run, job, end_kind, outcome FROM runs WHERE issue = 9701 ORDER BY run"),
    ).toEqual([
      { run: 1, job: "refine", end_kind: "superseded", outcome: null },
      { run: 2, job: "implement", end_kind: "done", outcome: "pr-created" },
    ]);
  });

  it("前の決まりの表 issues が無い指揮（新しく作った指揮）でも、回の番号の下限を決められる", async () => {
    const f = await Factory.create("live");
    await label(f, 9702, GO);
    await f.settle();
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", run: 1 });
  });
});

describe("係の回の後の status:in-progress（Issue #147）を plan で流す", () => {
  it("係の PR がマージされ、Issue が開いたまま → 人待ち pr-merged で status:ready と status:in-progress を 1 度だけ外し、起動しない。人が解いて合図を付け直したら新しいまとまり", async () => {
    const f = await Factory.create("live");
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
    // まず人待ち pr-merged で知らせる（Issue #310）
    expect(await f.planOf(9501)).toMatchObject({ phase: "human-wait", wait: "pr-merged" });
    expect(f.github.labelsOf(9501).toSorted(), "implement:auto は人の入力なので残す").toEqual([
      "implement:auto",
      "needs:help",
    ]);
    // ラベルの書き込みは 1 度（needs:help を付け、status:ready と status:in-progress を外す）
    expect(await labelActions()).toBe(before + 1);
    const written = labelWrites(f, 9501).length;
    // その後の見直しでも、書かない・起動しない
    await poke(f, 9501);
    await f.cron();
    await f.settle();
    expect(await labelActions()).toBe(before + 1);
    expect(labelWrites(f, 9501)).toHaveLength(written);
    expect(f.fire.fired, "起動は最初の実装の 1 回だけ").toBe(1);
    // 人が needs:help を外した → 解いて、仕事のまとまりを終える（出し直さない・起動しない）
    await label(f, 9501, ["implement:auto"]);
    await f.settle();
    expect(await f.planOf(9501)).toMatchObject({ phase: "human-driven" });
    expect(f.fire.fired).toBe(1);
    // 人が着手の合図を付け直した → 新しいまとまりとして実装を起動する
    await label(f, 9501, GO);
    await f.settle();
    expect(await f.planOf(9501)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
    expect(f.fire.fired).toBe(2);
  });

  it("台帳に回の無い Issue に、人が status:in-progress を付けた → 人が進めている。ラベルを書かない", async () => {
    const f = await Factory.create("live");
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
    const f = await Factory.create("live");
    await approvable(f, 9601);
    const pull = pullOf(f, 9601);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    await poke(f, 9601);
    // 見直し（人待ち pr-merged。status:ready と status:in-progress を外す）→ ラベルの写しを書き終える、まで流す
    await f.settle();
    expect(await f.planOf(9601)).toMatchObject({ phase: "human-wait", wait: "pr-merged" });
    // 人が needs:help を外した → 見直し（解いて、まとまりを閉じる）まで流す（Issue #310）
    await label(f, 9601, ["implement:auto"]);
    await f.advance(PLAN_COALESCE_MS);
    await f.pump();
    expect(f.github.labelsOf(9601)).toEqual(["implement:auto"]);
    expect(await f.planOf(9601)).toMatchObject({ phase: "human-driven" });
    // 解いてまとまりを閉じた後に、人が status:ready を付け直した
    await label(f, 9601, GO);
    await f.settle();
    expect(f.github.labelsOf(9601), "付け直した status:ready を外さない").toContain("status:ready");
    expect(await f.planOf(9601)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
    expect(f.fire.fired).toBe(2);
  });

  it("2: レビュー待ちの PR に届くチェックの終わりのうち、見直しが読まないもの（Pullfrog の実行・ほかの App）では GitHub を読まない", async () => {
    const f = await Factory.create("live");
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
    // 両方が通った PR の見直しは、土台との衝突を PR 1 つの答えで読む 1 回（Issue #237）と、開き直した時刻を PR の出来事で
    // 読む 1 回（Issue #225）が足される（1 回に 6 回読む）
    expect((await reads(9602)) - before, "読むチェックの 2 回だけ見直す（1 回に 6 回読む）").toBe(
      12,
    );
    expect(await f.planOf(9602)).toMatchObject({ phase: "approve-wait" });
  });

  it("3: 係の回の後に Issue を閉じた → implement:auto も外す。開き直しても、合図を付け直すまで起動しない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9603);
    f.github.close(9603);
    await poke(f, 9603);
    await f.settle();
    expect(await f.planOf(9603)).toMatchObject({ phase: "done" });
    expect(f.github.labelsOf(9603)).toEqual([]);
    expect(f.fire.fired).toBe(1);
  });
});

describe("土台と衝突した係の PR（Issue #237）を plan で流す", () => {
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

  it("人が進めている PR（係の回が無い）が衝突しても、起動しない・人待ちにしない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9703, new Set(["status:ready"]));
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

describe("閉じて開き直した係の PR（Issue #225）を plan で流す", () => {
  /** 見直しで GitHub を読んだ回数（見直しの記録 plan_shadow の api_calls の和） */
  const reads = (issue: number) =>
    count(
      "SELECT COALESCE(SUM(api_calls), 0) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'",
      issue,
    );
  const eventReads = (f: Factory, pr: number) =>
    f.github.calls.filter((c) => c.method === "GET" && c.path.endsWith(`/issues/${pr}/events`));

  /** 試験の指揮を作り、DM の知らせを箱に入れる */
  async function director() {
    const f = await Factory.create("live");
    const box = { notices: [] as DmNotice[] };
    await runInDurableObject(f.stub, (instance: Director) => {
      (instance as unknown as { notify: (n: DmNotice[]) => Promise<void> }).notify = async (n) => {
        box.notices.push(...n);
      };
    });
    return { f, box };
  }

  /** PR を閉じて（係は人待ち pr-closed）、開き直す（出来事に reopened を積む） */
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

  it("チェックが通った PR を開き直した → 人待ち reopened（needs:help）。Slack の DM は reason: reopened。頭が替わると Approve 待ちに戻る", async () => {
    const { f, box } = await director();
    await approvable(f, 9801);
    await closeAndReopen(f, 9801);
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(f.github.labelsOf(9801)).toContain("needs:help");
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
    expect(f.github.labelsOf(9801)).toContain("needs:help");
    checks(f, SHA(9801), "success");
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "human-wait", wait: "reopened" });
    expect(f.github.labelsOf(9801)).toContain("needs:help");
    expect(box.notices).toHaveLength(2);

    // 人が土台を取り込んだ（新しい頭の commit）→ 係が解く。新しい頭で通れば Approve 待ち
    const pull = pullOf(f, 9801);
    if (pull) pull.sha = SHA(98012);
    checks(f, SHA(98012), "success");
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9801)).not.toContain("needs:help");
    expect(fires(f, 9801)).toHaveLength(1);
  });

  it("人が needs:help を外しても解け、同じ頭では出し直さない（Approve 待ち）", async () => {
    const { f, box } = await director();
    await approvable(f, 9802);
    await closeAndReopen(f, 9802);
    await poke(f, 9802);
    await f.settle();
    expect(await f.planOf(9802)).toMatchObject({ wait: "reopened" });
    f.github.labels.get(9802)?.delete("needs:help");
    await poke(f, 9802);
    await f.settle();
    expect(await f.planOf(9802)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9802)).not.toContain("needs:help");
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
