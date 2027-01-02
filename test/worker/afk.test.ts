/**
 * 人が離れている間（AFK）の状態を、オーケストレーターが D1 から読む（src/director/afk-store.ts）。ログイン名はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { testAppPem } from "./support/app-key.ts";
import { deliver } from "./support/attended.ts";
import { Factory } from "./support/factory.ts";
import { HOUR, MIN } from "./support/inputs.ts";
import { approvable, checks, fires, GO, label, PR, pullOf, SHA } from "./support/plan-flow.ts";
import { leave, startEachTestClean } from "./support/records.ts";

const ISSUE = 23041;
const OTHER = 23042;

startEachTestClean();

/** マイグレーションを当てる前と同じに、表の無い間に流す */
async function withoutTable<T>(run: () => Promise<T>): Promise<T> {
  await env.DB.exec("ALTER TABLE afk RENAME TO afk_away");
  try {
    return await run();
  } finally {
    await env.DB.exec("ALTER TABLE afk_away RENAME TO afk");
  }
}

/** 担当者（logins）の入った Issue を、実装の合図で始める */
async function begin(f: Factory, issue: number, logins: string[]): Promise<void> {
  f.github.issueAssignees.set(issue, logins);
  await label(f, issue, GO);
  await assigned(f, issue, logins);
  await f.settle();
}

/** 担当者が替わった出来事 */
async function assigned(f: Factory, issue: number, logins: string[]): Promise<void> {
  f.github.issueAssignees.set(issue, logins);
  const people = { sender: null, assignee: null, author: null, mark: false, assignees: logins };
  await f.stub.receive({
    deliveryId: `assign-${issue}-${f.now}`,
    issue,
    event: null,
    people: { ...people, at: f.now },
  });
}

/** アラームの見直しの前に読んだ控えで決めた答え */
const applies = (f: Factory, issue: number) =>
  runInDurableObject(f.stub, (director: Director) =>
    (director as unknown as { afk: { now(i: number, now: number): unknown } }).afk.now(
      issue,
      f.now,
    ),
  ).then((afk) => afk !== null);

const peopleOf = (f: Factory) => f.stub.afkPeople();
/** 断られた応答には afk が無いので、[] とも null とも合わない */
const shownAfk = async (f: Factory) => (await f.state<{ afk: unknown }>()).afk;

describe("着手の判定", () => {
  it("表が空でも、表がまだ無くても、今までどおり起動し、AFK は効かない", async () => {
    const f = await Factory.create("live");
    await begin(f, ISSUE, ["dev-a"]);
    expect(fires(f, ISSUE)).toHaveLength(1);
    expect(await applies(f, ISSUE)).toBe(false);

    await withoutTable(() => begin(f, OTHER, ["dev-b"]));
    expect(fires(f, OTHER)).toHaveLength(1);
    expect(await applies(f, OTHER)).toBe(false);
  });
});

describe("見直しの前に読む控え", () => {
  it("見直すと効き、読み直さなくても終わりの予定で切れる", async () => {
    const f = await Factory.create("live");
    await leave("dev-a", f.now, f.now + 30 * MIN);
    await begin(f, ISSUE, ["Dev-A"]);
    await begin(f, OTHER, ["Dev-A", "dev-b"]);
    expect(await applies(f, ISSUE)).toBe(true);
    expect(await applies(f, OTHER), "1 人だけが AFK").toBe(false);

    vi.setSystemTime(f.now + 30 * MIN);
    expect(await applies(f, ISSUE)).toBe(false);
  });

  it("読めなくなったら、前に読んだ状態を使わない", async () => {
    const f = await Factory.create("live");
    await leave("dev-a", f.now);
    await begin(f, ISSUE, ["dev-a"]);
    expect(await applies(f, ISSUE)).toBe(true);

    await withoutTable(async () => {
      await label(f, ISSUE, GO);
      await f.settle();
    });
    expect(await applies(f, ISSUE)).toBe(false);
  });
});

describe("AFK の間に、土台と衝突した PR", () => {
  const APP = 12345;
  const HELD = 23051;

  /** Approve 待ちの PR が、チェックの通ったまま土台と衝突した。答えは merge-approval の結論と、書いた App */
  async function conflicted(f: Factory, { approval = "neutral", app = APP, draft = false } = {}) {
    f.extraVars = { GITHUB_APP_ID: String(APP), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    f.github.issueAssignees.set(HELD, ["dev-a"]);
    await approvable(f, HELD);
    answer(f, approval, app);
    const pull = Object.assign(pullOf(f, HELD)!, { mergeable: false, draft });
    await deliver(f, pull);
    await label(f, HELD, [...f.github.labelsOf(HELD)]);
    await f.settle();
  }

  /** dev-a が AFK で、衝突したまま置いた PR と同じファイルを触る Issue が 2 つある */
  async function overlapping(): Promise<Factory> {
    const f = await Factory.create("live");
    await leave("dev-a", f.now);
    f.github.files.set(PR(HELD), [{ filename: "src/a.ts", status: "modified" }]);
    for (const issue of [HELD, ISSUE, OTHER]) {
      f.github.bodies.set(issue, "## 触るファイルの見積もり\n\n- `src/a.ts`\n");
    }
    await conflicted(f);
    return f;
  }

  function answer(f: Factory, conclusion: string, app = APP): void {
    checks(f, SHA(HELD), "success");
    const named = { name: "merge-approval", status: "completed", conclusion, app: { id: app } };
    f.github.checks.get(SHA(HELD))!.push(named);
  }

  /** 実装の回を除いた起動の数 */
  const asked = (f: Factory) => fires(f, HELD).length - 1;

  it("直さず、人待ちにもせず、Ready にもせずに置き、終わりの予定を過ぎると直す", async () => {
    const f = await Factory.create("live");
    await leave("dev-a", f.now, f.now + 30 * HOUR);
    await conflicted(f, { draft: true });
    await f.advance(20 * HOUR);
    await f.settle();
    expect(await f.planOf(HELD)).toMatchObject({ phase: "approve-wait", wait: null });
    expect([asked(f), pullOf(f, HELD)?.draft]).toEqual([0, true]);

    await f.advance(10 * HOUR);
    await f.settle();
    expect(asked(f), "突き合わせを待たない").toBe(1);
  });

  it("同じファイルを触る、AFK の人の実装は、置いた PR を待たずに始まる。ほかの人の実装は待つ", async () => {
    const f = await overlapping();
    await begin(f, ISSUE, ["dev-a"]);
    await begin(f, OTHER, ["dev-b"]);
    expect(await f.planOf(HELD)).toMatchObject({ phase: "approve-wait" });
    expect(asked(f), "衝突は直していない").toBe(0);
    expect([fires(f, ISSUE).length, fires(f, OTHER).length]).toEqual([1, 0]);
    expect((await f.planOf(OTHER))?.overlapWith).toContain(HELD);
  });

  it("止まっている待ちの担当者が AFK の人だけに替わると、突き合わせを待たずに始まる。残っている人がいれば待つ", async () => {
    const f = await overlapping();
    await begin(f, OTHER, ["dev-b"]);
    for (const [logins, started] of [
      [["dev-c"], 0],
      [["dev-a", "dev-c"], 0],
      [["dev-a"], 1],
    ] as const) {
      await f.advance(2 * MIN);
      await assigned(f, OTHER, [...logins]);
      await f.settle();
      expect(fires(f, OTHER), logins.join(",")).toHaveLength(started);
    }
    expect((await f.planOf(OTHER))?.overlapWith).toBeNull();
  });

  it("AFK でない人の PR・Approve の要らない PR・ほかの App の答えの PR は、今までどおり直す", async () => {
    for (const { away, ...o } of [
      { away: "dev-z" },
      { away: "dev-a", approval: "success" },
      { away: "dev-a", app: APP + 1 },
    ]) {
      await env.DB.exec("DELETE FROM afk");
      const f = await Factory.create("live");
      await leave(away, f.now);
      await conflicted(f, o);
      expect(asked(f), JSON.stringify({ away, ...o })).toBe(1);
    }
  });

  it("置いている間に Approve されるか、担当者が替わると、突き合わせを待たずに直す", async () => {
    const approved = (f: Factory) => {
      answer(f, "success");
      return runInDurableObject(f.stub, (d: Director) => d.draftCheck({ approved: PR(HELD) }));
    };
    const handed = (f: Factory) => assigned(f, HELD, ["dev-b"]);
    for (const change of [approved, handed]) {
      await env.DB.exec("DELETE FROM afk");
      const f = await Factory.create("live");
      await leave("dev-a", f.now);
      await conflicted(f);
      expect(asked(f)).toBe(0);
      await f.advance(5 * MIN);
      await change(f);
      await f.advance(2 * MIN);
      await f.settle();
      expect(asked(f), change.name).toBe(1);
    }
  });
});

describe("GET /state の afk", () => {
  it("済んでいない Issue の担当者のうち、今 AFK の人と、いつからか・いつまでかを返す", async () => {
    const f = await Factory.create("live");
    const since = f.now;
    await leave("dev-a", since, since + 600 * MIN);
    await leave("dev-b", since);
    await leave("dev-x", since);
    await begin(f, ISSUE, ["Dev-A", "dev-c"]);
    await begin(f, OTHER, ["dev-b"]);
    expect(await shownAfk(f), "担当者でない人は出さない").toEqual([
      { login: "dev-a", since, until: since + 600 * MIN },
      { login: "dev-b", since, until: null },
    ]);

    await runInDurableObject(f.stub, (_director, state) => {
      state.storage.sql.exec("UPDATE plan_issues SET turn = 'done' WHERE issue = ?", ISSUE);
    });
    expect(await shownAfk(f), "済んだ Issue の担当者は出さない").toEqual([
      { login: "dev-b", since, until: null },
    ]);
  });

  it("だれも AFK でなければ空の並び、読めなければ null", async () => {
    const f = await Factory.create("live");
    await begin(f, ISSUE, ["dev-a"]);
    expect(await shownAfk(f)).toEqual([]);
    expect(await withoutTable(() => shownAfk(f))).toBeNull();

    await leave("dev-a", f.now);
    expect(await peopleOf(f), "表が読めれば、次から出す").toHaveLength(1);
  });
});
