/**
 * オーケストレーターの決め方の流れ（場面の表と、その後に足した場面）。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AI_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
} from "../../src/flow/core/rules.ts";
import { clearRecords, Factory, HOUR, MIN, pullRepos, rows } from "./support/factory.ts";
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

describe("場面の表（Issue #133）を plan で流す", () => {
  it("R1: チェックの取り消しで人待ち → 人が流し直して両方が通った → Approve 待ち。state:needs-help を外し、Ready を頼む", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9101);
    checks(f, SHA(9101), "cancelled", "pending");
    await poke(f, 9101);
    await f.settle();
    expect(await f.planOf(9101)).toMatchObject({ phase: "human-wait", wait: "check-halted" });
    expect(f.github.labelsOf(9101)).toContain("state:needs-help");

    checks(f, SHA(9101), "success");
    await poke(f, 9101);
    await f.settle();
    expect(await f.planOf(9101)).toMatchObject({ phase: "approve-wait", wait: null });
    expect(f.github.labelsOf(9101)).not.toContain("state:needs-help");
    expect(pullOf(f, 9101)?.draft).toBe(false);
    expect(f.fire.fired).toBe(1);
  });

  it("R2: Routine の失敗で人待ち → 人が手で直して両方が通った → Approve 待ち", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9102);
    expect(await f.done(9102, 1, "failed", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9102)).toMatchObject({ phase: "human-wait", wait: "routine-failed" });
    expect(f.github.labelsOf(9102)).toContain("state:needs-help");

    openPull(f, 9102, SHA(2), false);
    checks(f, SHA(2), "success");
    await poke(f, 9102);
    await f.settle();
    expect(await f.planOf(9102)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9102)).not.toContain("state:needs-help");
    expect(f.fire.fired).toBe(1);
  });

  it("R3: PR が通っているのに、人が state:needs-help を付けて外した → Approve 待ち。起動しない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9103);
    f.github.addLabel(9103, "state:needs-help");
    await poke(f, 9103);
    await f.settle();
    expect(await f.planOf(9103)).toMatchObject({ phase: "human-wait", wait: "human" });
    f.github.removeLabel(9103, "state:needs-help");
    await poke(f, 9103);
    await f.settle();
    expect(await f.planOf(9103)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9103)).not.toContain("state:needs-help");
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

  it("R5: AI が作った PR がマージされずに閉じた → 人待ち → 人が PR を開き直した → レビュー待ち", async () => {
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
    expect(f.github.labelsOf(9105)).not.toContain("state:needs-help");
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
    expect(f.github.labelsOf(9106)).not.toContain("next:implement");

    await f.advance(MIN);
    f.github.closed.delete(9106);
    await poke(f, 9106);
    await f.settle();
    expect(await f.planOf(9106), "マージ済みの PR だけを見て終わりに戻さない").toMatchObject({
      phase: "human-driven",
    });
    expect(f.fire.fired).toBe(1);
    // 閉じたときに next:implement も外したので、人は着手の合図を付け直す
    expect(f.github.labelsOf(9106)).toEqual([]);
    f.github.addLabel(9106, "next:implement");
    await poke(f, 9106);
    await f.settle();
    expect(await f.planOf(9106)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
  });
});

describe("場面の表（Issue #133）を plan で流す", () => {
  it("R7: state:needs-answer を外したが next:implement が無い → 人待ち（足りないもの）。知らせは 1 回", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9107);
    expect(await f.done(9107, 1, "blocked", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9107)).toMatchObject({ phase: "human-wait", wait: "answer" });
    expect(f.github.labelsOf(9107)).toContain("state:needs-answer");

    f.github.labels.set(9107, new Set());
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

  it("R8: 実装中に人が next:human を付けた → 人が進めている。回を降ろし、失敗が来ても起動しない", async () => {
    const f = await Factory.create("live");
    await start(f, 9108);
    expect(await owner(f, "session-9108-1")).toBe("current");
    f.github.addLabel(9108, "next:human");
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

  it("R8: レビュー待ちに人が state:needs-help を付けた → 人待ち（人が止めた）。失敗が来ても起動しない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9118);
    f.github.addLabel(9118, "state:needs-help");
    checks(f, SHA(9118), "failure");
    await poke(f, 9118);
    await f.settle();
    expect(await f.planOf(9118)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(f.fire.fired).toBe(1);
  });
});

describe("場面の表（Issue #133）を plan で流す", () => {
  it("S1: Approve 待ち → Ready の失敗で人待ち → 人がラベルを外す → Approve 待ち。直しを起動しない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9111);
    f.github.graphqlErrors = [{ type: "FORBIDDEN", message: "no" }];
    checks(f, SHA(9111), "success");
    await poke(f, 9111);
    await f.settle();
    expect(await f.planOf(9111)).toMatchObject({ phase: "human-wait", wait: "ready-failed" });
    expect(f.github.labelsOf(9111)).toContain("state:needs-help");

    f.github.graphqlErrors = null;
    f.github.removeLabel(9111, "state:needs-help");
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
    f.github.addLabel(9112, "state:needs-help");
    await poke(f, 9112);
    await f.settle();
    expect(await f.planOf(9112)).toMatchObject({ phase: "human-wait", wait: "human" });
    f.github.removeLabel(9112, "state:needs-help");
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
    expect(f.github.labelsOf(9115)).not.toContain("state:needs-help");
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

  it("B3: AI の回が無いのに、Issue のブランチに PR が開いた → 人が進めている。起動しない", async () => {
    const f = await Factory.create("live");
    openPull(f, 9131, SHA(31));
    checks(f, SHA(31), "failure");
    await label(f, 9131, GO);
    await f.settle();
    expect(await f.planOf(9131)).toMatchObject({ phase: "human-driven" });
    expect(f.fire.fired).toBe(0);
    expect(f.github.writes).toEqual([]);
  });
});

describe("場面の表（Issue #133）を plan で流す", () => {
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
    expect(f.github.labelsOf(9141)).toContain("state:needs-help");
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

  it("T1・T2: ステータス（PLAN_WRITE_STATUS=true）。担当者で Todo になっても起動しない。オーケストレーターが書いた後の status_changed では何もしない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { PLAN_WRITE_STATUS: "true" };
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

describe("親のレビュー（PR #137）で足した場面を plan で流す", () => {
  it("Routine が state:needs-answer を付けてから /done blocked（同じ見直しにまとまる）: 答え待ち。人が 1 回外せば進む", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9401);
    f.github.addLabel(9401, "state:needs-answer");
    await poke(f, 9401);
    expect(await f.done(9401, 1, "blocked", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(9401)).toMatchObject({ phase: "human-wait", wait: "answer" });
    f.github.removeLabel(9401, "state:needs-answer");
    await poke(f, 9401);
    await f.settle();
    expect(await f.planOf(9401)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.github.labelsOf(9401)).not.toContain("state:needs-answer");
  });

  it("/done blocked が先（オーケストレーターが state:needs-answer を書いた後に Routine も付けた）: 人が 1 回外せば進む", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9402);
    expect(await f.done(9402, 1, "blocked", token)).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(9402)).toContain("state:needs-answer");
    f.github.addLabel(9402, "state:needs-answer");
    await poke(f, 9402);
    await f.settle();
    f.github.removeLabel(9402, "state:needs-answer");
    await poke(f, 9402);
    await f.settle();
    expect(await f.planOf(9402)).toMatchObject({ turn: "ai", run: 2 });
  });

  it("Routine が state:needs-answer を付け、/done の前に見直した: 人が止めたとして回を降ろす。人が 1 回外せば進む", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9403);
    f.github.addLabel(9403, "state:needs-answer");
    await poke(f, 9403);
    await f.settle();
    expect(await f.planOf(9403)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(await f.done(9403, 1, "blocked", token), "止めた回の終わりは受けない").toBe(409);
    f.github.removeLabel(9403, "state:needs-answer");
    await poke(f, 9403);
    await f.settle();
    expect(await f.planOf(9403)).toMatchObject({ turn: "ai", run: 2 });
  });

  it("オーケストレーターが人待ちを解いて state:needs-help を外す写しを出した後、流れる前に人も外した: 後で人が付けた state:needs-help を外さない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9404);
    checks(f, SHA(9404), "cancelled", "pending");
    await poke(f, 9404);
    await f.settle();
    expect(f.github.labelsOf(9404)).toContain("state:needs-help");
    // 原因が消えて解く（state:needs-help を外す写しを積む）。写しが流れる前に、人も外す
    checks(f, SHA(9404), "success");
    await poke(f, 9404);
    await f.advance(5_000);
    f.github.removeLabel(9404, "state:needs-help");
    await poke(f, 9404);
    await f.settle();
    expect(await f.planOf(9404)).toMatchObject({ phase: "approve-wait" });
    // 後で人が state:needs-help を付ける
    f.github.addLabel(9404, "state:needs-help");
    await poke(f, 9404);
    await f.settle();
    expect(await f.planOf(9404)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(f.github.labelsOf(9404)).toContain("state:needs-help");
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
});

describe("親のレビュー（PR #137）で足した場面を plan で流す", () => {
  it("ラベルの写しが失われた: 書き終えないまま時間が過ぎたら、次の見直しで出し直す", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9407);
    expect(await f.done(9407, 1, "blocked", token)).toBe(200);
    await f.advance(5_000);
    expect(f.syncQueue.length).toBeGreaterThan(0);
    f.syncQueue.splice(0);
    await poke(f, 9407);
    await f.settle();
    expect(f.github.labelsOf(9407), "まだ送り直さない").not.toContain("state:needs-answer");
    await f.advance(10 * MIN);
    await poke(f, 9407);
    await f.settle();
    expect(f.github.labelsOf(9407)).toContain("state:needs-answer");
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
});

describe("親のレビュー（PR #137）で足した場面を plan で流す", () => {
  it("理由のラベルを書く写しが流れる前に原因が消えた: 後から付いたラベルは消し残しとして外す（人が止めたと読まない）", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9412);
    checks(f, SHA(9412), "cancelled", "pending");
    await poke(f, 9412);
    await f.advance(5_000);
    expect(await f.planOf(9412)).toMatchObject({ phase: "human-wait", wait: "check-halted" });
    // state:needs-help を書く写しが流れる前に、チェックが通った
    checks(f, SHA(9412), "success");
    await poke(f, 9412);
    await f.advance(5_000);
    expect(await f.planOf(9412)).toMatchObject({ phase: "approve-wait" });
    // 写しが流れて state:needs-help が付く → 消し残しとして外す
    await f.settle();
    expect(await f.planOf(9412)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9412)).not.toContain("state:needs-help");
  });

  it("PR を開いて /done の前の実装の回を人が止めた: その回も降ろす（/owner は stale・/done は受けない）", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9413);
    openPull(f, 9413, SHA(413));
    await poke(f, 9413);
    await f.settle();
    expect(await f.planOf(9413)).toMatchObject({ phase: "review-wait" });
    f.github.addLabel(9413, "state:needs-help");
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
