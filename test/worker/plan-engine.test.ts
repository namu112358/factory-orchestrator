/**
 * オーケストレーターの決め方（今の姿を読んで決める形）の流れ。受け口からオーケストレーター・キュー・
 * /claim・/done・偽の GitHub まで通す。確かめるのは、起動の回数・GitHub への書き込み・台帳（plan の答え）。
 * 場面の記号は Issue #133 の表（R1〜R8・S1・S2・S5・P1〜P3・B3・E1・E2・T1・T2）と、PR #134 のレビューで足した場面。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { READ_RETRY_MS } from "../../src/director/plan.ts";
import { FLOW } from "../../src/flow/core/flow.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import {
  AI_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
} from "../../src/flow/core/rules.ts";
import {
  clearRecords,
  count,
  Factory,
  HOUR,
  issueLabel,
  MIN,
  PLAN_COALESCE_MS,
  rows,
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
    expect(f.github.labelsOf(9001)).toContain("state:working");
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
      "自動で付けるラベルと人の入力（next:implement）を外した（Issue #155）",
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
    expect(f.fire.calls).toHaveLength(before.fires);
    expect(f.github.writes).toHaveLength(before.writes);
    expect(await count("SELECT COUNT(*) AS n FROM director_actions WHERE issue = 9003")).toBe(
      before.actions,
    );
  });
});

describe("PR #134 のレビューで足した場面を plan で流す", () => {
  it("動いている回を人が止めた → 止めたで終え、期限切れにしない。人が解いたら、関門を通る実装の待ち", async () => {
    const f = await Factory.create("live");
    await start(f, 9161);
    f.github.addLabel(9161, "state:needs-help");
    await poke(f, 9161);
    await f.settle();
    expect(await f.planOf(9161)).toMatchObject({ phase: "human-wait", wait: "human", run: null });
    await f.advance(40 * MIN);
    await f.settle();
    expect(await f.planOf(9161)).toMatchObject({ phase: "human-wait", wait: "human" });
    f.github.removeLabel(9161, "state:needs-help");
    await poke(f, 9161);
    await f.settle();
    expect(await f.planOf(9161)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
    expect(f.github.labelsOf(9161)).not.toContain("state:needs-help");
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
    expect(f.github.labelsOf(9162)).toContain("state:needs-help");
  });

  it("リファインメント: next:refine → 起動 → refined → next:implement を 1 度だけ書き、実装へ進む（人の番にしない。Issue #353）", async () => {
    const f = await Factory.create("live");
    await label(f, 9163, ["next:refine"]);
    await f.settle();
    const claim = await f.claim(9163, 1, "session-refine");
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    expect(f.github.labelsOf(9163), "next:refine を外した").toEqual(["state:working"]);
    expect(await f.done(9163, 1, "refined", claim.token as string)).toBe(200);
    await f.settle();
    // 整えの回が決めた進め方（next:implement）を書き、同じ見直しで実装を起動する
    expect(f.github.labelsOf(9163)).toEqual(expect.arrayContaining(["next:implement"]));
    expect(await f.planOf(9163)).toMatchObject({ turn: "ai", run: 2 });
    expect(f.fire.fired).toBe(2);
    // 人待ちに入らず、足りないものも知らせない
    const planned = (
      await rows<{ actions: string }>(
        "SELECT actions FROM plan_shadow WHERE issue = 9163 AND engine = 'plan' ORDER BY at",
      )
    ).flatMap((r) =>
      (JSON.parse(r.actions) as { type: string }[]).filter(
        (a) => a.type === "tell" || a.type === "wait",
      ),
    );
    expect(planned).toEqual([]);
    // 書き終えた後に人が next:implement を外しても、付け直さない（1 度だけ）
    const writes = labelWrites(f, 9163).length;
    f.github.removeLabel(9163, "next:implement");
    await poke(f, 9163);
    await f.settle();
    expect(f.github.labelsOf(9163)).not.toContain("next:implement");
    expect(
      labelWrites(f, 9163)
        .slice(writes)
        .some((w) => JSON.stringify(w).includes("next:implement")),
    ).toBe(false);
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
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1", WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "1" };
    await label(f, 9173, GO);
    await f.settle();
    await label(f, 9174, GO);
    await f.settle();
    expect(await f.planOf(9173)).toMatchObject({ turn: "ai", slot: "implement" });
    expect(await f.planOf(9174)).toMatchObject({ turn: "waiting", slot: "implement" });
    expect(f.fire.fired).toBe(1);
    // 実装の枠が埋まっていても、リファインメントの待ちは起動する
    await label(f, 9175, ["next:refine"]);
    await f.settle();
    expect(await f.planOf(9175)).toMatchObject({ turn: "ai", slot: "refine-priority" });
    expect(f.fire.fired).toBe(2);
    // リファインメントの枠も埋まったので、次のリファインメントは待つ
    await label(f, 9176, ["next:refine"]);
    await f.settle();
    expect(await f.planOf(9176)).toMatchObject({
      phase: "refine-wait",
      turn: "waiting",
      slot: "refine-priority",
    });
    expect(f.fire.fired).toBe(2);
    // 見直しの記録では、状態の名前と待ちの仕事で分かる（turn・work の列は書かない）
    const reviews = await rows<{ phase: string; job: string; turn: null; work: null }>(
      "SELECT phase, job, turn, work FROM plan_shadow WHERE issue = 9176 AND engine = 'plan' ORDER BY at DESC LIMIT 1",
    );
    expect(reviews).toEqual([{ phase: "refine-wait", job: "refine", turn: null, work: null }]);
    // リファインメントの枠が空いたら、リファインメントの待ちが起動する（実装の待ちは、まだ待つ）
    f.github.close(9175);
    await poke(f, 9175);
    await f.settle();
    expect(await f.planOf(9176)).toMatchObject({ turn: "ai", slot: "refine-priority" });
    expect(await f.planOf(9174)).toMatchObject({ turn: "waiting", slot: "implement" });
    expect(f.fire.fired).toBe(3);
  });

  it("関門: リファインメントが refined で終わり、同じ見直しで実装に移ったら、リファインメントの待ちを見直して起動する（Issue #204）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "1" };
    await label(f, 9177, ["next:refine", ...GO]);
    await f.settle();
    await label(f, 9178, ["next:refine"]);
    await f.settle();
    expect(await f.planOf(9178)).toMatchObject({ turn: "waiting", slot: "refine-priority" });
    const claim = await f.claim(9177, 1, "session-9177");
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    expect(await f.done(9177, 1, "refined", claim.token as string)).toBe(200);
    await f.settle();
    // 9177 は作業中のまま（リファインメント → 実装）。リファインメントの枠は空いたので、9178 を起動する
    expect(await f.planOf(9177)).toMatchObject({ turn: "ai", slot: "implement" });
    expect(await f.planOf(9178)).toMatchObject({ turn: "ai", slot: "refine-priority" });
    expect(f.fire.fired).toBe(3);
  });
});

describe("前提の Issue（Issue #762）", () => {
  it("前提の Issue が開いている間は起動せず、/state に開いている前提の数が出る。閉じた後の見直しで起動する（Issue #762）", async () => {
    const f = await Factory.create("live");
    f.github.blockedBy.set(9173, 1);
    await label(f, 9173, GO);
    await f.settle();
    expect(await f.planOf(9173)).toMatchObject({
      phase: "implement-wait",
      job: null,
      run: null,
      turn: "human",
      slot: null,
      blockedBy: 1,
    });
    expect(f.fire.fired).toBe(0);
    f.github.blockedBy.set(9173, 0);
    await poke(f, 9173);
    await f.settle();
    expect(await f.planOf(9173)).toMatchObject({ run: 1, turn: "ai", blockedBy: 0 });
    expect(f.fire.fired).toBe(1);
  });
});

describe("実装しない種類", () => {
  const excluded = FLOW.triage.filter((t) => t.kind === "exclude").map((t) => t.name);

  it("next:refine・next:implement が付いても、実装しない種類には起動せず、/state に止めた理由が出る", async () => {
    const f = await Factory.create("live");
    let issue = 9180;
    for (const name of excluded) {
      for (const signal of [["next:refine"], GO]) {
        issue += 1;
        await label(f, issue, [...signal, name]);
        await f.settle();
        expect(await f.planOf(issue), `${name} ${signal.join(",")}`).toMatchObject({
          job: null,
          run: null,
          turn: "human",
          slot: null,
          excluded: true,
        });
      }
    }
    expect(f.fire.fired).toBe(0);
  });

  it("ほかの種類は今までどおり起動する。種類のラベルを外せば起動する", async () => {
    const f = await Factory.create("live");
    await label(f, 9190, ["next:refine", "priority:p1"]);
    await label(f, 9191, [...GO, excluded[0]!]);
    await f.settle();
    expect(await f.planOf(9190)).toMatchObject({ run: 1, turn: "ai", excluded: false });
    expect(await f.planOf(9191)).toMatchObject({ run: null, excluded: true });
    await label(f, 9191, GO);
    await f.settle();
    expect(await f.planOf(9191)).toMatchObject({ run: 1, turn: "ai", excluded: false });
    expect(f.fire.fired).toBe(2);
  });
});

describe("壊す試験を plan で流す", () => {
  it("同じ Webhook が 3 回届いても、起動は 1 回", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9201, new Set(GO));
    const w = issueLabel(9201, "next:implement", f.now);
    await Promise.all([1, 2, 3].map(() => f.webhook(w, "plan-same")));
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("出来事が遅れて届く（見直しの後に古い合図）: 今の姿は変わらないので、何もしない", async () => {
    const f = await Factory.create("live");
    await start(f, 9202);
    const writes = f.github.writes.length;
    await f.webhook(issueLabel(9202, "next:implement", f.now - HOUR));
    await f.settle();
    expect(f.github.writes).toHaveLength(writes);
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
    f.github.fetch = (input, init) =>
      promiseOf(() => {
        vi.setSystemTime(Date.now() + 7);
        return fetchGithub(input, init);
      });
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
});

describe("壊す試験を plan で流す", () => {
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
    expect(f.github.labelsOf(9205)).toContain("state:needs-answer");
    f.github.removeLabel(9205, "state:needs-answer");
    await poke(f, 9205);
    await f.settle();
    expect(await f.planOf(9205)).toMatchObject({ turn: "ai", run: 2 });
  });

  it("オーケストレーターが途中で作り直されても、台帳と見直しの待ちが残り、続きから進む", async () => {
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

  it("起動が失敗し続ける → 起動の失敗で人待ち（state:needs-help）", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "not-found";
    await label(f, 9207, GO);
    await f.settle();
    expect(await f.planOf(9207)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(9207)).toContain("state:needs-help");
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

describe("配り直し（Issue #154。前の決まりと影を消した版を配る）", () => {
  it("前の決まりの表が残ったオーケストレーターでも、動いている回はそのまま生存を送り、/done を受けて続きが進む", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9601);
    // 配る前の版が作っていた表（前の決まりの台帳・切り替えの控え）が残っているオーケストレーターを、作り直す（配り直しと同じ）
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
    // 前の決まりの回 1（影の間のリファインメント。起動の依頼はオーケストレーターに残っていない）。D1 の runs と、前の決まりの表 issues にだけある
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

  it("前の決まりの表 issues が無いオーケストレーター（新しく作ったオーケストレーター）でも、回の番号の下限を決められる", async () => {
    const f = await Factory.create("live");
    await label(f, 9702, GO);
    await f.settle();
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", run: 1 });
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

  it("1: マージの後に next:implement を外し終えた後で、人が付け直した next:implement は外さず、新しいまとまりとして起動する", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9601);
    const pull = pullOf(f, 9601);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    await poke(f, 9601);
    // 見直し（人待ち pr-merged。next:implement と state:working を外す）→ ラベルの写しを書き終える、まで流す
    await f.settle();
    expect(await f.planOf(9601)).toMatchObject({ phase: "human-wait", wait: "pr-merged" });
    // 人が state:needs-help を外した → 見直し（解いて、まとまりを閉じる）まで流す
    await label(f, 9601, []);
    await f.advance(PLAN_COALESCE_MS);
    await f.pump();
    expect(f.github.labelsOf(9601)).toEqual([]);
    expect(await f.planOf(9601)).toMatchObject({ phase: "human-driven" });
    // 解いてまとまりを閉じた後に、人が next:implement を付け直した
    await label(f, 9601, GO);
    await f.settle();
    expect(f.github.labelsOf(9601), "付け直した next:implement を外さない").toContain(
      "next:implement",
    );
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
    // 見直しが読むチェック（CI のまとめ・Pullfrog の合否）では見直す
    checks(f, sha, "success");
    await f.webhook(checkDone(9602, sha, "check", "github-actions"));
    await f.settle();
    await f.webhook(checkDone(9602, sha, PULLFROG_CHECK_NAME, PULLFROG_APP_SLUG));
    await f.settle();
    // 両方が通った PR の見直しは、土台との衝突を PR 1 つの答えで読む 1 回と、開き直した時刻を PR の出来事で
    // 読む 1 回が足される（1 回に 6 回読む）
    expect((await reads(9602)) - before, "読むチェックの 2 回だけ見直す（1 回に 6 回読む）").toBe(
      12,
    );
    expect(await f.planOf(9602)).toMatchObject({ phase: "approve-wait" });
  });

  it("3: AI の回の後に Issue を閉じた → next:implement も外す。開き直しても、合図を付け直すまで起動しない", async () => {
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
