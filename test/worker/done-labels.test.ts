/**
 * 終わった Issue から、状態のラベルを外す（Issue #97）を、受け口から指揮・キュー・GitHub への写し・毎時の突き合わせまで流す。
 * 外は偽の /fire と偽の GitHub だけ（test/worker/support/factory.ts）。
 * 人の操作は、偽の GitHub のラベルを変えてから、そのときのラベルの一覧を載せた Webhook を届ける（本物の GitHub と同じ）。
 * 係の書き込みのこだまは、偽の GitHub が本当に変えたラベル（`echoes`）から作って届ける。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { STATUS_LABELS } from "../../src/core/rules.ts";
import { clearRecords, Factory, issueLabel, MIN, pullRequest, rows } from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = "1".repeat(40);
const prOf = (issue: number) => 900 + (issue % 100);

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

/** 係の書き込みで変わったラベル（こだま）を取り出して、Webhook として届ける（ラベルと配送の ID を返す） */
async function deliverEchoes(
  f: Factory,
  issue: number,
): Promise<{ label: string; delivery: string }[]> {
  const taken = f.github.echoes.filter((e) => e.issue === issue);
  for (const e of taken) f.github.echoes.splice(f.github.echoes.indexOf(e), 1);
  const deliveries: { label: string; delivery: string }[] = [];
  for (const e of taken) {
    const others = e.labels.filter((l) => l !== e.label);
    const sent = await f.webhook(issueLabel(e.issue, e.label, e.at, e.action, others));
    expect(sent.status).toBe(200);
    deliveries.push({ label: e.label, delivery: sent.delivery });
  }
  return deliveries;
}

/** 着手の合図をそろえ、実装の回 1 を取り、PR を作って外の番にする */
async function opened(f: Factory, issue: number): Promise<void> {
  f.github.pulls.push({
    number: prOf(issue),
    ref: `claude/issue-${issue}`,
    sha: SHA1,
    state: "open",
    draft: true,
    mergedAt: null,
  });
  await human(f, issue, "implement:auto");
  await human(f, issue, "status:ready");
  await f.pump();
  await deliverEchoes(f, issue);
  const won = await f.claim(issue, 1);
  expect(won).toMatchObject({ claimed: true, job: "implement" });
  await f.pump();
  await deliverEchoes(f, issue);
  await f.webhook(pullRequest(issue, prOf(issue), f.now + 1000, "opened"));
  expect(await f.done(issue, 1, "pr-created", won.token as string)).toBe(200);
  expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });
}

/** 人の番（needs:help）にいた Issue を、人が Ready にしてマージした（夜の試しの #73・#80〜#83・#93 の形） */
async function mergedFromHuman(f: Factory, issue: number): Promise<void> {
  await opened(f, issue);
  // 人が needs:help を付けて止め、後から status:ready を付け直し、PR をマージした（係の写しは、どれも終えてから）
  await human(f, issue, "needs:help");
  await human(f, issue, "status:ready");
  await f.pump();
  expect(await deliverEchoes(f, issue), "外の番では、人のラベルに写しを出さない").toEqual([]);
  expect(await f.stateOf(issue)).toMatchObject({ turn: "outside" });
  expect(f.github.labelsOf(issue)).toEqual([
    "implement:auto",
    "needs:help",
    "status:in-progress",
    "status:ready",
  ]);
  await f.advance(MIN);
  expect((await f.webhook(pullRequest(issue, prOf(issue), f.now, "merged"))).status).toBe(200);
}

describe("終わった Issue から、状態のラベルを外す（#97）", () => {
  it("人の番の Issue の PR がマージされると、needs:help・status:in-progress・status:ready を外し、番は done のまま。こだまで番が動かない", async () => {
    const f = await Factory.create("live");
    await mergedFromHuman(f, 9701);
    expect(await f.stateOf(9701)).toMatchObject({ turn: "done" });

    const syncs = f.syncQueue.map((m) => m.body).filter((b) => b.issue === 9701);
    expect(syncs.at(-1), "外す依頼（付けるものは無い）").toMatchObject({
      issue: 9701,
      add: [],
      remove: [...STATUS_LABELS],
    });
    expect(syncs.at(-1)?.remove).toEqual(
      expect.arrayContaining(["needs:help", "status:in-progress", "status:ready"]),
    );

    const callsBefore = f.github.calls.length;
    await f.pump();
    expect(f.github.labelsOf(9701), "implement:auto は記録として残す").toEqual(["implement:auto"]);
    // 付いていないラベルは外しに行かない（先に読んで、付いているものだけを外す）
    const written = f.github.calls.slice(callsBefore);
    expect(written[0], "先に付いているラベルを読む").toMatchObject({ method: "GET" });
    expect(written[0]?.path).toMatch(/\/issues\/9701\/labels$/);
    const deletes = written.filter(
      (c) => c.method === "DELETE" && c.path.includes("/issues/9701/"),
    );
    expect(deletes.map((c) => c.path.split("/labels/")[1]).toSorted()).toEqual([
      "needs:help",
      "status:in-progress",
      "status:ready",
    ]);

    // こだま（needs:help の外し・status:ready の外しなど）を届けても、番は done のまま。起動もしない
    const firesBefore = f.fireQueue.length;
    const deliveries = await deliverEchoes(f, 9701);
    expect(deliveries.map((d) => d.label).toSorted()).toEqual([
      "needs:help",
      "status:in-progress",
      "status:ready",
    ]);
    // 番の出来事になるラベル（needs:help の外し＝人の番の出口・status:ready の外し＝合図の崩れ）は、こだまとして受け流す
    // （status:in-progress の外しは、もともと番の出来事にならない）
    for (const d of deliveries.filter((x) => x.label !== "status:in-progress")) {
      const [row] = await rows<{ ignored: string | null }>(
        "SELECT ignored FROM github_events WHERE delivery_id = ?",
        d.delivery,
      );
      expect(row?.ignored, `${d.label} の外しはこだま`).toBe("echo");
    }
    await f.pump();
    expect(await f.stateOf(9701)).toMatchObject({ turn: "done" });
    expect(f.fireQueue).toHaveLength(firesBefore);
    expect(f.github.labelsOf(9701)).toEqual(["implement:auto"]);
  });

  it("終わった Issue に、人が後からラベルを付けても、係は起動しない", async () => {
    const f = await Factory.create("live");
    await mergedFromHuman(f, 9702);
    await f.pump();
    const firesBefore = f.fireQueue.length;
    const syncsBefore = f.syncQueue.length;

    await f.advance(MIN);
    await human(f, 9702, "status:ready");
    await human(f, 9702, "refine");
    await human(f, 9702, "needs:help", "unlabeled");
    await f.pump();
    expect(await f.stateOf(9702)).toMatchObject({ turn: "done" });
    expect(f.fireQueue).toHaveLength(firesBefore);
    expect(f.syncQueue, "出来事では写しを出さない").toHaveLength(syncsBefore);
  });

  it("閉じた Issue に状態のラベルが残っていると、突き合わせが外す。開いた Issue のラベルには触らない", async () => {
    const f = await Factory.create("live");
    // 9711: 終わった後に、人が status:ready と needs:help を付け直した（指揮は done）
    await mergedFromHuman(f, 9711);
    await f.pump();
    await f.advance(MIN);
    await human(f, 9711, "status:ready");
    await human(f, 9711, "needs:help");
    f.github.close(9711);
    // 9712: 指揮の知らない、前に閉じた Issue に残ったラベル（旧ラベルも）
    f.github.addLabel(9712, "needs:help");
    f.github.addLabel(9712, "status:needs-human");
    f.github.addLabel(9712, "implement:auto");
    f.github.close(9712);
    // 9713: 開いている Issue の needs:help（人の番。触らない）
    f.github.addLabel(9713, "needs:help");
    f.github.addLabel(9713, "implement:auto");
    // 9714: 閉じた Issue で、状態のラベルが無い（頼まない）
    f.github.addLabel(9714, "implement:interactive");
    f.github.close(9714);

    await f.advance(MIN);
    const result = await f.cron();
    expect(result.doneRelabeled).toEqual([9711, 9712]);
    expect(
      result.findings.filter((x) => x.kind === "fix"),
      "番は動かさない",
    ).toEqual([]);
    await f.pump();
    expect(f.github.labelsOf(9711)).toEqual(["implement:auto"]);
    expect(f.github.labelsOf(9712)).toEqual(["implement:auto"]);
    expect(f.github.labelsOf(9713), "開いた Issue は触らない").toEqual([
      "implement:auto",
      "needs:help",
    ]);
    expect(f.github.labelsOf(9714)).toEqual(["implement:interactive"]);
    expect(await f.stateOf(9711)).toMatchObject({ turn: "done" });
    expect((await f.stateOf(9713))?.turn ?? "human").toBe("human");

    // こだまで番は動かない。片付いた後は、もう頼まない
    await deliverEchoes(f, 9711);
    await deliverEchoes(f, 9712);
    expect(await f.stateOf(9711)).toMatchObject({ turn: "done" });
    await f.advance(MIN);
    expect((await f.cron()).doneRelabeled).toEqual([]);
  });

  it("終わったときの写しを受け手があきらめても、突き合わせが外す", async () => {
    const f = await Factory.create("live");
    await mergedFromHuman(f, 9721);
    // 外す写しを書く間、GitHub が 403 を返し続ける（受け手はあきらめる）
    f.github.failNext = { count: 1, status: 403 };
    await f.pump();
    expect(f.github.labelsOf(9721)).toContain("needs:help");
    f.github.close(9721);

    await f.advance(MIN);
    expect((await f.cron()).doneRelabeled).toEqual([9721]);
    await f.pump();
    expect(f.github.labelsOf(9721)).toEqual(["implement:auto"]);
  });
});
