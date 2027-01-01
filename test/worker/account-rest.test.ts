/**
 * 使用量の上限で休んだアカウントを見分け、同じ人のもう 1 つのアカウントの口に移る。
 * 受け口からオーケストレーター・起動の受け手・/claim まで流す。外は偽の /fire（口ごとに分ける）と偽の GitHub だけ。
 * ログイン名・URL・トークン・アカウントの名前はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { initAccountRestTables } from "../../src/dispatch/account-rest-store.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import { START_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import type { RestNotice, SlackNotice } from "../../src/slack/core/slack.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { Factory } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { MIN } from "./support/inputs.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const URL_1 = "https://fire-1.invalid/v1/claude_code/routines/trig_1/fire";
const URL_2 = "https://fire-2.invalid/v1/claude_code/routines/trig_2/fire";

/** dev-a が 2 つのアカウント（a1・a2）に 1 つずつ口を持つ。休みは 60 分（既定）。枠は広くして、関門で待たせない */
const TWO = {
  ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
    { url: URL_1, token: "test-token-1", account: "a1" },
    { url: URL_2, token: "test-token-2", account: "a2" },
  ]),
  WIP_LIMIT_PER_OWNER: "9",
};

const REST_MS = 60 * MIN;

const iso = (t: number) => new Date(t).toISOString();

const labeled = (
  issue: number,
  label: string,
  at: number,
  sender: string,
  others: string[] = [],
) => ({
  event: "issues",
  payload: {
    action: "labeled",
    issue: {
      number: issue,
      updated_at: iso(at),
      labels: [label, ...others].map((name) => ({ name })),
      user: { login: sender },
    },
    label: { name: label },
    sender: { login: sender },
  },
});

/** dev-a が next:implement を付ける（着手の合図） */
async function start(f: Factory, issue: number) {
  const at = f.now;
  f.github.addLabel(issue, "next:implement");
  f.github.issueAssignees.set(issue, ["dev-a"]);
  await f.webhook(labeled(issue, "next:implement", at, "dev-a"));
  await f.settle();
}

/** 口ごとの偽の /fire を置く */
function setup(f: Factory): [FakeFire, FakeFire] {
  f.extraVars = { ...TWO };
  const p1 = new FakeFire();
  const p2 = new FakeFire();
  f.fireByUrl.set(URL_1, p1);
  f.fireByUrl.set(URL_2, p2);
  return [p1, p2];
}

/** 起動できた口（回の順） */
const firedPorts = async (issue: number) =>
  (
    await rows<{ port: string }>(
      `SELECT port FROM routine_fire_attempts WHERE issue = ${issue} AND result = 'fired'
       ORDER BY called_at, rowid`,
    )
  ).map((r) => r.port);

type StateBody = {
  accountRests: { owner: string | null; account: string; until: number; resting: boolean }[];
};

async function state(f: Factory): Promise<{ text: string; body: StateBody }> {
  const response = await handleState(
    new Request("https://worker.example/state", {
      headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
    }),
    f.workerEnv(),
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  return { text, body: JSON.parse(text) as StateBody };
}

/** 起動した回が 2 回続けて、取る知らせの来ないまま期限切れになる（その Issue は、今の決まりで人待ち expired になる） */
async function twoUnclaimed(f: Factory, issue: number) {
  await start(f, issue);
  await f.advance(START_DEADLINE_MS);
  await f.settle();
  await f.advance(START_DEADLINE_MS);
  await f.settle();
}

describe("使用量の上限で休んだアカウントの口を飛ばす", () => {
  it("取る知らせの来ない期限切れが 1 回では休みにせず、2 回続くと休みにし、2 つめのアカウントの口で起動する。/state に休みが出る", async () => {
    const f = await Factory.create("live");
    const [p1, p2] = setup(f);
    await start(f, 30801);
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    // 1 回めの期限切れでは休みにしない（出し直しも 1 つめのアカウントの口）
    expect(await firedPorts(30801)).toEqual(["login:dev-a", "login:dev-a"]);
    expect((await state(f)).body.accountRests).toEqual([]);

    await f.advance(START_DEADLINE_MS);
    await f.settle();
    const restedAt = f.now;
    const { text, body } = await state(f);
    expect(body.accountRests).toEqual([
      { owner: "dev-a", account: "a1", until: expect.any(Number), resting: true },
    ]);
    const until = body.accountRests[0]?.until ?? 0;
    expect(until).toBeGreaterThan(restedAt);
    expect(until).toBeLessThanOrEqual(restedAt + REST_MS);
    // 口の URL・トークンは出さない
    expect(text).not.toContain("invalid");
    expect(text).not.toContain("test-token");

    // 次の Issue は、休みの a1 を飛ばして a2 の口で起動する
    await start(f, 30802);
    expect(await firedPorts(30802)).toEqual(["login:dev-a#2"]);
    expect(p2.calls[0]?.authorization).toBe("Bearer test-token-2");
    expect(p1.calls).toHaveLength(2);
    expect(await f.claim(30802, 1, "session-30802")).toMatchObject({ claimed: true });
  });

  it("休みが解けた後は、1 つめのアカウントの口で起動し、取る知らせが来たら休みが消える", async () => {
    const f = await Factory.create("live");
    setup(f);
    await twoUnclaimed(f, 30811);
    const until = (await state(f)).body.accountRests[0]?.until ?? 0;
    expect(until).toBeGreaterThan(f.now);

    await f.advanceTo(until);
    // 休みの終わりを過ぎても、試して取れるまでは行を残す（resting は false）
    expect((await state(f)).body.accountRests).toEqual([
      { owner: "dev-a", account: "a1", until, resting: false },
    ]);
    await start(f, 30812);
    expect(await firedPorts(30812)).toEqual(["login:dev-a"]);
    expect(await f.claim(30812, 1, "session-30812")).toMatchObject({ claimed: true });
    await f.settle();
    expect((await state(f)).body.accountRests).toEqual([]);
  });

  it("試した回でも取る知らせが来なければ、1 回でまた休む", async () => {
    const f = await Factory.create("live");
    setup(f);
    await twoUnclaimed(f, 30821);
    const until = (await state(f)).body.accountRests[0]?.until ?? 0;
    await f.advanceTo(until);
    await start(f, 30822);
    expect(await firedPorts(30822)).toEqual(["login:dev-a"]);
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    const again = (await state(f)).body.accountRests;
    expect(again).toEqual([
      { owner: "dev-a", account: "a1", until: expect.any(Number), resting: true },
    ]);
    expect(again[0]?.until).toBeGreaterThan(until);
    // 出し直しの回は、休みの a1 を飛ばして a2 の口
    expect(await firedPorts(30822)).toEqual(["login:dev-a", "login:dev-a#2"]);
  });

  it("どのアカウントも休みなら、起動せず、人待ちにもならず、いちばん早く休みが解ける時刻に自分で起動を再開する", async () => {
    const f = await Factory.create("live");
    const [p1, p2] = setup(f);
    await twoUnclaimed(f, 30831);
    expect(await firedPorts(30831)).toEqual(["login:dev-a", "login:dev-a"]);
    await twoUnclaimed(f, 30832);
    expect(await firedPorts(30832)).toEqual(["login:dev-a#2", "login:dev-a#2"]);
    const rests = (await state(f)).body.accountRests;
    expect(rests.map((r) => [r.account, r.resting])).toEqual([
      ["a1", true],
      ["a2", true],
    ]);
    const earliest = Math.min(...rests.map((r) => r.until));
    const calls = p1.calls.length + p2.calls.length;

    await start(f, 30833);
    expect(await firedPorts(30833)).toEqual([]);
    expect(p1.calls.length + p2.calls.length).toBe(calls);
    expect(await f.planOf(30833)).toMatchObject({
      turn: "waiting",
      job: "implement",
      wait: null,
    });
    expect(f.github.labelsOf(30833)).not.toContain("state:needs-help");

    // いちばん早く解ける a1 の休みの終わりに、オーケストレーターが自分で 1 つめのアカウントの口で起動する
    await f.advanceTo(earliest);
    await f.settle();
    expect(await firedPorts(30833)).toEqual(["login:dev-a"]);
    expect(await f.planOf(30833)).toMatchObject({ turn: "ai", run: 1 });
  });
});

describe("account を書かない人は今と同じ", () => {
  it("取る知らせの来ない期限切れが続いても休みを作らず、同じ口で起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
        { url: URL_1, token: "test-token-1" },
        { url: URL_2, token: "test-token-2" },
      ]),
      WIP_LIMIT_PER_OWNER: "9",
    };
    await twoUnclaimed(f, 30841);
    expect((await state(f)).body.accountRests).toEqual([]);
    await start(f, 30842);
    expect(await firedPorts(30842)).toEqual(["login:dev-a"]);
  });
});

/** オーケストレーターが知らせのキューに渡す口を差し替え、渡した休みの知らせを箱に入れる（人待ちの DM は数えない） */
async function restBox(f: Factory) {
  const box = { notices: [] as RestNotice[], restCalls: 0 };
  await runInDurableObject(f.stub, (instance: Director) => {
    (instance as unknown as { notify: (n: SlackNotice[]) => Promise<void> }).notify = (notices) =>
      promiseOf(() => {
        const rests = notices.filter((n): n is RestNotice => n.kind === "rest");
        if (rests.length > 0) box.restCalls++;
        box.notices.push(...rests);
      });
  });
  return box;
}

/** オーケストレーターの全部休みの行 */
const restSpells = (f: Factory) =>
  runInDurableObject(f.stub, (_instance: Director, ds) =>
    ds.storage.sql
      .exec<{ owner: string; id: string; queued: number }>(
        "SELECT owner, id, queued FROM rest_notices ORDER BY owner",
      )
      .toArray(),
  );

const restRows = async () =>
  (
    await env.DB.prepare(
      "SELECT id, kind, issue, result, detail FROM slack_notices WHERE kind = 'rest' ORDER BY id",
    ).all()
  ).results;

describe("どのアカウントも休みになったら、持ち主に 1 回だけ知らせる（Issue #326）", () => {
  it("全部休みに入ったとき 1 回だけ渡し、休みが続く間（見直し・試した回の失敗で休みが延びる）は 2 回めを出さない", async () => {
    const f = await Factory.create("live");
    setup(f);
    const box = await restBox(f);
    await twoUnclaimed(f, 32601);
    // 1 つめのアカウントだけの休みでは知らせない
    expect(box.notices).toEqual([]);
    expect(await restSpells(f)).toEqual([]);

    await start(f, 32602);
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    await f.advance(START_DEADLINE_MS);
    const allAt = f.now;
    await f.settle();
    const rests = (await state(f)).body.accountRests;
    expect(rests.map((r) => r.account)).toEqual(["a1", "a2"]);
    const earliest = Math.min(...rests.map((r) => r.until));
    expect(box.notices).toEqual([
      {
        kind: "rest",
        id: expect.stringMatching(/^account-rest:dev-a:\d+$/u),
        owner: "dev-a",
        until: earliest,
      },
    ]);
    const id = box.notices[0]?.id ?? "";
    const since = Number(id.split(":").at(-1));
    expect(since).toBeGreaterThan(allAt - START_DEADLINE_MS);
    expect(since).toBeLessThanOrEqual(f.now);
    expect(await restSpells(f)).toEqual([{ owner: "dev-a", id, queued: 1 }]);

    // 見直しをくり返しても 2 回めは出ない
    await start(f, 32603);
    await f.settle();
    expect(box.restCalls).toBe(1);

    // 休みの終わりに試した回も取る知らせが来ず、休みが延びても 2 回めは出ない
    await f.advanceTo(earliest);
    await f.settle();
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    const later = (await state(f)).body.accountRests;
    expect(later.map((r) => r.account)).toEqual(["a1", "a2"]);
    expect(Math.max(...later.map((r) => r.until))).toBeGreaterThan(earliest);
    expect(box.restCalls).toBe(1);
    expect(box.notices.map((n) => n.id)).toEqual([id]);
  });

  it("どれかの休みが解けた後に、また全部休みになると、新しい ID で 1 回出る", async () => {
    const f = await Factory.create("live");
    setup(f);
    const box = await restBox(f);
    await twoUnclaimed(f, 32611);
    await twoUnclaimed(f, 32612);
    expect(box.notices).toHaveLength(1);
    const first = box.notices[0]?.id;
    const rests = (await state(f)).body.accountRests;
    const latest = Math.max(...rests.map((r) => r.until));

    // どちらの休みの終わりも過ぎた後、1 つめのアカウントの口で起動した回が取れて、a1 の休みが解ける
    await f.advanceTo(latest);
    await start(f, 32613);
    expect(await firedPorts(32613)).toEqual(["login:dev-a"]);
    expect(await f.claim(32613, 1, "session-32613")).toMatchObject({ claimed: true });
    await f.settle();
    expect((await state(f)).body.accountRests.map((r) => r.account)).toEqual(["a2"]);
    expect(await restSpells(f)).toEqual([]);
    expect(box.notices).toHaveLength(1);

    // a1 がまた休みになる（a2 は終わりを過ぎても行が残るので休みとして数える）→ 新しい ID で 1 回
    await twoUnclaimed(f, 32614);
    expect((await state(f)).body.accountRests.map((r) => r.account)).toEqual(["a1", "a2"]);
    expect(box.notices).toHaveLength(2);
    expect(box.notices[1]?.id).not.toBe(first);
    expect(box.notices[1]).toMatchObject({ kind: "rest", owner: "dev-a" });
  });

  it("知らせのキューに渡せなければ、行を残して次に渡し直す（同じ ID）", async () => {
    const f = await Factory.create("live");
    setup(f);
    const box = { ids: [] as string[], fail: true };
    await runInDurableObject(f.stub, (instance: Director) => {
      (instance as unknown as { notify: (n: SlackNotice[]) => Promise<void> }).notify = (notices) =>
        promiseOf(() => {
          if (box.fail) throw new Error("知らせのキューに渡せない（試験）");
          for (const n of notices) if (n.kind === "rest") box.ids.push(n.id);
        });
    });
    await twoUnclaimed(f, 32621);
    await twoUnclaimed(f, 32622);
    expect(box.ids).toEqual([]);
    const [spell] = await restSpells(f);
    expect(spell).toMatchObject({ owner: "dev-a", queued: 0 });
    box.fail = false;
    await start(f, 32623);
    await f.settle();
    expect(box.ids).toEqual([spell?.id]);
    expect(await restSpells(f)).toEqual([{ owner: "dev-a", id: spell?.id, queued: 1 }]);
  });

  it("影では送らず、送るはずだった記録を D1 に残す（skipped・not-live）", async () => {
    const f = await Factory.create("live");
    setup(f);
    const box = await restBox(f);
    await twoUnclaimed(f, 32631);
    // 2 つめのアカウントの 2 回めの起動まで live で進め、期限切れを影で受ける
    await start(f, 32632);
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    expect(await firedPorts(32632)).toEqual(["login:dev-a#2", "login:dev-a#2"]);
    f.mode = "shadow";
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    expect((await state(f)).body.accountRests.map((r) => r.account)).toEqual(["a1", "a2"]);
    expect(box.notices).toEqual([]);
    const [spell] = await restSpells(f);
    expect(spell).toMatchObject({ owner: "dev-a", queued: 1 });
    expect(spell?.id).toMatch(/^account-rest:dev-a:\d+$/u);
    expect(await restRows()).toEqual([
      { id: spell?.id, kind: "rest", issue: null, result: "skipped", detail: "not-live" },
    ]);
  });

  it("account を書かない人は、休みにならないので知らせない", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([{ url: URL_1, token: "test-token-1" }]),
      WIP_LIMIT_PER_OWNER: "9",
    };
    const box = await restBox(f);
    await twoUnclaimed(f, 32641);
    expect(box.notices).toEqual([]);
    expect(await restSpells(f)).toEqual([]);
  });
});

describe("アカウントの名前の書き方", () => {
  it("名前がメールアドレスなら、大文字と小文字の違いは同じアカウントとして休ませ、/state・知らせ・起動の依頼・記録にはそのまま出さない", async () => {
    const logs = (["log", "warn", "error", "info"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const f = await Factory.create("live");
    const [p1] = setup(f);
    f.extraVars = {
      ...TWO,
      ROUTINE_FIRE_PORTS_DEV_A: TWO.ROUTINE_FIRE_PORTS_DEV_A.replace(
        '"a1"',
        '"Mail.User@example.com"',
      ).replace('"a2"', '"mail.user@example.com"'),
    };
    const box = await restBox(f);
    await twoUnclaimed(f, 32621);
    expect(box.notices).toHaveLength(1);
    const { text, body } = await state(f);
    expect(body.accountRests.map((r) => r.account)).toEqual(["ma…@…"]);
    const seen = JSON.stringify([text, box.notices, p1.calls, logs.map((l) => l.mock.calls)]);
    expect(seen).not.toMatch(/mail\.user/iu);
    for (const log of logs) log.mockRestore();
  });

  it("名前を小文字にそろえる前に書いた行も、起こし直した後は、今の名前の行として扱う", async () => {
    const f = await Factory.create("live");
    const accounts = await runInDurableObject(f.stub, (_instance: Director, ds) => {
      const { sql } = ds.storage;
      sql.exec("INSERT INTO account_rests VALUES ('dev-a', 'Main', 2, 1), ('dev-a', 'sub', 3, 1)");
      sql.exec("INSERT INTO run_ports VALUES (1, 1, 'login:dev-a', 'dev-a', 'Main', 1, NULL)");
      initAccountRestTables(sql);
      return {
        rests: sql.exec("SELECT account, until FROM account_rests ORDER BY account").toArray(),
        runs: sql.exec("SELECT account FROM run_ports").toArray(),
      };
    });
    expect(accounts).toEqual({
      rests: [
        { account: "main", until: 2 },
        { account: "sub", until: 3 },
      ],
      runs: [{ account: "main" }],
    });
  });

  it("起動した口の記録は、7 日を過ぎた行だけを、次に起動できたときに消す", async () => {
    const f = await Factory.create("live");
    setup(f);
    const week = 7 * 24 * 60 * MIN;
    await runInDurableObject(f.stub, (_instance: Director, ds) => {
      const add = "INSERT INTO run_ports VALUES (?, 1, 'login:dev-a', 'dev-a', 'a1', ?, 'claimed')";
      ds.storage.sql.exec(add, 1, f.now - week - 1);
      // 起動し終えるまでに時計が進む分を空ける
      ds.storage.sql.exec(add, 2, f.now - week + MIN);
    });
    await start(f, 23581);
    const issues = await runInDurableObject(f.stub, (_instance: Director, ds) =>
      ds.storage.sql.exec("SELECT issue FROM run_ports ORDER BY issue").toArray(),
    );
    expect(issues).toEqual([{ issue: 2 }, { issue: 23581 }]);
  });
});
