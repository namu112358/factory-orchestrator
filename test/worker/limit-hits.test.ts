/**
 * 書き込みの上限（絞り・溜め置き・1 時間のペース）に当たった履歴が、毎時の控え（D1 の issue_snapshots）から後で読めること。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { parseSnapshot } from "../../src/flow/core/issue-snapshot.ts";
import { publishIssues } from "../../src/telemetry/issue-snapshot.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { clearRecords } from "./support/records.ts";

const TODAY = "2031-01-06";
const NEXT_DAY = Date.UTC(2031, 0, 7, 1);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(async () => {
  vi.useRealTimers();
  await env.DB.exec("DELETE FROM issue_snapshots");
});

let seq = 0;
/** 細かい記録（受け口が D1 に書けなかった記録）を、オーケストレーターに積む */
const defer = (f: Factory) =>
  f.stub.defer([
    {
      sql: `INSERT INTO session_signals (kind, session_id, hook, at, received_at, repository)
            VALUES ('alive', ?, 'PostToolUse', 1, 1, 'test')`,
      params: [`hit-${++seq}`],
    },
  ]);

const publish = (f: Factory) => publishIssues(f.workerEnv(), { issueMeta: [], issueLabels: [] });

const published = async () => {
  const row = await env.DB.prepare("SELECT snapshot FROM issue_snapshots").first<{
    snapshot: string;
  }>();
  return parseSnapshot(row?.snapshot ?? null);
};

/** 今日の書き込みの割合を 1 にして、次の合図の終わりで絞りに入れる */
async function throttleNow(f: Factory): Promise<void> {
  await f.stub.receive({ deliveryId: `hit-${++seq}`, issue: 3311, event: null });
  const written = (await f.stub.sqlUsage()).rowsWritten;
  f.extraVars = { DIRECTOR_ROWS_WRITTEN_LIMIT: String(written) };
  await f.stub.d1Status();
}

const sqlOf = <T>(f: Factory, read: (sql: SqlStorage) => T) =>
  runInDurableObject(f.stub, (_instance, state) => read(state.storage.sql));

describe("上限に当たった履歴（Issue #2338）", () => {
  it("当たっていなければ空", async () => {
    const f = await Factory.create("live");
    await publish(f);
    expect((await published())?.limitHits).toEqual([]);
  });

  it("絞りに入った時刻と、止めたもの・捨てた数が、日が替わって絞りの印が消えた後も読める", async () => {
    const f = await Factory.create("live");
    const at = f.now;
    await throttleNow(f);
    vi.setSystemTime(at + MIN);
    await defer(f);
    await defer(f);

    f.extraVars = {};
    vi.setSystemTime(NEXT_DAY);
    await f.stub.d1Status();
    expect(await sqlOf(f, (sql) => sql.exec("SELECT 1 FROM throttle").toArray())).toEqual([]);
    await publish(f);
    expect((await published())?.limitHits).toEqual([
      {
        day: TODAY,
        limit: "throttle",
        at,
        effect: "dropped",
        targets: ["fine-records", "sql-usage"],
        dropped: 2,
      },
    ]);
  });

  it("溜め置きの上限に D1 に書けない間に当たった分も、最初に当たった時刻で、戻った後の控えに入る", async () => {
    const f = await Factory.create("live");
    f.extraVars = { DIRECTOR_OUTBOX_LIMIT: "1" };
    f.workerDbDown = true;
    f.directorDbDown = true;
    await defer(f);
    const at = f.now;
    await defer(f);
    vi.setSystemTime(at + MIN);
    await defer(f);
    await expect(publish(f), "書けない間は、控えを置けない").rejects.toThrow();
    expect(
      await runInDurableObject(f.stub, (d: Director) => d.limitHits()),
      "書けない間も、オーケストレーターには残っている",
    ).toMatchObject([{ limit: "outbox", at, dropped: 2 }]);

    f.workerDbDown = false;
    f.directorDbDown = false;
    vi.setSystemTime(NEXT_DAY);
    await publish(f);
    expect((await published())?.limitHits).toEqual([
      { day: TODAY, limit: "outbox", at, effect: "dropped", targets: ["fine-records"], dropped: 2 },
    ]);
  });

  it("1 時間のペースで待たせたことは、捨てた数 0 で残り、同じ日に何度当たっても最初の時刻のまま", async () => {
    const f = await Factory.create("live");
    f.extraVars = { D1_WRITE_ROWS_PER_HOUR: "1" };
    await defer(f);
    await defer(f);
    const first = await f.alarmAt();
    await f.advanceTo(first!);
    const at = f.now;
    expect(await f.alarmAt(), "次の時間帯まで待たせた").toBeGreaterThan(at);
    await defer(f);
    await f.advanceTo((await f.alarmAt())!);
    expect(f.now).toBeGreaterThan(at);

    vi.setSystemTime(NEXT_DAY);
    await publish(f);
    expect((await published())?.limitHits).toEqual([
      { day: TODAY, limit: "pace", at, effect: "delayed", targets: ["d1-writes"], dropped: 0 },
    ]);
  });

  it("控えに入れるのは、新しい 30 日分", async () => {
    const f = await Factory.create("live");
    const days = Array.from({ length: 31 }, (_, i) => `2030-12-${String(i + 1).padStart(2, "0")}`);
    await sqlOf(f, (sql) => {
      for (const day of days)
        sql.exec("INSERT INTO outbox_drops (day, paced_at) VALUES (?, 1)", day);
    });
    await publish(f);
    expect((await published())?.limitHits?.map((hit) => hit.day)).toEqual(
      days.toReversed().slice(0, 30),
    );
  });

  it("配り直しの直後で、履歴を返す関数がまだ無くても、控えは置く", async () => {
    const f = await Factory.create("live");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const working = f.workerEnv();
    const older = new Proxy(working.DIRECTOR.getByName(""), {
      get: (target, key) =>
        key === "limitHits"
          ? () => Promise.reject(new TypeError("The RPC receiver does not implement the method"))
          : Reflect.get(target, key),
    });
    const DIRECTOR = { getByName: () => older } as unknown as Env["DIRECTOR"];
    await publishIssues(
      { ...working, DIRECTOR },
      { issueMeta: [{ issue: 3312, title: "題", people: [] }], issueLabels: [] },
    );
    const snapshot = await published();
    expect(snapshot?.issues).toMatchObject([{ issue: 3312 }]);
    expect(snapshot?.limitHits, "当たっていない（空）とは分ける").toBeNull();
    expect(logged.mock.calls.map(([message]) => message as string)).toEqual([
      "書き込みの上限に当たった履歴を読めませんでした",
    ]);
    logged.mockRestore();
  });

  it("前の版の outbox_drops に列を足し、前に捨てた数は時刻なしで残す。絞りの途中で配っても、入った時刻が残る", async () => {
    const f = await Factory.create("live");
    const at = f.now;
    await throttleNow(f);
    await sqlOf(f, (sql) => {
      sql.exec("DROP TABLE outbox_drops");
      sql.exec(`CREATE TABLE outbox_drops (
        day TEXT PRIMARY KEY,
        over_limit INTEGER NOT NULL DEFAULT 0,
        throttled INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID`);
      sql.exec("INSERT INTO outbox_drops (day, over_limit, throttled) VALUES ('2031-01-05', 4, 0)");
    });
    await f.restart();
    vi.setSystemTime(at + MIN);
    await defer(f);
    await publish(f);
    expect((await published())?.limitHits).toMatchObject([
      { day: TODAY, limit: "throttle", at, dropped: 1 },
      { day: "2031-01-05", limit: "outbox", at: null, dropped: 4 },
    ]);
  });
});
