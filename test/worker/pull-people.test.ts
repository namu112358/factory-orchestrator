/**
 * AI が作った PR を Ready にするときに、回の持ち主を担当者に足し、危険度の高い Issue なら持ち主にレビューを頼む。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { checks, implemented, poke, PR, pullOf, SHA } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 回の持ち主（合図のラベルを付けた人） */
const OWNER = "someone";

const peopleWrites = (issue: number) =>
  rows<{ kind: string; login: string | null; result: string; reason: string | null }>(
    "SELECT kind, login, result, reason FROM pull_people_writes WHERE issue = ? ORDER BY at, rowid",
    issue,
  );

const peopleCalls = (f: Factory, issue: number) =>
  f.github.writes.filter(
    (w) =>
      w.path.endsWith(`/issues/${PR(issue)}/assignees`) ||
      w.path.endsWith(`/pulls/${PR(issue)}/requested_reviewers`),
  );

/** 実装の回で draft の PR を作り、危険度のラベルを足してから、頭の commit で門を通す（Ready の頼みをキューに積むまで） */
async function readyQueued(f: Factory, issue: number, risk: string | null): Promise<void> {
  await implemented(f, issue);
  if (risk !== null) f.github.labels.get(issue)?.add(risk);
  checks(f, SHA(issue), "success");
  await poke(f, issue);
  await f.advance(PLAN_COALESCE_MS);
  expect(f.readyQueue).toHaveLength(1);
}

describe("Ready のときの担当者とレビュー", () => {
  it("危険度の高い Issue（risk:severe）は、持ち主を担当者に足し、レビューを頼む", async () => {
    const f = await Factory.create("live");
    await readyQueued(f, 7801, "risk:severe");
    expect(f.readyQueue[0]?.body).toMatchObject({ owner: OWNER, review: true });
    await f.settle();
    const pull = pullOf(f, 7801);
    expect(pull?.draft).toBe(false);
    expect(pull?.assignees).toEqual([OWNER]);
    expect(pull?.requested).toEqual([OWNER]);
    expect(await peopleWrites(7801)).toEqual([
      { kind: "assignee", login: OWNER, result: "written", reason: null },
      { kind: "reviewer", login: OWNER, result: "written", reason: null },
    ]);
  });

  it("危険度の低い Issue（risk:moderate）・見立ての無い Issue は、担当者だけ足し、レビューは頼まない", async () => {
    const f = await Factory.create("live");
    await readyQueued(f, 7802, "risk:moderate");
    await f.settle();
    expect(pullOf(f, 7802)?.assignees).toEqual([OWNER]);
    expect(pullOf(f, 7802)?.requested).toBeUndefined();
    expect(await peopleWrites(7802)).toEqual([
      { kind: "assignee", login: OWNER, result: "written", reason: null },
    ]);

    await readyQueued(f, 7803, null);
    await f.settle();
    expect(pullOf(f, 7803)?.requested).toBeUndefined();
    expect((await peopleWrites(7803)).map((w) => w.kind)).toEqual(["assignee"]);
  });

  it("PR の作者が持ち主なら、レビューを頼まず（GitHub が 422 で断る）、頼めなかったことを残す", async () => {
    const f = await Factory.create("live");
    await readyQueued(f, 7804, "risk:critical");
    const pull = pullOf(f, 7804);
    if (pull) pull.author = OWNER.toUpperCase();
    await f.settle();
    expect(pull?.draft).toBe(false);
    expect(pull?.requested).toBeUndefined();
    expect(peopleCalls(f, 7804).map((w) => w.path)).toEqual([
      expect.stringMatching(/\/assignees$/u),
    ]);
    expect(await peopleWrites(7804)).toEqual([
      { kind: "assignee", login: OWNER, result: "written", reason: null },
      { kind: "reviewer", login: null, result: "skipped", reason: "author" },
    ]);
  });

  it("持ち主が分からなければ、担当者も足さず、レビューも頼まず、頼めなかったことを残す", async () => {
    const f = await Factory.create("live");
    await readyQueued(f, 7805, "risk:severe");
    const queued = f.readyQueue[0];
    if (queued) queued.body = { ...queued.body, owner: null };
    await f.settle();
    expect(pullOf(f, 7805)?.draft).toBe(false);
    expect(peopleCalls(f, 7805)).toEqual([]);
    expect(await peopleWrites(7805)).toEqual([
      { kind: "reviewer", login: null, result: "skipped", reason: "no-owner" },
    ]);
  });

  it("担当者がもう付いている・レビューをもう頼んである（Code Owners など）なら、頼み直さず、人が付けた担当者も外さない", async () => {
    const f = await Factory.create("live");
    await readyQueued(f, 7806, "risk:severe");
    const pull = pullOf(f, 7806);
    if (pull) {
      pull.assignees = ["maintainer", OWNER];
      pull.requested = [OWNER];
    }
    await f.settle();
    expect(pull?.assignees).toEqual(["maintainer", OWNER]);
    expect(peopleCalls(f, 7806)).toEqual([]);
    expect(await peopleWrites(7806)).toEqual([
      { kind: "reviewer", login: OWNER, result: "unchanged", reason: null },
    ]);
  });

  it("担当者の追加が 2xx でも、答えに持ち主がいなければ、受け直さずに、足せなかったことを残し、レビューは頼む", async () => {
    const f = await Factory.create("live");
    await readyQueued(f, 7808, "risk:severe");
    f.github.unassignable.add(OWNER);
    await f.settle();
    await f.advance(15 * MIN);
    await f.settle();
    const pull = pullOf(f, 7808);
    expect(pull?.draft).toBe(false);
    expect(pull?.assignees ?? []).toEqual([]);
    expect(pull?.requested).toEqual([OWNER]);
    expect(
      peopleCalls(f, 7808).map((w) => w.path),
      "担当者が先・レビューが後で、1 回ずつ",
    ).toEqual([
      expect.stringMatching(/\/assignees$/u),
      expect.stringMatching(/\/requested_reviewers$/u),
    ]);
    expect(await peopleWrites(7808)).toEqual([
      { kind: "assignee", login: OWNER, result: "gave-up", reason: "not-assignable" },
      { kind: "reviewer", login: OWNER, result: "written", reason: null },
    ]);
  });

  it("担当者を足すのが 5xx なら、Ready は済ませたまま受け直し、足りない分だけ頼む", async () => {
    const f = await Factory.create("live");
    await readyQueued(f, 7807, "risk:severe");
    const pull = pullOf(f, 7807);
    f.github.failAssignees = 1;
    await f.settle();
    expect(pull?.assignees, "まだ足せていない").toBeUndefined();
    await f.advance(15 * MIN);
    await f.settle();
    expect(pull?.draft).toBe(false);
    expect(pull?.assignees).toEqual([OWNER]);
    expect(pull?.requested).toEqual([OWNER]);
    expect(await peopleWrites(7807)).toEqual([
      { kind: "assignee", login: OWNER, result: "retry", reason: null },
      { kind: "reviewer", login: OWNER, result: "written", reason: null },
      { kind: "assignee", login: OWNER, result: "written", reason: null },
      { kind: "reviewer", login: OWNER, result: "unchanged", reason: null },
    ]);
  });
});
