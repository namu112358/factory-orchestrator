/**
 * 整える仕事（Issue #50）を、受け口から指揮・キュー・/claim・/done・毎時の突き合わせまで、端から端まで流す。
 * 外は偽の /fire と偽の GitHub だけ（test/worker/support/factory.ts）。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AI_DEADLINE_MS, REFINE_LABEL } from "../../src/core/rules.ts";
import { DIRECTOR_NAME } from "../../src/director.ts";
import { handleDone } from "../../src/routine.ts";
import { clearRecords, Factory, issueLabel, MIN, rows, T0 } from "./support/factory.ts";
import { toStored } from "../../src/core/phase.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const transitions = (issue: number) =>
  rows<{ from_turn: string; to_turn: string; reason: string; run: number; work: string | null }>(
    "SELECT from_turn, to_turn, reason, run, work FROM turn_transitions WHERE issue = ? ORDER BY rowid",
    issue,
  );

/** Issue を開いた出来事（ラベル付き）。題・本文は入れない */
const openedWith = (issue: number, labels: string[], at: number) => ({
  event: "issues",
  payload: {
    action: "opened",
    issue: {
      number: issue,
      updated_at: new Date(at).toISOString(),
      labels: labels.map((name) => ({ name })),
    },
    sender: { login: "someone" },
  },
});

/** refine:auto で整えの待ちに入れ、関門を通して、整えの回 1 を取る */
async function refining(f: Factory, issue: number): Promise<string> {
  f.github.addLabel(issue, REFINE_LABEL);
  expect((await f.webhook(issueLabel(issue, REFINE_LABEL, f.now))).status).toBe(200);
  await f.pump();
  const claimed = await f.claim(issue, 1);
  expect(claimed).toMatchObject({ claimed: true, job: "refine" });
  await f.pump();
  return claimed.token as string;
}

describe("refine:auto から実装まで", () => {
  it("整えの待ち → 整えの回 → refined → status:ready を写し、実装の回 2 を起動する → pr-created で外の番", async () => {
    const f = await Factory.create("live");
    f.github.addLabel(5001, REFINE_LABEL);
    await f.webhook(issueLabel(5001, REFINE_LABEL, T0));
    expect(await f.stateOf(5001)).toMatchObject({ turn: "ai", run: 1, work: "refine" });
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 5001, run: 1, job: "refine" }]);

    await f.pump();
    expect(f.fire.calls, "偽の /fire を 1 回呼んだ").toHaveLength(1);
    const refine = await f.claim(5001, 1, "session-refine");
    expect(refine).toMatchObject({ claimed: true, job: "refine" });
    await f.pump();
    expect(f.github.labelsOf(5001), "回を取ったら refine を外す（#66）").toEqual([
      "status:in-progress",
    ]);

    // 整えの Routine が、生存を知らせながら作業する
    await f.advanceWorking(f.now + 20 * MIN, [[5001, 1]]);
    expect(await f.done(5001, 1, "refined", refine.token as string)).toBe(200);
    // 整えの枠が空いたので、関門がすぐに実装の回 2 を通す
    expect(await f.stateOf(5001)).toMatchObject({
      turn: "ai",
      run: 2,
      work: "implement",
      claimed: false,
    });
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 5001, run: 2, job: "implement" }]);
    await f.pump();
    expect(f.github.labelsOf(5001), "status:ready と implement:auto を写した").toEqual([
      "implement:auto",
      "status:ready",
    ]);

    // 写した status:ready の Webhook が戻ってきても、何も変わらない
    const echo = await f.webhook(issueLabel(5001, "status:ready", f.now));
    expect(echo.status).toBe(200);
    expect(await f.stateOf(5001)).toMatchObject({ turn: "ai", run: 2, work: "implement" });

    const implement = await f.claim(5001, 2, "session-implement");
    expect(implement).toMatchObject({ claimed: true, job: "implement" });
    expect(await f.done(5001, 2, "pr-created", implement.token as string)).toBe(200);
    expect(await f.stateOf(5001)).toMatchObject({ turn: "outside", run: 2 });

    expect(await transitions(5001)).toEqual([
      { from_turn: "human", to_turn: "waiting", reason: "refine", run: 0, work: "refine" },
      { from_turn: "waiting", to_turn: "ai", reason: "gate", run: 1, work: "refine" },
      { from_turn: "ai", to_turn: "waiting", reason: "done:refined", run: 1, work: "implement" },
      { from_turn: "waiting", to_turn: "ai", reason: "gate", run: 2, work: "implement" },
      { from_turn: "ai", to_turn: "outside", reason: "done:pr-created", run: 2, work: "implement" },
    ]);
    expect(
      await rows("SELECT run, job, claimed FROM routine_claims WHERE issue = 5001 ORDER BY run"),
    ).toEqual([
      { run: 1, job: "refine", claimed: 1 },
      { run: 2, job: "implement", claimed: 1 },
    ]);
    expect(
      await rows("SELECT run, outcome, result FROM routine_dones WHERE issue = 5001 ORDER BY run"),
    ).toEqual([
      { run: 1, outcome: "refined", result: "accepted" },
      { run: 2, outcome: "pr-created", result: "accepted" },
    ]);
    expect(
      await rows(
        "SELECT run, job FROM director_actions WHERE issue = 5001 AND type = 'fire' ORDER BY run",
      ),
    ).toEqual([
      { run: 1, job: "refine" },
      { run: 2, job: "implement" },
    ]);
  });

  it("refine:auto を付けて開いた Issue も、整えの待ちに入る（ラベルの出来事が続いて届いても 1 回だけ）", async () => {
    const f = await Factory.create("live");
    await f.webhook(openedWith(5002, ["type:feature", REFINE_LABEL], T0));
    await f.webhook(issueLabel(5002, REFINE_LABEL, T0));
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 5002, run: 1, job: "refine" }]);
    expect((await transitions(5002)).map((t) => t.reason)).toEqual(["refine", "gate"]);
  });
});

describe("整えの終わり方", () => {
  it("blocked: 人の番にし、needs:answer を写す。refine を付けて needs:answer を外すと、もう一度整える", async () => {
    const f = await Factory.create("live");
    const token = await refining(f, 5003);
    expect(await f.done(5003, 1, "blocked", token)).toBe(200);
    await f.pump();
    expect(await f.stateOf(5003)).toMatchObject({ turn: "human", work: "refine" });
    // refine は回を取ったときに外した（#66）
    expect(f.github.labelsOf(5003)).toEqual(["needs:answer"]);

    await f.advance(MIN);
    // needs:answer が残っている間は、refine を付けても待ちに入れない
    await f.webhook(issueLabel(5003, REFINE_LABEL, f.now, "labeled", ["needs:answer"]));
    expect(await f.stateOf(5003)).toMatchObject({ turn: "human", run: 1 });
    await f.webhook(issueLabel(5003, "needs:answer", f.now + 1000, "unlabeled", [REFINE_LABEL]));
    expect(await f.stateOf(5003)).toMatchObject({ turn: "ai", run: 2, work: "refine" });
  });

  it("整えの回の pr-created は 409 で受けず、終わり方を残さない（同じ合言葉で failed を受ける）", async () => {
    const f = await Factory.create("live");
    const token = await refining(f, 5004);
    const mismatch = await handleDone(
      new Request("https://worker.example/done", {
        method: "POST",
        headers: { "content-type": "application/json", "x-factory-done-token": token },
        body: JSON.stringify({ issue: 5004, run: 1, outcome: "pr-created" }),
      }),
      f.workerEnv(),
    );
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json(), "Routine が見分けられるよう、理由を本文に入れる").toMatchObject({
      reason: "mismatch",
    });
    expect(await f.stateOf(5004)).toMatchObject({ turn: "ai", claimed: true, work: "refine" });
    expect(await f.done(5004, 1, "failed", token)).toBe(200);
    expect(await f.stateOf(5004)).toMatchObject({ turn: "human" });
    expect(
      await rows("SELECT outcome, result FROM routine_dones WHERE issue = 5004 ORDER BY rowid"),
    ).toEqual([
      { outcome: "pr-created", result: "mismatch" },
      { outcome: "failed", result: "accepted" },
    ]);
  });

  it("期限切れで出し直した後の、古い回の refined は 409 で受け流す（取る・起動も古い回は受けない）", async () => {
    const f = await Factory.create("live");
    const token = await refining(f, 5005);
    f.fireQueue.length = 0;
    // 回を取った後に黙り、期限が切れて、整えの回 2 を出し直す
    await f.advance(AI_DEADLINE_MS + MIN);
    expect(await f.stateOf(5005)).toMatchObject({ turn: "ai", run: 2, work: "refine" });
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 5005, run: 2, job: "refine" }]);

    expect(await f.done(5005, 1, "refined", token), "古い回の refined").toBe(409);
    expect(await f.stateOf(5005)).toMatchObject({ turn: "ai", run: 2, work: "refine" });
    expect(await f.claim(5005, 1)).toEqual({ claimed: false, action: "exit" });
    expect(await rows("SELECT run, outcome, result FROM routine_dones WHERE issue = 5005")).toEqual(
      [{ run: 1, outcome: "refined", result: "stale" }],
    );
  });
});

describe("整えの途中の status:ready・refine:auto を外す", () => {
  it("起動を待つ整えの回に status:ready: 実装の回 2 に替え、前の整えの起動は呼ばない", async () => {
    const f = await Factory.create("live");
    f.github.addLabel(5006, REFINE_LABEL);
    await f.webhook(issueLabel(5006, REFINE_LABEL, T0));
    await f.webhook(issueLabel(5006, "status:ready", T0 + 1000));
    expect(await f.stateOf(5006)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
    await f.pump();
    expect(f.fire.calls, "呼んだのは実装の回 2 だけ").toHaveLength(1);
    expect(
      await rows("SELECT run, job, result FROM routine_fire_attempts WHERE issue = 5006"),
    ).toEqual([{ run: 2, job: "implement", result: "fired" }]);
  });

  it("整えの回を取った後の refine:auto を外す・status:ready は、その回を止めない", async () => {
    const f = await Factory.create("live");
    const token = await refining(f, 5007);
    await f.webhook(issueLabel(5007, REFINE_LABEL, f.now + 1000, "unlabeled"));
    await f.webhook(issueLabel(5007, "status:ready", f.now + 2000));
    expect(await f.stateOf(5007)).toMatchObject({ turn: "ai", run: 1, claimed: true });
    expect(await f.done(5007, 1, "refined", token)).toBe(200);
    expect(await f.stateOf(5007)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
  });
});

describe("毎時の突き合わせ", () => {
  it("refine:auto の Webhook を落としても、毎時の突き合わせで整えの待ちに入る", async () => {
    const f = await Factory.create("live");
    f.github.addLabel(5008, REFINE_LABEL);
    const result = await f.cron();
    expect(result.findings.map((x) => [x.issue, x.kind, x.reason])).toEqual([
      [5008, "fix", "refine"],
    ]);
    expect(await f.stateOf(5008)).toMatchObject({ turn: "ai", run: 1, work: "refine" });
  });

  it("影の間に整え終えた実装の待ちを、status:ready が無いことで人の番に戻さない", async () => {
    const f = await Factory.create("shadow");
    for (const issue of [5101, 5102]) {
      f.github.addLabel(issue, "status:ready");
      f.github.addLabel(issue, "implement:auto");
      await f.webhook(issueLabel(issue, "status:ready", T0));
    }
    f.github.addLabel(5009, REFINE_LABEL);
    await f.webhook(issueLabel(5009, REFINE_LABEL, T0 + 1000));
    const claimed = await f.claim(5009, 1);
    expect(claimed).toMatchObject({ claimed: true, job: "refine" });
    // 枠が埋まった後に待つ Issue。refined で空いた枠は、先に待ったこちらが使う
    f.github.addLabel(5103, "status:ready");
    f.github.addLabel(5103, "implement:auto");
    await f.webhook(issueLabel(5103, "status:ready", T0 + 2000));
    await f.advance(MIN);
    expect(await f.done(5009, 1, "refined", claimed.token as string)).toBe(200);
    expect(await f.stateOf(5103)).toMatchObject({ turn: "ai" });
    expect(await f.stateOf(5009)).toMatchObject({ turn: "waiting", work: "implement" });
    expect(f.github.labelsOf(5009), "影なので GitHub には写さない").toEqual([REFINE_LABEL]);

    const result = await f.cron();
    expect(result.findings.filter((x) => x.issue === 5009).map((x) => [x.kind, x.reason])).toEqual([
      ["record", "ready-unwritten"],
    ]);
    expect(await f.stateOf(5009)).toMatchObject({ turn: "waiting", work: "implement" });
  });
});

describe("前からある台帳の行", () => {
  it("次の仕事の列が無かった行は、実装として読み、今までどおり実装で起動する", async () => {
    const main = env.DIRECTOR.getByName(DIRECTOR_NAME);
    await runInDurableObject(main, (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO issues (issue, turn, deadline, expired, run, claimed, waiting_since)
         VALUES (5201, 'ai', ?, 0, 1, 0, NULL)`,
        Date.now() + 15 * 60_000,
      );
    });
    const found = (await main.snapshot()).find((x) => x.issue === 5201);
    const s = found && toStored(found);
    expect(s).toMatchObject({ turn: "ai", work: "implement" });
    // 後から足した列（着手した後に黙った回数・直しの回数・マージ待ちの印）も、既定の値で読む
    expect(s).toMatchObject({ stalled: 0, fixes: 0, passed: false });
  });
});

describe("前の形の台帳の行の読み替え（Issue #126）", () => {
  it("起動のときに、名前のある状態の無い行を、前の形の印から読み替えて書き直す", async () => {
    const main = env.DIRECTOR.getByName(DIRECTOR_NAME);
    const deadline = Date.now() + 15 * 60_000;
    await runInDurableObject(main, (instance, state) => {
      const legacy = [
        [5301, "ai", deadline, 1, 1, 0, 0],
        [5302, "outside", null, 1, 0, 1, 0],
        [5303, "human", null, 2, 0, 0, 1],
        [5304, "human", null, 3, 0, 0, 0],
      ];
      for (const row of legacy) {
        state.storage.sql.exec(
          `INSERT INTO issues (issue, turn, deadline, run, claimed, passed, expired_human, expired, phase, hold)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL)`,
          ...row,
        );
      }
      // 指揮を起こし直す（起動のときの読み替えを通す）
      const Director = instance.constructor as new (s: DurableObjectState, e: Env) => unknown;
      new Director(state, env);
      const rows = state.storage.sql
        .exec<{ issue: number; turn: string; phase: string; hold: string | null; claimed: number }>(
          "SELECT issue, turn, phase, hold, claimed FROM issues WHERE issue BETWEEN 5301 AND 5304 ORDER BY issue",
        )
        .toArray();
      expect(rows).toEqual([
        { issue: 5301, turn: "ai", phase: "working", hold: null, claimed: 1 },
        { issue: 5302, turn: "outside", phase: "approval", hold: null, claimed: 0 },
        { issue: 5303, turn: "human", phase: "human", hold: "expired", claimed: 0 },
        { issue: 5304, turn: "human", phase: "human", hold: "legacy", claimed: 0 },
      ]);
    });
    const s = (await main.snapshot()).find((x) => x.issue === 5303);
    expect(s && toStored(s)).toMatchObject({ turn: "human", expiredHuman: true, run: 2 });
  });
});
