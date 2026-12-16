/**
 * ラベルを本番の組にそろえる（Issue #66）を、受け口から指揮・キュー・/claim・/done・毎時の突き合わせまで、端から端まで流す。
 * 外は偽の /fire と偽の GitHub だけ（test/worker/support/factory.ts）。
 * 人の操作は、偽の GitHub のラベルを変えてから、そのときのラベルの一覧を載せた Webhook を届ける（本物の GitHub と同じ）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_FIXES, OUTSIDE_DEADLINE_MS } from "../../src/core/rules.ts";
import { WIP_LIMIT } from "../../src/core/rules.ts";
import { clearRecords, Factory, issueLabel, MIN, pullRequest, rows } from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = "1".repeat(40);
const prOf = (issue: number) => 800 + (issue % 100);

/** 人がラベルを付けた・外した: 偽の GitHub を変えてから、変えた後のラベルの一覧を載せた Webhook を届ける */
async function human(
  f: Factory,
  issue: number,
  label: string,
  action: "labeled" | "unlabeled" = "labeled",
): Promise<void> {
  if (action === "labeled") f.github.addLabel(issue, label);
  else f.github.removeLabel(issue, label);
  const others = f.github.labelsOf(issue).filter((l) => l !== label);
  expect((await f.webhook(issueLabel(issue, label, f.now, action, others))).status).toBe(200);
}

/** CI のチェックが終わった Webhook（ブランチは `claude/issue-<番号>`。PR の頭は SHA1） */
const ciRun = (issue: number, conclusion: string, at: number) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      name: "check",
      conclusion,
      status: "completed",
      head_sha: SHA1,
      completed_at: new Date(at).toISOString(),
      app: { slug: "github-actions" },
      pull_requests: [
        {
          number: prOf(issue),
          head: { ref: `claude/issue-${issue}`, sha: SHA1, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    },
    sender: { login: "github-actions[bot]" },
  },
});

/** 着手の合図をそろえ、実装の回 1 を取る（合言葉を返す） */
async function implementing(f: Factory, issue: number): Promise<string> {
  await human(f, issue, "implement:auto");
  await human(f, issue, "status:ready");
  await f.pump();
  const won = await f.claim(issue, 1);
  expect(won).toMatchObject({ claimed: true, job: "implement" });
  await f.pump();
  return won.token as string;
}

/** 実装の回 1 で PR を作り、外の番にする */
async function opened(f: Factory, issue: number): Promise<void> {
  f.github.pulls.push({
    number: prOf(issue),
    ref: `claude/issue-${issue}`,
    sha: SHA1,
    state: "open",
    draft: true,
    mergedAt: null,
  });
  const token = await implementing(f, issue);
  await f.webhook(pullRequest(issue, prOf(issue), f.now + 1000, "opened"));
  expect(await f.done(issue, 1, "pr-created", token)).toBe(200);
  expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });
}

/** refine で整えの回 1 を取る（合言葉を返す） */
async function refining(f: Factory, issue: number): Promise<string> {
  await human(f, issue, "refine");
  await f.pump();
  const won = await f.claim(issue, 1);
  expect(won).toMatchObject({ claimed: true, job: "refine" });
  await f.pump();
  return won.token as string;
}

const firedJobs = (f: Factory, issue: number) =>
  f.fireQueue.map((m) => m.body).filter((b) => b.issue === issue);

describe("着手の合図: status:ready と implement:auto がそろうこと", () => {
  it("status:ready だけ・implement:auto だけでは起動せず、そろうと起動する", async () => {
    const f = await Factory.create("live");
    await human(f, 6601, "status:ready");
    expect((await f.stateOf(6601))?.turn ?? "human").toBe("human");
    await human(f, 6602, "implement:auto");
    expect((await f.stateOf(6602))?.turn ?? "human").toBe("human");
    expect(f.fireQueue).toHaveLength(0);

    await human(f, 6601, "implement:auto");
    expect(await f.stateOf(6601)).toMatchObject({ turn: "ai", run: 1, work: "implement" });
    await human(f, 6602, "status:ready");
    expect(await f.stateOf(6602)).toMatchObject({ turn: "ai", run: 1, work: "implement" });
    expect(f.fireQueue.map((m) => m.body)).toEqual([
      { issue: 6601, run: 1, job: "implement" },
      { issue: 6602, run: 1, job: "implement" },
    ]);
  });

  it("そろった後に implement:auto を外すと、待ちから人の番へ戻る", async () => {
    const f = await Factory.create("live");
    // 枠を埋めて、4 つめを待ちにする
    for (let i = 0; i < WIP_LIMIT; i++) {
      await human(f, 6610 + i, "implement:auto");
      await human(f, 6610 + i, "status:ready");
    }
    await human(f, 6619, "implement:auto");
    await human(f, 6619, "status:ready");
    expect(await f.stateOf(6619)).toMatchObject({ turn: "waiting" });

    await human(f, 6619, "implement:auto", "unlabeled");
    expect(await f.stateOf(6619)).toMatchObject({ turn: "human" });
    expect(firedJobs(f, 6619)).toEqual([]);
  });

  it("implement:interactive・needs:answer・needs:help がある Issue は、ほかがそろっても起動しない", async () => {
    const f = await Factory.create("live");
    for (const [issue, held] of [
      [6621, "implement:interactive"],
      [6622, "needs:answer"],
      [6623, "needs:help"],
      [6624, "status:needs-human"],
    ] as const) {
      f.github.addLabel(issue, held);
      await human(f, issue, "implement:auto");
      await human(f, issue, "status:ready");
      expect((await f.stateOf(issue))?.turn ?? "human", held).toBe("human");
    }
    expect(f.fireQueue).toHaveLength(0);
    // 毎時の突き合わせも、待ちに入れない
    const result = await f.cron();
    expect(result.findings.filter((x) => x.kind === "fix")).toEqual([]);
  });

  it("待ちの間に人が needs:help を付けると、人の番に戻す（整えの待ちも）", async () => {
    const f = await Factory.create("live");
    for (let i = 0; i < WIP_LIMIT; i++) {
      await human(f, 6630 + i, "implement:auto");
      await human(f, 6630 + i, "status:ready");
    }
    await human(f, 6638, "refine");
    expect(await f.stateOf(6638)).toMatchObject({ turn: "waiting", work: "refine" });
    await human(f, 6638, "needs:help");
    expect(await f.stateOf(6638)).toMatchObject({ turn: "human" });
  });
});

describe("整える仕事の終わり方: implement:auto を勧めるか、implement:interactive にするか", () => {
  it("refined: status:ready と implement:auto を写し、実装が起動する", async () => {
    const f = await Factory.create("live");
    const token = await refining(f, 6641);
    expect(f.github.labelsOf(6641), "回を取ったら refine を外す").toEqual(["status:in-progress"]);
    expect(await f.done(6641, 1, "refined", token)).toBe(200);
    expect(await f.stateOf(6641)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
    await f.pump();
    expect(f.github.labelsOf(6641)).toEqual(["implement:auto", "status:ready"]);
    expect(f.fire.fired, "整えと実装の 2 回").toBe(2);
  });

  it("refined-interactive: status:ready と implement:interactive を写し、起動しない。人が implement:auto に替えると起動する", async () => {
    const f = await Factory.create("live");
    const token = await refining(f, 6642);
    expect(await f.done(6642, 1, "refined-interactive", token)).toBe(200);
    expect(await f.stateOf(6642)).toMatchObject({ turn: "human", run: 1, work: "implement" });
    await f.pump();
    expect(f.github.labelsOf(6642)).toEqual(["implement:interactive", "status:ready"]);
    expect(f.fire.fired, "整えの 1 回だけ").toBe(1);
    expect(
      await rows("SELECT outcome, result FROM routine_dones WHERE issue = 6642"),
      "D1 の終わり方に refined-interactive を残せる（0014_label_set.sql）",
    ).toEqual([{ outcome: "refined-interactive", result: "accepted" }]);

    // 毎時の突き合わせも、status:ready があるだけでは実装へ進めない
    expect((await f.cron()).findings.filter((x) => x.kind === "fix")).toEqual([]);

    await human(f, 6642, "implement:auto");
    expect((await f.stateOf(6642))?.turn, "interactive が残る間は起動しない").toBe("human");
    await human(f, 6642, "implement:interactive", "unlabeled");
    expect(await f.stateOf(6642)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
  });
});

describe("人の番の出口: 人が needs:* を外すと、前の仕事の待ちに戻る", () => {
  it("整えの途中: blocked で needs:answer、外すと整えの待ちに戻し、refine を付け直して整えの回を起動する", async () => {
    const f = await Factory.create("live");
    const token = await refining(f, 6651);
    expect(await f.done(6651, 1, "blocked", token)).toBe(200);
    await f.pump();
    expect(f.github.labelsOf(6651)).toEqual(["needs:answer"]);

    await f.advance(MIN);
    await human(f, 6651, "needs:answer", "unlabeled");
    expect(await f.stateOf(6651)).toMatchObject({ turn: "ai", run: 2, work: "refine" });
    expect(firedJobs(f, 6651).at(-1)).toEqual({ issue: 6651, run: 2, job: "refine" });
    await f.pump();
    expect(f.github.labelsOf(6651), "整えの待ちに戻したので、refine を写した").toEqual(["refine"]);
  });

  it("実装の途中: blocked で needs:answer、外すと実装の待ちに戻し、status:ready を写して実装の回を起動する", async () => {
    const f = await Factory.create("live");
    const token = await implementing(f, 6652);
    expect(await f.done(6652, 1, "blocked", token)).toBe(200);
    await f.pump();
    expect(f.github.labelsOf(6652)).toEqual(["implement:auto", "needs:answer"]);

    await f.advance(MIN);
    await human(f, 6652, "needs:answer", "unlabeled");
    expect(await f.stateOf(6652)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
    expect(firedJobs(f, 6652).at(-1)).toEqual({ issue: 6652, run: 2, job: "implement" });
    await f.pump();
    expect(f.github.labelsOf(6652)).toEqual(["implement:auto", "status:ready"]);
  });

  it("実装の途中でも、人が implement:auto を外していれば戻さない", async () => {
    const f = await Factory.create("live");
    const token = await implementing(f, 6653);
    expect(await f.done(6653, 1, "failed", token)).toBe(200);
    await f.pump();
    expect(f.github.labelsOf(6653)).toEqual(["implement:auto", "needs:help"]);
    await human(f, 6653, "implement:auto", "unlabeled");
    await human(f, 6653, "needs:help", "unlabeled");
    expect(await f.stateOf(6653)).toMatchObject({ turn: "human", run: 1 });
  });

  it("直しの途中: 直しの上限で needs:help、外すと今ある PR の直しとして起動する（新しい PR を作らない）", async () => {
    const f = await Factory.create("live");
    await opened(f, 6654);
    let run = 1;
    for (let i = 0; i < MAX_FIXES; i++) {
      await f.advance(MIN);
      await f.webhook(ciRun(6654, "failure", f.now));
      run++;
      const fix = await f.claim(6654, run);
      expect(fix).toMatchObject({ claimed: true, job: "fix" });
      expect(await f.done(6654, run, "fixed", fix.token as string)).toBe(200);
    }
    await f.advance(MIN);
    await f.webhook(ciRun(6654, "failure", f.now));
    expect(await f.stateOf(6654)).toMatchObject({ turn: "human", work: "fix" });
    await f.pump();
    expect(f.github.labelsOf(6654)).toEqual(["implement:auto", "needs:help"]);

    await f.advance(MIN);
    await human(f, 6654, "needs:help", "unlabeled");
    expect(await f.stateOf(6654)).toMatchObject({
      turn: "ai",
      run: run + 1,
      work: "fix",
      fixes: 0,
    });
    expect(firedJobs(f, 6654).at(-1)).toEqual({ issue: 6654, run: run + 1, job: "fix" });
    const fix = await f.claim(6654, run + 1);
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    expect(await f.done(6654, run + 1, "fixed", fix.token as string)).toBe(200);
    expect(await f.stateOf(6654), "直し終えたら、今ある PR の外の番に戻る").toMatchObject({
      turn: "outside",
    });
  });

  it("PR が閉じて needs:help になったときは、外すと実装からやり直す（PR が無いので）", async () => {
    const f = await Factory.create("live");
    await opened(f, 6655);
    await f.webhook(pullRequest(6655, prOf(6655), f.now + 2000, "closed"));
    expect(await f.stateOf(6655)).toMatchObject({ turn: "human", work: "implement" });
    await f.pump();
    await f.advance(MIN);
    await human(f, 6655, "needs:help", "unlabeled");
    expect(firedJobs(f, 6655).at(-1)).toEqual({ issue: 6655, run: 2, job: "implement" });
  });

  it("直しの途中で needs:help になった後に、人が PR を閉じたら、外すと実装からやり直す", async () => {
    const f = await Factory.create("live");
    await opened(f, 6657);
    await f.advance(OUTSIDE_DEADLINE_MS + MIN);
    await f.advance(OUTSIDE_DEADLINE_MS + MIN);
    expect(await f.stateOf(6657)).toMatchObject({ turn: "human", work: "fix" });
    await f.pump();
    await f.webhook(pullRequest(6657, prOf(6657), f.now, "closed"));
    expect(await f.stateOf(6657)).toMatchObject({ turn: "human", work: "implement" });
    await human(f, 6657, "needs:help", "unlabeled");
    expect(firedJobs(f, 6657).at(-1)?.job).toBe("implement");
  });

  it("直しの待ちの間に人が PR を閉じたら、閉じた PR に直しを起動せず、実装の回を起動する", async () => {
    const f = await Factory.create("live");
    await opened(f, 6658);
    await f.advance(OUTSIDE_DEADLINE_MS + MIN);
    await f.advance(OUTSIDE_DEADLINE_MS + MIN);
    expect(await f.stateOf(6658)).toMatchObject({ turn: "human", work: "fix" });
    await f.pump();
    // 枠を埋めて、needs:help を外した 6658 を直しの待ちにする
    for (let i = 0; i < 3; i++) {
      await human(f, 6690 + i, "implement:auto");
      await human(f, 6690 + i, "status:ready");
    }
    await human(f, 6658, "needs:help", "unlabeled");
    expect(await f.stateOf(6658)).toMatchObject({ turn: "waiting", work: "fix" });
    await f.webhook(pullRequest(6658, prOf(6658), f.now, "closed"));
    expect(await f.stateOf(6658)).toMatchObject({ turn: "waiting", work: "implement" });
  });

  it("外の番の期限切れが続いて needs:help になったときも、外すと直しとして起動する", async () => {
    const f = await Factory.create("live");
    await opened(f, 6656);
    // 外の番の期限（4 時間）が 2 回切れると、人の番
    await f.advance(OUTSIDE_DEADLINE_MS + MIN);
    await f.advance(OUTSIDE_DEADLINE_MS + MIN);
    expect(await f.stateOf(6656)).toMatchObject({ turn: "human", work: "fix" });
    await f.pump();
    expect(f.github.labelsOf(6656)).toEqual(["implement:auto", "needs:help"]);
    await human(f, 6656, "needs:help", "unlabeled");
    const last = firedJobs(f, 6656).at(-1);
    expect(last?.job).toBe("fix");
  });
});

describe("旧ラベル（refine:auto・status:blocked-question・status:needs-human）", () => {
  it("旧ラベルの付いた Issue が、新しいラベルと同じに動く", async () => {
    const f = await Factory.create("live");
    // refine:auto で整えの待ちへ
    await human(f, 6661, "refine:auto");
    await f.pump();
    const won = await f.claim(6661, 1);
    expect(won).toMatchObject({ claimed: true, job: "refine" });
    await f.pump();
    expect(f.github.labelsOf(6661), "回を取ったら、旧ラベルも外す").toEqual(["status:in-progress"]);

    // 人が status:blocked-question を付けると止まり、外すと前の仕事（整え）の待ちに戻る
    await human(f, 6661, "status:blocked-question");
    expect(await f.stateOf(6661)).toMatchObject({ turn: "human", work: "refine" });
    await human(f, 6661, "status:blocked-question", "unlabeled");
    expect(await f.stateOf(6661)).toMatchObject({ turn: "ai", run: 2, work: "refine" });

    // status:needs-human が残る間は、合図がそろっても起動しない
    f.github.addLabel(6662, "status:needs-human");
    await human(f, 6662, "implement:auto");
    await human(f, 6662, "status:ready");
    expect((await f.stateOf(6662))?.turn ?? "human").toBe("human");
    await human(f, 6662, "status:needs-human", "unlabeled");
    expect(await f.stateOf(6662)).toMatchObject({ turn: "ai", run: 1, work: "implement" });
  });

  it("突き合わせが、開いている Issue の旧ラベルを新しいラベルに写す（番に合わない旧ラベルは外すだけ）", async () => {
    const f = await Factory.create("live");
    // 6671: 前の決まりで確認事項で止まった Issue（指揮は人の番）
    const token = await implementing(f, 6671);
    expect(await f.done(6671, 1, "blocked", token)).toBe(200);
    await f.pump();
    f.github.removeLabel(6671, "needs:answer");
    f.github.addLabel(6671, "status:blocked-question");
    // 6672: 整えの回を取った後に残った refine:auto（前の決まりでは、指揮が外さなかった）
    await refining(f, 6672);
    f.github.addLabel(6672, "refine:auto");

    await f.advance(MIN);
    const result = await f.cron();
    expect(result.relabeled).toEqual([6671, 6672]);
    expect(
      result.findings.filter((x) => x.kind === "fix"),
      "番は動かさない",
    ).toEqual([]);
    await f.pump();
    expect(f.github.labelsOf(6671)).toEqual(["implement:auto", "needs:answer"]);
    expect(f.github.labelsOf(6672)).toEqual(["status:in-progress"]);
    expect(await f.stateOf(6671)).toMatchObject({ turn: "human" });
    expect(await f.stateOf(6672)).toMatchObject({ turn: "ai", claimed: true });

    // 6673: 指揮の知らない Issue に、人が旧ラベルを直に付けた（まだ番を持たない人の番として写す）
    f.github.addLabel(6673, "status:needs-human");

    // 6674: まだ着手していない Issue の refine:auto と needs:answer（整えの待ちに入れられないので、refine:auto は外さずに残す）
    f.github.addLabel(6674, "refine:auto");
    f.github.addLabel(6674, "needs:answer");

    await f.advance(MIN);
    expect((await f.cron()).relabeled, "6674 は書くものが無いので送らない").toEqual([6673]);
    await f.pump();
    expect(f.github.labelsOf(6673)).toEqual(["needs:help"]);
    expect(f.github.labelsOf(6674), "人が付けた整えの合図を消さない").toEqual([
      "needs:answer",
      "refine:auto",
    ]);

    // 写した後は、もう頼まない
    await f.advance(MIN);
    expect((await f.cron()).relabeled).toEqual([]);
  });
});
