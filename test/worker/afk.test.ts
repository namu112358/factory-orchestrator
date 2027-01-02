/**
 * 人が離れている間（AFK）の状態を、オーケストレーターが D1 から読む（src/director/afk-store.ts）。ログイン名はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { testAppPem } from "./support/app-key.ts";
import { awaitMarkOf, deliver, opened, ownerApproves } from "./support/attended.ts";
import { Factory } from "./support/factory.ts";
import { HOUR, MIN } from "./support/inputs.ts";
import { approvable, checks, fires, GO, label, PR, pullOf, SHA } from "./support/plan-flow.ts";
import { count, leave, startEachTestClean } from "./support/records.ts";

const ISSUE = 23041;
const OTHER = 23042;
/** PR が Approve を待つ Issue */
const HELD = 23051;
const APP = 12345;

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

function answer(f: Factory, conclusion: string, app = APP): void {
  checks(f, SHA(HELD), "success");
  const named = { name: "merge-approval", status: "completed", conclusion, app: { id: app } };
  f.github.checks.get(SHA(HELD))!.push(named);
}

const approved = (f: Factory) => ownerApproves(f, pullOf(f, HELD)!);

/** 区分が軽く書き替わるなどして、Approve が要らなくなった */
const waived = (f: Factory) => {
  answer(f, "success");
  return runInDurableObject(f.stub, (d: Director) => d.draftCheck({ approved: PR(HELD) }));
};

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

  it("置いている間に Approve されるか、要らなくなるか、担当者が替わると、突き合わせを待たずに直す", async () => {
    const handed = (f: Factory) => assigned(f, HELD, ["dev-b"]);
    for (const change of [approved, waived, handed]) {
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

describe("AFK の間に Approve を待っていた PR の印", () => {
  /** HELD の PR が、衝突せずに Approve を待っている。担当者は dev-a */
  async function waiting(): Promise<Factory> {
    const f = await Factory.create("live");
    f.extraVars = { GITHUB_APP_ID: String(APP), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    f.github.issueAssignees.set(HELD, ["dev-a"]);
    await approvable(f, HELD);
    answer(f, "neutral");
    await deliver(f, pullOf(f, HELD)!);
    await f.settle();
    return f;
  }

  const markOf = (f: Factory) => awaitMarkOf(f, PR(HELD));

  const review = async (f: Factory) => {
    await label(f, HELD, [...f.github.labelsOf(HELD)]);
    await f.settle();
  };

  /** dev-a が離れ、PR が見直された */
  async function away(f: Factory, until: number | null = null): Promise<number> {
    await f.advance(MIN);
    const since = f.now;
    await leave("dev-a", since, until);
    await review(f);
    return since;
  }

  it("担当者の全員が離れている間の見直しで、印を付ける", async () => {
    const f = await waiting();
    await review(f);
    expect(await markOf(f), "だれも離れていない").toBeNull();
    f.github.issueAssignees.set(HELD, ["dev-a", "dev-b"]);
    await away(f);
    expect(await markOf(f), "dev-b が残っている").toBeNull();
    const since = f.now;
    await leave("dev-b", since);
    await review(f);
    expect(await markOf(f), "遅いほうの始まり").toBe(since);
  });

  it("予定の時刻で切れ、D1 を読めず、次の AFK で行が上書きされても、印が残る", async () => {
    const f = await waiting();
    const since = await away(f, f.now + 30 * MIN);
    await f.advance(HOUR);
    await review(f);
    expect(await markOf(f), "時刻で切れた").toBe(since);
    await withoutTable(() => review(f));
    expect(await markOf(f), "読めない").toBe(since);

    await env.DB.exec("DELETE FROM afk");
    await leave("dev-a", f.now);
    await review(f);
    expect(await markOf(f), "次の AFK").toBe(since);
  });

  it("同じ AFK の間に、落ちるか、Approve されるか、要らなくなったら、突き合わせを待たずに外す", async () => {
    const broken = async (f: Factory) => {
      checks(f, SHA(HELD), "failure");
      await review(f);
    };
    for (const change of [broken, approved, waived]) {
      await env.DB.exec("DELETE FROM afk");
      const f = await waiting();
      expect(await away(f)).toBe(await markOf(f));
      await change(f);
      await f.advance(2 * MIN);
      await f.settle();
      expect(await markOf(f), change.name).toBeNull();
    }
  });

  it("AFK が終わった後でも、閉じたら、見直しを待たずに外す", async () => {
    const f = await waiting();
    const since = await away(f, f.now + 30 * MIN);
    await f.advance(HOUR);
    expect(await markOf(f)).toBe(since);
    await deliver(f, Object.assign(pullOf(f, HELD)!, { state: "closed" }), "closed");
    expect(await markOf(f)).toBeNull();
  });
});

describe("AFK の始まりの見直し", () => {
  /** 衝突せずに Approve を待っている PR があり、離れる前の見直しが済んでいる。担当者は logins */
  async function waiting(logins: string[]): Promise<Factory> {
    const f = await Factory.create("live");
    f.extraVars = { GITHUB_APP_ID: String(APP), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    await approvable(f, HELD);
    answer(f, "neutral");
    await deliver(f, pullOf(f, HELD)!);
    await assigned(f, HELD, logins);
    await f.settle();
    return f;
  }

  /** HELD とは関係のない Issue の出来事で、アラームを動かす */
  async function alarm(f: Factory): Promise<void> {
    await f.advance(MIN);
    await begin(f, OTHER, ["dev-c"]);
  }

  async function goes(f: Factory, login: string): Promise<number> {
    await f.advance(MIN);
    const since = f.now;
    await leave(login, since);
    return since;
  }

  const started = (issue = HELD) =>
    count("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ? AND cause = 'afk-started'", issue);

  it("離れる前から待っていた PR を、始まりを最初に見たアラームで 1 回だけ見直し、印を付ける", async () => {
    const f = await waiting(["dev-a"]);
    await alarm(f);
    expect(await started(), "だれも離れていない").toBe(0);

    const since = await goes(f, "dev-a");
    await alarm(f);
    expect([await awaitMarkOf(f, PR(HELD)), await started()]).toEqual([since, 1]);

    await alarm(f);
    expect(await started(), "同じ AFK では積み直さない").toBe(1);
    await goes(f, "dev-z");
    await alarm(f);
    expect(await started(), "担当でない人が離れた").toBe(1);

    await withoutTable(() => alarm(f));
    await alarm(f);
    expect(await started(), "D1 を読めない間に、見たことを忘れない").toBe(1);

    await env.DB.exec("DELETE FROM afk");
    await goes(f, "dev-a");
    await alarm(f);
    expect(await started(), "次の AFK").toBe(2);
  });

  it("担当者が残っている PR は積まず、最後の 1 人が離れたときに積む", async () => {
    const f = await waiting(["dev-a", "dev-b"]);
    await goes(f, "dev-a");
    await alarm(f);
    expect([await awaitMarkOf(f, PR(HELD)), await started()]).toEqual([null, 0]);
    const since = await goes(f, "dev-b");
    await alarm(f);
    expect([await awaitMarkOf(f, PR(HELD)), await started()]).toEqual([since, 1]);
  });

  it("会話で進めた PR は、担当者が離れたときと、台帳で分からないときに積み、ほかの人が担当なら積まない", async () => {
    const f = await Factory.create("live");
    const [mine, unknown, others] = [72_001, 72_002, 72_003];
    await opened(f, mine, { assignees: ["dev-a"] });
    await opened(f, unknown, { assignees: [] });
    await opened(f, others, { assignees: ["dev-c"] });
    await f.settle();
    await runInDurableObject(f.stub, (_director, { storage }) => {
      storage.sql.exec("DELETE FROM issue_owners WHERE issue = ?", unknown);
    });
    await goes(f, "dev-a");
    await alarm(f);
    expect([await started(mine), await started(unknown), await started(others)]).toEqual([1, 1, 0]);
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
