/**
 * 起動の口の宛先が合わず、起動したセッションが回を取らずに断ったとき（`POST /refuse`）
 */
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import rebuildRuns from "../../queries/rebuild-runs.sql?raw";
import type { Director } from "../../src/director/director.ts";
import { sha256 } from "../../src/dispatch/claim-store.ts";
import { START_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import worker from "../../src/index.ts";
import { OWN_DIRECTOR } from "../../src/repository/core/registry.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { fires, GO, label } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Launch = { issue: number; run: number; claim_url: string; claim_token: string };
/** 新しい順 */
const launches = (f: Factory, issue: number): Launch[] =>
  fires(f, issue)
    .map((c) => JSON.parse((c.body as { text: string }).text) as Launch)
    .toReversed();

async function seed(issue: number): Promise<{ f: Factory; launch: Launch }> {
  const f = await Factory.create("live");
  await label(f, issue, GO);
  await f.settle();
  return { f, launch: launches(f, issue)[0]! };
}

const hashOf = async (token: string) => new Uint8Array(await sha256(token)).toHex();
const bodyOf = async (launch: Launch) => ({
  issue: launch.issue,
  run: launch.run,
  claim_url: launch.claim_url,
  claim_token_sha256: await hashOf(launch.claim_token),
});

async function post(
  f: Factory,
  path: string,
  body: unknown,
  { headers = {}, given = {} }: { headers?: Record<string, string>; given?: object } = {},
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://worker.example${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...f.workerEnv(), ...given },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
const claim = (f: Factory, { issue, run, claim_token: token }: Launch) =>
  post(
    f,
    "/claim",
    { issue, run, session_id: "s" },
    { headers: { "x-factory-claim-token": token } },
  );

describe("宛先違いの知らせ（POST /refuse）", () => {
  it("取る期限を待たずに、理由の分かる人待ちにし、起動し直さない", async () => {
    const { f, launch } = await seed(8491);
    const response = await post(f, "/refuse", await bodyOf(launch));
    expect(await response.json()).toEqual({ refused: true });
    await f.settle();
    expect(await f.planOf(8491)).toMatchObject({ phase: "human-wait", wait: "fire-mismatch" });
    expect(await rows("SELECT run, end_kind, claimed_at FROM runs WHERE issue = 8491")).toEqual([
      { run: 1, end_kind: "fire-failed", claimed_at: null },
    ]);
    expect(await rows(rebuildRuns), "記録から作り直しても同じ終わり").toMatchObject([
      { issue: 8491, run: 1, end_kind: "fire-failed" },
    ]);
    expect(await (await claim(f, launch)).json(), "断った後は取れない").toMatchObject({
      claimed: false,
    });
    await f.advance(START_DEADLINE_MS + MIN);
    await f.settle();
    expect(launches(f, 8491)).toHaveLength(1);
  });

  it("人が直してラベルを外すと、次の回を起動する", async () => {
    const { f, launch } = await seed(8492);
    await post(f, "/refuse", await bodyOf(launch));
    await f.settle();
    await label(f, 8492, GO);
    await f.settle();
    expect(await f.planOf(8492)).toMatchObject({ phase: "implement-wait", run: 2 });
    expect(launches(f, 8492)).toHaveLength(2);
  });

  it("札のハッシュが違う・前の回の札・生の札では、回を終えない", async () => {
    const { f, launch } = await seed(8493);
    const body = await bodyOf(launch);
    const wrong = { ...body, claim_token_sha256: await hashOf("another") };
    expect((await post(f, "/refuse", wrong)).status).toBe(401);
    expect((await post(f, "/refuse", { ...body, run: 2 })).status).toBe(401);
    const raw = { ...body, claim_token_sha256: launch.claim_token };
    expect((await post(f, "/refuse", raw)).status).toBe(400);
    await f.settle();
    expect(await f.planOf(8493)).toMatchObject({ phase: "implement-wait", run: 1 });
  });

  it("もう取られた回は、断れない", async () => {
    const { f, launch } = await seed(8494);
    expect(await (await claim(f, launch)).json()).toMatchObject({ claimed: true });
    const response = await post(f, "/refuse", await bodyOf(launch));
    expect(await response.json()).toEqual({ refused: false });
    await f.settle();
    expect(await f.planOf(8494)).toMatchObject({ phase: "implementing", run: 1 });
  });

  it("ハッシュでは、回を取れない", async () => {
    const { f, launch } = await seed(8495);
    const { claim_token_sha256: hash } = await bodyOf(launch);
    expect((await claim(f, { ...launch, claim_token: hash })).status).toBe(401);
  });

  it("ほかの Worker・台帳に無いリポジトリ・`/claim` でない URL は断り、止めている間は何もしない", async () => {
    const { f, launch } = await seed(8496);
    const body = await bodyOf(launch);
    for (const url of [
      "https://other.example/claim",
      "https://worker.example/r/other/unwatched/claim",
      "https://worker.example/done",
    ]) {
      expect((await post(f, "/refuse", { ...body, claim_url: url })).status, url).toBe(404);
    }
    const paused = await post(f, "/refuse", body, { given: { DIRECTOR_MODE: "paused" } });
    expect(await paused.json()).toEqual({ refused: false });
    await f.settle();
    expect(await f.planOf(8496)).toMatchObject({ phase: "implement-wait", run: 1 });
  });

  it("起動の結果より先に届いても、人待ちのままになる", async () => {
    const f = await Factory.create("live");
    await label(f, 8497, GO);
    const at = Date.now();
    await f.advance(MIN);
    const request = { issue: 8497, run: 1, job: "implement" } as const;
    const begin = await f.stub.beginFire(request);
    if (!begin.go) throw new Error(`起動を始められません: ${begin.reason}`);
    const tokenHash = await hashOf(begin.claimToken);
    const refusal = { issue: 8497, run: 1, tokenHash };
    expect(await runInDurableObject(f.stub, (d: Director) => d.refuse(refusal))).toBe("refused");
    await f.stub.fireResult(request, {
      kind: "fired",
      calledAt: at,
      httpStatus: 200,
      sessionId: "s",
      sessionUrl: null,
      port: begin.port,
      attemptId: begin.attemptId,
    });
    await f.settle();
    expect(await f.planOf(8497)).toMatchObject({ phase: "human-wait", wait: "fire-mismatch" });
    expect(fires(f, 8497)).toHaveLength(0);
  });

  it("どのリポジトリの回かは、呼ばれたパスではなく、本文の claim_url で決める", async () => {
    const { f, launch } = await seed(8498);
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('owner/second', 'live', '{}', 0)",
    ).run();
    const asked: string[] = [];
    const DIRECTOR = {
      getByName: (name: string) => {
        asked.push(name);
        return { refuse: () => Promise.resolve("unauthorized") };
      },
    };
    const body = await bodyOf(launch);
    const second = { ...body, claim_url: "https://worker.example/r/owner/second/claim" };
    expect((await post(f, "/refuse", second, { given: { DIRECTOR } })).status).toBe(401);
    expect((await post(f, "/refuse", body, { given: { DIRECTOR } })).status).toBe(401);
    await env.DB.exec("DELETE FROM repositories");
    expect(asked).toEqual(["owner/second", OWN_DIRECTOR]);
  });
});
