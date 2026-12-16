/**
 * GET /board（Issue #172）: 決め方 plan の台帳を HTML の表で返す。鍵は GET /state と同じ読むだけの鍵を、ヘッダーだけで受ける。
 * 指揮は試験ごとの指揮（test/worker/support/factory.ts）。ログイン名はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleBoard } from "../../src/board.ts";
import { clearRecords, Factory, issueLabel } from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const GO = ["status:ready", "implement:auto"];

const board = (f: Factory, headers: Record<string, string> = {}, query = "") =>
  handleBoard(new Request(`https://worker.example/board${query}`, { headers }), f.workerEnv());

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

/** 着手の合図を付け、見直しを流す（起動まで） */
async function start(f: Factory, issue: number): Promise<void> {
  f.github.labels.set(issue, new Set(GO));
  await f.webhook(issueLabel(issue, "status:ready", f.now, "labeled", ["implement:auto"]));
  await f.settle();
}

describe("GET /board", () => {
  it("経路表にある（鍵が無ければ 401）", async () => {
    const response = await exports.default.fetch("https://worker.example/board");
    expect(response.status).toBe(401);
  });

  it("鍵が無い・違うと 401。?key= だけでも 401", async () => {
    const f = await Factory.create("live", "plan");
    for (const headers of [{}, bearer("wrong-key"), bearer(""), bearer(env.SIGNAL_KEY)]) {
      expect((await board(f, headers)).status, JSON.stringify(headers)).toBe(401);
    }
    const query = await board(f, {}, `?key=${encodeURIComponent(env.STATE_READ_KEY)}`);
    expect(query.status).toBe(401);
  });

  it("鍵が置かれていないときは、どの鍵でも 401", async () => {
    const f = await Factory.create("live", "plan");
    const response = await handleBoard(
      new Request("https://worker.example/board", { headers: bearer("") }),
      { ...f.workerEnv(), STATE_READ_KEY: "" },
    );
    expect(response.status).toBe(401);
  });

  it("plan のとき 200 の HTML で、Issue の番号・持ち主・読みの回数が出る（守りのヘッダーが付く）", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "2", WIP_LIMIT_TOTAL: "5" };
    await start(f, 9721);
    expect(await f.planOf(9721)).toMatchObject({ turn: "ai", run: 1 });
    const [reads = 0] = await planReads(f);

    const response = await board(f, bearer(env.STATE_READ_KEY));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await response.text();
    expect(html).toMatch(
      /<tr class="ai"><td>9721<\/td><td>実装の待ち<\/td><td>implement<\/td><td>1<\/td><td>someone<\/td>/,
    );
    expect(html).toContain("<td>someone</td><td>1 / 2</td>");
    expect(html).toContain("全体: 1 / 5");
    expect(reads).toBeGreaterThan(0);
    expect(html).toContain(`この 1 時間: ${reads} / 1200`);
    // 鍵の値は HTML に入らない
    expect(html).not.toContain(env.STATE_READ_KEY);
  });

  it("plan でないとき 200 で、plan のときだけ表が出る旨を返す", async () => {
    const f = await Factory.create("live", "rules");
    const response = await board(f, bearer(env.STATE_READ_KEY));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await response.text();
    expect(html).toContain("<code>rules</code>");
    expect(html).toContain("<code>plan</code> のときだけ出ます");
    expect(html).not.toContain("<table");
  });
});

/** 指揮の台帳の、この時間帯の読みの回数 */
async function planReads(f: Factory): Promise<number[]> {
  return runInDurableObject(f.stub, (_instance, state) =>
    state.storage.sql
      .exec<{ calls: number }>(
        "SELECT calls FROM plan_reads WHERE hour = ?",
        Math.floor(Date.now() / 3_600_000),
      )
      .toArray()
      .map((r) => r.calls),
  );
}
