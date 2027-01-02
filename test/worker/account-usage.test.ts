/** 回から届いた使用量を、起動した口のアカウントごとに残す（POST /usage）。名前と URL はすべて作り物 */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { expect, it, vi } from "vitest";

import { sha256 } from "../../src/dispatch/claim-store.ts";
import { AI_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import worker from "../../src/index.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { GO, label } from "./support/plan-flow.ts";
import { rows, startEachTestClean } from "./support/records.ts";

startEachTestClean();

const port = (n: number, account?: string) => ({
  url: `https://fire-${n}.invalid/v1/claude_code/routines/trig_${n}/fire`,
  token: `test-token-${n}`,
  ...(account === undefined ? {} : { account }),
});

/** dev-a と dev-b が、同じ名前のアカウントの口を持つ。dev-c の口には account が無い */
const PORTS = {
  GITHUB_REPOSITORY: "Example-Owner/Repo",
  ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([port(1, "Main")]),
  ROUTINE_FIRE_PORTS_DEV_B: JSON.stringify([port(2, "main")]),
  ROUTINE_FIRE_PORTS_DEV_C: JSON.stringify([port(3)]),
  WIP_LIMIT_PER_OWNER: "9",
};

async function create(): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = { ...PORTS };
  return f;
}

/** owner の口で回 1 を起動して取り、合言葉を返す */
async function claimed(f: Factory, issue: number, owner: string): Promise<string> {
  f.github.issueAssignees.set(issue, [owner]);
  await label(f, issue, GO);
  await f.settle();
  const { token } = await f.claim(issue, 1, `session-${issue}`);
  if (!token) throw new Error("回を取れませんでした（試験）");
  return token;
}

const inMinutes = (minutes: number) => Math.floor(Date.now() / 1000) + minutes * 60;
const windows = (utilization = 0.42) => ({
  five_hour: { utilization, resetsAt: inMinutes(60) },
  seven_day: { utilization: 0.1, resetsAt: inMinutes(600) },
});

async function send(
  f: Factory,
  token: string | null,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const ctx = createExecutionContext();
  const request = new Request("https://worker.example/usage", {
    method: "POST",
    headers: token === null ? {} : { "x-factory-done-token": token },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }) as Request<unknown, IncomingRequestCfProperties>;
  const response = await worker.fetch(request, f.workerEnv(), ctx);
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: await response.json() };
}

const kept = () =>
  rows(
    `SELECT repository, owner, account, usage_window, utilization, resets_at, read_at
     FROM account_usages ORDER BY owner, account, usage_window`,
  );

it("使用量を、起動した口の持ち主とアカウントごとに残し、次の知らせで最新の値に替える", async () => {
  const f = await create();
  const a = await claimed(f, 21941, "dev-a");
  const b = await claimed(f, 21942, "dev-b");
  // 本文で名乗った持ち主とアカウントは使わない
  const sent = { issue: 21941, run: 1, owner: "dev-b", account: "other", windows: windows() };
  expect(await send(f, a, sent)).toEqual({
    status: 200,
    body: { recorded: ["five_hour", "seven_day"] },
  });
  const five = { five_hour: { utilization: 0.9, resetsAt: inMinutes(30) } };
  await send(f, b, { issue: 21942, run: 1, windows: five });
  const first = Date.now();
  const row = (owner: string, window: string, utilization: number, minutes: number) => ({
    repository: "example-owner/repo",
    owner,
    account: "main",
    usage_window: window,
    utilization,
    resets_at: (Math.floor(first / 1000) + minutes * 60) * 1000,
    read_at: first,
  });
  expect(await kept()).toEqual([
    row("dev-a", "five_hour", 0.42, 60),
    row("dev-a", "seven_day", 0.1, 600),
    row("dev-b", "five_hour", 0.9, 30),
  ]);

  vi.setSystemTime(first + MIN);
  const again = { five_hour: windows(0.5).five_hour, seven_day: { utilization: 7 } };
  expect((await send(f, a, { issue: 21941, run: 1, windows: again })).body).toEqual({
    recorded: ["five_hour"],
  });
  expect(await kept()).toEqual([
    { ...row("dev-a", "five_hour", 0.5, 61), read_at: first + MIN },
    row("dev-a", "seven_day", 0.1, 600),
    row("dev-b", "five_hour", 0.9, 30),
  ]);

  // 今ある行より古い時刻に読んだ値では、上書きしない
  vi.setSystemTime(first);
  expect((await send(f, a, { issue: 21941, run: 1, windows: windows(0.2) })).body).toEqual({
    recorded: ["seven_day"],
  });
  expect((await kept())[0]).toMatchObject({ utilization: 0.5 });
});

it("先に届いた知らせの確かめが、後に届いた知らせより遅く終わっても、後に届いた値が残る", async () => {
  const f = await create();
  const a = await claimed(f, 21950, "dev-a");
  const run = { issue: 21950, run: 1 };
  const { stub } = f;
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const runAccount = async (query: Parameters<typeof stub.runAccount>[0]) => {
    asked.resolve();
    await gate.promise;
    return stub.runAccount(query);
  };
  f.stub = new Proxy(stub, {
    get: (target, key) => (key === "runAccount" ? runAccount : Reflect.get(target, key)),
  });
  const earlier = send(f, a, { ...run, windows: windows(0.2) });
  await asked.promise;
  f.stub = stub;

  vi.setSystemTime(Date.now() + MIN);
  const both = { recorded: ["five_hour", "seven_day"] };
  expect((await send(f, a, { ...run, windows: windows(0.9) })).body).toEqual(both);
  const latest = await kept();
  gate.resolve();
  expect(await earlier).toEqual({ status: 200, body: { recorded: [] } });
  expect(await kept()).toEqual(latest);
  expect(latest[0]).toMatchObject({ utilization: 0.9, read_at: Date.now() });
});

it("起動した口のアカウントは、その回の合言葉で聞いたときだけ答える", async () => {
  const f = await create();
  const a = await claimed(f, 21949, "dev-a");
  const ask = async (token: string) =>
    f.stub.runAccount({ issue: 21949, run: 1, given: await sha256(token) });
  expect(await ask(a)).toEqual({
    owner: "current",
    account: { owner: "dev-a", account: "main" },
  });
  expect(await ask("wrong")).toBeNull();
});

it("合言葉が無い・違う・別の回のものなら 401 で、何も残さない", async () => {
  const f = await create();
  const a = await claimed(f, 21943, "dev-a");
  const body = { issue: 21943, run: 1, windows: windows() };
  expect((await send(f, null, body)).status).toBe(401);
  expect((await send(f, "wrong", body)).status).toBe(401);
  expect((await send(f, a, { ...body, run: 2 })).status).toBe(401);
  expect(await kept()).toEqual([]);
});

it("終わりを受けた回・止め札の間は 409 stale で、何も残さない", async () => {
  const f = await create();
  const a = await claimed(f, 21944, "dev-a");
  const body = { issue: 21944, run: 1, windows: windows() };
  f.extraVars = { ...PORTS, DIRECTOR_MODE: "paused" };
  expect(await send(f, a, body)).toMatchObject({ status: 409, body: { reason: "stale" } });
  expect((await send(f, "wrong", body)).status).toBe(401);
  f.extraVars = { ...PORTS };
  expect(await f.done(21944, 1, "failed", a)).toBe(200);
  expect(await send(f, a, body)).toMatchObject({ status: 409, body: { reason: "stale" } });
  expect(await kept()).toEqual([]);
});

it("期限切れで出し直された前の回は 409 stale で、何も残さない", async () => {
  const f = await create();
  const a = await claimed(f, 21948, "dev-a");
  await f.advance(AI_DEADLINE_MS);
  await f.settle();
  expect(await f.planOf(21948)).toMatchObject({ run: 2 });
  const body = { issue: 21948, run: 1, windows: windows() };
  expect(await send(f, a, body)).toMatchObject({ status: 409, body: { reason: "stale" } });
  expect(await kept()).toEqual([]);
});

it("値が無い・形が違うときは 200 で何も残さず、本文を読めないときは 400 にする", async () => {
  const f = await create();
  const a = await claimed(f, 21945, "dev-a");
  const run = { issue: 21945, run: 1 };
  for (const given of [undefined, null, {}, [], { five_hour: null, seven_day: {} }]) {
    expect(await send(f, a, { ...run, windows: given })).toEqual({
      status: 200,
      body: { recorded: [] },
    });
  }
  expect((await send(f, a, "{")).status).toBe(400);
  expect((await send(f, a, { issue: 0, run: 1, windows: windows() })).status).toBe(400);
  expect(await kept()).toEqual([]);
});

it("account の名前が無い口の回では、誤りにせず、残さない", async () => {
  const f = await create();
  const c = await claimed(f, 21946, "dev-c");
  expect(await send(f, c, { issue: 21946, run: 1, windows: windows() })).toEqual({
    status: 200,
    body: { recorded: [] },
  });
  expect(await kept()).toEqual([]);
});

it("D1 に書けないとき（表が無いときも）は 503 で答え、回はそのまま続けられる", async () => {
  const f = await create();
  const a = await claimed(f, 21947, "dev-a");
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  f.workerDbDown = true;
  f.d1Error = "D1_ERROR: no such table: account_usages";
  const body = { issue: 21947, run: 1, windows: windows() };
  expect(await send(f, a, body)).toMatchObject({ status: 503, body: { reason: "not-stored" } });
  expect(logged).toHaveBeenCalled();
  logged.mockRestore();
  f.workerDbDown = false;
  expect(await f.done(21947, 1, "failed", a)).toBe(200);
});
