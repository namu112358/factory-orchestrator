/**
 * 番に関係のないラベルの付け外し（touch）を、見直しの合図にする。受け口からオーケストレーター・キュー・偽の GitHub まで通す。
 * 「人が進めている」Issue でも、関係のないラベルで見直す（まとめで 1 回）。自動の書き込みのこだまで回り続けない。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Factory } from "./support/factory.ts";
import type { FakeLabelChange } from "./support/fake-github.ts";
import { issueLabel, MIN } from "./support/inputs.ts";
import { clearRecords, count } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA = (n: number) => n.toString(16).padStart(40, "0");
const GO = ["next:implement"];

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
  const sent = await f.webhook(issueLabel(issue, label, f.now, { action, others }));
  expect(sent.status).toBe(200);
}

/** 自動の書き込みで変わったラベル（まだ届けていないこだま）を取り出す */
function takeEchoes(f: Factory, issue: number): FakeLabelChange[] {
  const taken = f.github.echoes.filter((e) => e.issue === issue);
  for (const e of taken) f.github.echoes.splice(f.github.echoes.indexOf(e), 1);
  return taken;
}

/** こだまを Webhook として届ける。時刻は、GitHub でラベルが変わった時刻 */
async function deliver(f: Factory, echoes: FakeLabelChange[]): Promise<void> {
  for (const e of echoes) {
    const others = e.labels.filter((l) => l !== e.label);
    const sent = await f.webhook(issueLabel(e.issue, e.label, e.at, { action: e.action, others }));
    expect(sent.status).toBe(200);
  }
}

/** plan の見直しの回数（見直しごとに plan_shadow へ 1 行） */
const reviews = (issue: number) =>
  count(`SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ${issue} AND engine = 'plan'`);
const labelWrites = (f: Factory, issue: number) =>
  f.github.writes.filter((w) => w.path.includes(`/issues/${issue}/labels`)).length;

describe("plan のオーケストレーター: 番に関係のないラベルで見直す（Issue #188）", () => {
  /** AI の回が無いのに Issue のブランチに PR が開いている → 人が進めている */
  async function humanDriven(f: Factory, issue: number): Promise<void> {
    f.github.pulls.push({
      number: 100 + (issue % 100),
      ref: `claude/issue-${issue}`,
      sha: SHA(issue),
      state: "open",
      draft: true,
      mergedAt: null,
    });
    f.github.labels.set(issue, new Set(GO));
    await f.webhook(issueLabel(issue, "next:implement", f.now));
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "human-driven" });
  }

  it("人が進めている Issue に関係のないラベルを付けると、まとめの後に 1 回だけ見直す", async () => {
    const f = await Factory.create("live");
    await humanDriven(f, 9881);
    const before = await reviews(9881);

    await f.advance(MIN);
    await human(f, 9881, "bug");
    expect(await reviews(9881), "まとめの間は、まだ見直さない").toBe(before);
    await f.settle();
    expect(await reviews(9881)).toBe(before + 1);

    await f.advance(MIN);
    await human(f, 9881, "bug", "unlabeled");
    expect(await reviews(9881), "外したときも、まとめの間は見直さない").toBe(before + 1);
    await f.settle();
    expect(await reviews(9881), "外したときも見直す").toBe(before + 2);
    expect(f.fire.fired).toBe(0);
  });

  it("続けて 2 つ付けても、見直しは 1 回", async () => {
    const f = await Factory.create("live");
    await humanDriven(f, 9882);
    const before = await reviews(9882);

    await f.advance(MIN);
    await human(f, 9882, "bug");
    await human(f, 9882, "documentation");
    await f.settle();
    expect(await reviews(9882)).toBe(before + 1);
    expect(f.fire.fired).toBe(0);
  });

  it("書いたラベルのこだまと書き終えの知らせが届いても、見直しと書き込みが増え続けない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9883, new Set(GO));
    await f.webhook(issueLabel(9883, "next:implement", f.now));
    await f.settle();
    const won = await f.claim(9883, 1, "session-9883-1");
    expect(won).toMatchObject({ claimed: true, job: "implement" });
    await f.settle();

    // 自動の書き込み（state:working など）のこだまを届け、収まるまで流す
    const delivered: FakeLabelChange[] = [];
    for (let i = 0; i < 5; i++) {
      const echoes = takeEchoes(f, 9883);
      if (echoes.length === 0) break;
      delivered.push(...echoes);
      await deliver(f, echoes);
      await f.settle();
    }
    expect(
      delivered.map((e) => `${e.action}:${e.label}`),
      "番に関係のないラベル（state:working）のこだまを届けた",
    ).toContain("labeled:state:working");
    expect(takeEchoes(f, 9883), "こだまを届けても、オーケストレーターはもう書かない").toEqual([]);

    const settled = { reviews: await reviews(9883), writes: labelWrites(f, 9883) };
    for (let i = 0; i < 3; i++) {
      await f.advance(MIN);
      await f.settle();
    }
    expect(await reviews(9883), "見直しが回り続けない").toBe(settled.reviews);
    expect(labelWrites(f, 9883), "自動の書き込みが増え続けない").toBe(settled.writes);
    expect(f.fire.fired).toBe(1);
  });
});
