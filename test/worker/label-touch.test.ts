/**
 * 番に関係のないラベルの付け外し（touch）を、見直しの合図にする（Issue #188）。受け口から指揮・キュー・偽の GitHub まで通す。
 * plan の指揮: 「人が進めている」Issue でも、関係のないラベルで見直す（まとめで 1 回）。係の書き込みのこだまで回り続けない。
 * 今の決まり（rules）の指揮: 関係のないラベルで番が動かない。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FakeLabelChange } from "./support/fake-github.ts";
import { clearRecords, count, Factory, issueLabel, MIN } from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA = (n: number) => n.toString(16).padStart(40, "0");
const GO = ["status:ready", "implement:auto"];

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
  const sent = await f.webhook(issueLabel(issue, label, f.now, action, others));
  expect(sent.status).toBe(200);
}

/** 係の書き込みで変わったラベル（まだ届けていないこだま）を取り出す */
function takeEchoes(f: Factory, issue: number): FakeLabelChange[] {
  const taken = f.github.echoes.filter((e) => e.issue === issue);
  for (const e of taken) f.github.echoes.splice(f.github.echoes.indexOf(e), 1);
  return taken;
}

/** こだまを Webhook として届ける。時刻は、GitHub でラベルが変わった時刻 */
async function deliver(f: Factory, echoes: FakeLabelChange[]): Promise<void> {
  for (const e of echoes) {
    const others = e.labels.filter((l) => l !== e.label);
    const sent = await f.webhook(issueLabel(e.issue, e.label, e.at, e.action, others));
    expect(sent.status).toBe(200);
  }
}

/** plan の見直しの回数（見直しごとに plan_shadow へ 1 行） */
const reviews = (issue: number) =>
  count(`SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ${issue} AND engine = 'plan'`);
const labelWrites = (f: Factory, issue: number) =>
  f.github.writes.filter((w) => w.path.includes(`/issues/${issue}/labels`)).length;

describe("plan の指揮: 番に関係のないラベルで見直す（Issue #188）", () => {
  /** 係の回が無いのに Issue のブランチに PR が開いている → 人が進めている */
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
    await f.webhook(issueLabel(issue, "status:ready", f.now, "labeled", GO));
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "human-driven" });
  }

  it("人が進めている Issue に関係のないラベルを付けると、まとめの後に 1 回だけ見直す", async () => {
    const f = await Factory.create("live", "plan");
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
    const f = await Factory.create("live", "plan");
    await humanDriven(f, 9882);
    const before = await reviews(9882);

    await f.advance(MIN);
    await human(f, 9882, "bug");
    await human(f, 9882, "documentation");
    await f.settle();
    expect(await reviews(9882)).toBe(before + 1);
    expect(f.fire.fired).toBe(0);
  });

  it("係が書いたラベルのこだまと書き終えの知らせが届いても、見直しと書き込みが増え続けない", async () => {
    const f = await Factory.create("live", "plan");
    f.github.labels.set(9883, new Set(GO));
    await f.webhook(issueLabel(9883, "status:ready", f.now, "labeled", GO));
    await f.settle();
    const won = await f.claim(9883, 1, "session-9883-1");
    expect(won).toMatchObject({ claimed: true, job: "implement" });
    await f.settle();

    // 係の書き込み（status:in-progress など）のこだまを届け、収まるまで流す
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
      "番に関係のないラベル（status:in-progress）のこだまを届けた",
    ).toContain("labeled:status:in-progress");
    expect(takeEchoes(f, 9883), "こだまを届けても、係はもう書かない").toEqual([]);

    const settled = { reviews: await reviews(9883), writes: labelWrites(f, 9883) };
    for (let i = 0; i < 3; i++) {
      await f.advance(MIN);
      await f.settle();
    }
    expect(await reviews(9883), "見直しが回り続けない").toBe(settled.reviews);
    expect(labelWrites(f, 9883), "係の書き込みが増え続けない").toBe(settled.writes);
    expect(f.fire.fired).toBe(1);
  });
});

describe("今の決まり（rules）の指揮: 番に関係のないラベルで番が動かない（Issue #188）", () => {
  it("人の番・AI の番のどちらでも、関係のないラベルの付け外しで番が変わらず、古い出来事の記録も残さない", async () => {
    const f = await Factory.create("live");
    await human(f, 9891, "bug");
    expect(await f.stateOf(9891), "まだ番を持たない Issue は、番を作らない").toBeUndefined();

    await human(f, 9892, "implement:auto");
    await human(f, 9892, "status:ready");
    const won = await f.claim(9892, 1);
    expect(won).toMatchObject({ claimed: true, job: "implement" });
    const before = await f.stateOf(9892);
    expect(before).toMatchObject({ turn: "ai", run: 1 });

    await f.advance(MIN);
    await human(f, 9892, "bug");
    await human(f, 9892, "bug", "unlabeled");
    expect(await f.stateOf(9892)).toEqual(before);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM director_actions WHERE issue = 9892 AND type = 'fire'",
      ),
      "起動し直さない",
    ).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM director_stale_events WHERE issue = 9892")).toBe(
      0,
    );
  });

  it("関係のないラベルの出来事は最後の時刻を進めない（後から届いた少し古い出来事を捨てない）", async () => {
    const f = await Factory.create("live");
    await human(f, 9893, "implement:auto");
    const ready = f.now;
    await f.advance(MIN);
    // 新しい時刻の関係のないラベルが先に届く
    await human(f, 9893, "bug");
    // その後に、少し古い着手の合図が届く（touch が最後の時刻を進めていれば、古いとして捨てられる）
    f.github.addLabel(9893, "status:ready");
    const sent = await f.webhook(
      issueLabel(9893, "status:ready", ready, "labeled", ["implement:auto", "bug"]),
    );
    expect(sent.status).toBe(200);
    expect(await f.stateOf(9893)).toMatchObject({ turn: "ai", run: 1 });
    expect(await count("SELECT COUNT(*) AS n FROM director_stale_events WHERE issue = 9893")).toBe(
      0,
    );
  });
});
