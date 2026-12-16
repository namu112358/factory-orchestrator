/**
 * 使用量の上限で休んだアカウントを見分け、同じ人のもう 1 つのアカウントの口に移る（Issue #308）。
 * 受け口から指揮・起動の受け手・/claim まで流す。外は偽の /fire（口ごとに分ける）と偽の GitHub だけ。
 * ログイン名・URL・トークン・アカウントの名前はすべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { START_DEADLINE_MS } from "../../src/core/rules.ts";
import { handleState } from "../../src/state.ts";
import { clearRecords, Factory, MIN, rows } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";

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

/** dev-a が implement:auto と status:ready を付ける（着手の合図がそろう） */
async function start(f: Factory, issue: number) {
  const at = f.now;
  f.github.addLabel(issue, "implement:auto");
  f.github.addLabel(issue, "status:ready");
  await f.webhook(labeled(issue, "implement:auto", at, "dev-a"));
  await f.webhook(labeled(issue, "status:ready", at + 1, "dev-a", ["implement:auto"]));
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
    expect(f.github.labelsOf(30833)).not.toContain("needs:help");

    // いちばん早く解ける a1 の休みの終わりに、係が自分で 1 つめのアカウントの口で起動する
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
