/**
 * 人が離れている間（AFK）の状態を、オーケストレーターが D1 から読む（src/director/afk-store.ts）。ログイン名はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { fires, GO, label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const ISSUE = 23041;
const OTHER = 23042;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const leave = (login: string, since: number, until: number | null = null) =>
  env.DB.prepare("INSERT INTO afk (login, since, until) VALUES (?, ?, ?)")
    .bind(login, since, until)
    .run();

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
  const people = { sender: null, assignee: null, author: null, mark: false, assignees: logins };
  await f.stub.receive({
    deliveryId: `assign-${issue}`,
    issue,
    event: null,
    people: { ...people, at: f.now },
  });
  await f.settle();
}

/** アラームの見直しの前に読んだ控えで決めた答え */
const applies = (f: Factory, issue: number) =>
  runInDurableObject(f.stub, (director: Director) =>
    (director as unknown as { afk: { applies(i: number, now: number): boolean } }).afk.applies(
      issue,
      f.now,
    ),
  );

const peopleOf = (f: Factory) => f.stub.afkPeople();

const shownAfk = async (f: Factory) => {
  const response = await handleState(
    new Request("https://worker.example/state", {
      headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
    }),
    f.workerEnv(),
  );
  expect(response.status).toBe(200);
  return (await response.json<{ afk: unknown }>()).afk;
};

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
