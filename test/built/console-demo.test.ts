/**
 * 見本の管理画面（scripts/console-demo.ts）。組み立てた Worker を、手元の D1 と作り物のデータで動かす
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { demoOutside } from "../../scripts/console-demo-data.ts";
import { type Demo, startDemo } from "../../scripts/console-demo.ts";

const realFetch = globalThis.fetch;
let demo: Demo;
let cookie = "";

before(async () => {
  demo = await startDemo();
});
after(() => demo.close());

/** startDemo は、このプロセスの fetch を Worker の相手に差し替えるので、人の側の要求には元の fetch を使う */
const ask = (path: string, init: RequestInit = {}): Promise<Response> =>
  realFetch(new URL(path, demo.url), {
    ...init,
    redirect: "manual",
    headers: { cookie, ...(init.headers as Record<string, string>) },
  });

const keep = (response: Response): void => {
  const pairs = response.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
  cookie = pairs.filter((pair) => !pair.endsWith("=")).join("; ");
};

type Modes = { repositories: { repository: string; mode: string }[] };
const PORTS = "/api/accounts/acme/ports";
const MODES = "/api/accounts/acme/repositories";
const write = (path: string, body: unknown, method = "PUT"): Promise<Response> =>
  ask(path, {
    method,
    headers: { "x-factory-console": "1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const modeOf = async (repository: string): Promise<string | undefined> => {
  const { repositories } = (await (await ask(MODES)).json()) as Modes;
  return repositories.find((r) => r.repository === repository)?.mode;
};

describe("見本の管理画面", () => {
  it("ログインの道を通ってから、見本のリポジトリが見え、切り替えが残る", async () => {
    assert.equal((await ask("/api/me")).status, 401, "ログインの前は入れない");
    const start = await ask("/auth/login");
    keep(start);
    const approved = await ask(start.headers.get("location") ?? "");
    const done = await ask(approved.headers.get("location") ?? "");
    keep(done);
    assert.equal(done.headers.get("location"), "/");
    assert.deepEqual(await (await ask("/api/me")).json(), {
      login: "demo-user",
      accounts: ["acme"],
      others: ["demo-second"],
    });

    assert.equal(await modeOf("acme/app"), "live");
    const changed = await write(MODES, { repository: "acme/app", mode: "paused" });
    assert.equal(changed.status, 200, await changed.text());
    assert.equal(await modeOf("acme/app"), "paused");
  });

  it("登録した起動用 API は、見本の鍵で開けるものとして並ぶ", async () => {
    const given = { repository: "acme/website", kind: "", slot: 0, token: "demo-token-EF56" };
    const url = "https://api.anthropic.com/v1/claude_code/routines/demo/fire";
    const saved = await write(PORTS, { ...given, url });
    assert.equal(saved.status, 200, await saved.text());
    const { ports } = (await (await ask(PORTS)).json()) as {
      ports: { repository: string; token_tail: string; current: boolean }[];
    };
    const mine = ports.find((port) => port.repository === "acme/website");
    assert.equal(mine?.token_tail, "EF56");
    assert.ok(ports.length === 7 && ports.every((port) => port.current));
  });

  it("自動化の成績に、どの長さの期間でも、今と前の両方の記録がある", async () => {
    for (const hours of [6, 24, 168]) {
      const answer = await ask(
        `/api/accounts/acme/activity?repository=acme/app&hours=${String(hours)}`,
      );
      assert.equal(answer.status, 200);
      const { fires, auto_merges } = (await answer.json()) as Record<
        "fires" | "auto_merges",
        { current: number; previous: number }
      >;
      for (const { current, previous } of [fires, auto_merges]) {
        assert.ok(current > 0 && previous > 0, String(hours));
      }
    }
  });

  it("PR のトレースに、差し戻したレビューと、その後に合格したレビューがある", async () => {
    const answer = await ask("/api/accounts/acme/trace?repository=acme/app&pr=30");
    assert.equal(answer.status, 200);
    const { spans, cost_usd } = (await answer.json()) as {
      cost_usd: number;
      spans: { kind: string; role?: string; result: string | null }[];
    };
    const agents = spans.filter((span) => span.kind === "agent");
    assert.deepEqual(
      agents.map(({ role, result }) => [role, result]),
      [
        ["main", null],
        ["review", "rejected"],
        ["review", "success"],
        ["unknown", null],
      ],
    );
    assert.ok(Math.abs(cost_usd - 2.2) < 1e-9);
    const kinds = new Set(spans.map((span) => span.kind));
    for (const kind of ["run", "ai_call", "tool", "local_check", "push", "check"]) {
      assert.ok(kinds.has(kind), kind);
    }
  });

  it("待っている分割の案を認めると、分けている途中になる", async () => {
    const SPLITS = "/api/accounts/acme/splits";
    type Splits = { repositories: { splits: { issue: number; plan: string; stage: string }[] }[] };
    const read = async () =>
      ((await (await ask(SPLITS)).json()) as Splits).repositories.flatMap((r) => r.splits);
    const [waiting, ...others] = await read();
    assert.deepEqual([waiting?.issue, waiting?.stage, others], [28, "waiting", []]);
    const body = { repository: "acme/app", issue: 28, plan: waiting?.plan };
    const approved = await write(SPLITS, body, "POST");
    assert.deepEqual(await approved.json(), { stage: "building" });
    assert.equal((await read())[0]?.stage, "building");
  });

  it("もう 1 つの App でログインすると、前のアカウントを残したまま、足したアカウントで開く", async () => {
    const signedIn = cookie;
    const start = await ask("/auth/login?account=demo-second");
    const state = start.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    const approved = await ask(start.headers.get("location") ?? "");
    cookie = `${signedIn}; ${state}`;
    const done = await ask(approved.headers.get("location") ?? "");
    keep(done);
    assert.equal(done.headers.get("location"), "/repositories?account=demo-second");
    assert.deepEqual(await (await ask("/api/me")).json(), {
      login: "demo-user",
      accounts: ["acme", "demo-second"],
      others: [],
    });
  });

  it("画面と、そのスクリプトを返す", async () => {
    const html = await (await ask("/")).text();
    const script = /\/assets\/[\w.-]+\.js/u.exec(html)?.[0] ?? "";
    const served = await ask(script);
    assert.equal(served.status, 200);
    assert.ok((await served.text()).length > 0);
  });

  it("見本に無い相手には、つながない", (t) => {
    t.mock.method(console, "error", () => undefined);
    const outside = demoOutside({});
    for (const url of ["https://api.github.com/repos/acme/app", "https://example.com/"]) {
      assert.equal(outside(new URL(url)).status, 502, url);
    }
  });
});
