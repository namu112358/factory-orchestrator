/**
 * よそのアカウントに入った App のインストールを消す（src/ingest/uninstall.ts）。鍵と値はすべて作り物
 */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appOwner, forgetReadTokens } from "../../src/github/read-token.ts";
import worker from "../../src/index.ts";
import { testAppPem } from "./support/app-key.ts";

const OWNER = { id: 100, login: "App-Owner" };
/** env.GITHUB_REPOSITORY の持ち主 */
const ENV_OWNER = { id: 300, login: "Test-Owner" };

type Item = { id: number; account?: unknown };
type Served = {
  /** null なら 500 */
  app: object | null;
  installed: Item[];
  /** このページから先の一覧は 500 */
  brokenPage: number;
};
type Options = Partial<Served> & { refuse?: (id: number) => number };

const answer = (status: number) => new Response(null, { status });

const read = ({ pathname, searchParams }: URL, { app, installed, brokenPage }: Served) => {
  if (pathname === "/app" && app !== null) return Response.json(app);
  const page = Number(searchParams.get("page") ?? 1);
  if (pathname !== "/app/installations" || page >= brokenPage) return answer(500);
  return Response.json(installed.slice((page - 1) * 100, page * 100));
};

/** インストールの一覧を持つ GitHub。消すと一覧から減る。removals は消す呼び出しの ID */
const github = ({ refuse = () => 204, ...options }: Options = {}) => {
  const removals: number[] = [];
  const served: Served = { app: { owner: OWNER }, installed: [], brokenPage: Infinity, ...options };
  const remove = (id: number) => {
    removals.push(id);
    const status = refuse(id);
    if (status === 204) served.installed = served.installed.filter((one) => one.id !== id);
    return answer(status);
  };
  const fetcher: typeof fetch = (input, init) => {
    const { method, url } = new Request(input, init);
    const target = new URL(url);
    const removing = method === "DELETE";
    const id = Number(target.pathname.split("/").at(-1));
    return Promise.resolve(removing ? remove(id) : read(target, served));
  };
  return { removals, fetcher };
};

const varsOf = async (extra: object = {}) =>
  ({
    ...env,
    GITHUB_APP_ID: "42",
    GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    ...extra,
  }) as unknown as Env;

let log = vi.spyOn(console, "log");
let error = vi.spyOn(console, "error");

beforeEach(() => {
  forgetReadTokens();
  log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM repositories; DELETE FROM reconcile_runs");
});

describe("毎時の仕事", () => {
  const strangers = (count: number): Item[] =>
    Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      account: { id: 1000 + i, login: `stranger-${i}` },
    }));
  const kept: Item[] = [
    { id: 901, account: { ...OWNER, login: "New-Name" } },
    { id: 902, account: ENV_OWNER },
    { id: 903, account: { login: "no-id" } },
    { id: 904, account: null },
  ];

  const run = async (hour: number, vars?: object) => {
    const scheduledTime = new Date(Date.UTC(2026, 0, 1, hour));
    const controller = createScheduledController({ scheduledTime, cron: "0 * * * *" });
    await worker.scheduled(controller, await varsOf(vars));
  };
  const reconciled = async () => {
    const row = env.DB.prepare("SELECT COUNT(*) AS n FROM reconcile_runs");
    return (await row.first<{ n: number }>())?.n;
  };

  it("10 件を消し、残りは次の回で消す。残すアカウントと読めないものは消さない", async () => {
    const api = github({ installed: [...kept, ...strangers(11)] });
    vi.stubGlobal("fetch", api.fetcher);
    await run(0);
    expect(api.removals).toHaveLength(10);
    await run(1);
    expect(api.removals.toSorted((a, b) => a - b)).toEqual(strangers(11).map((one) => one.id));
    await run(2);
    expect(api.removals).toHaveLength(11);
  });

  it("100 件を越えた先のページのものも消す", async () => {
    const mine = Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, account: OWNER }));
    const api = github({ installed: [...mine, ...strangers(1)] });
    vi.stubGlobal("fetch", api.fetcher);
    await run(0);
    expect(api.removals).toEqual([1]);
  });

  it("一覧を途中までしか読めなくても、読めた分は消す", async () => {
    const mine = Array.from({ length: 99 }, (_, i) => ({ id: 1000 + i, account: OWNER }));
    const api = github({ installed: [...strangers(1), ...mine, { id: 2000 }], brokenPage: 2 });
    vi.stubGlobal("fetch", api.fetcher);
    await run(0);
    expect(api.removals).toEqual([1]);
  });

  it("消せないものが先頭に並んでも、後ろのものは後の回で消える", async () => {
    const refuse = (id: number) => (id <= 10 ? 500 : 204);
    const api = github({ installed: strangers(12), refuse });
    vi.stubGlobal("fetch", api.fetcher);
    for (const hour of [0, 1, 2]) await run(hour);
    expect(api.removals).toContain(11);
    expect(api.removals).toContain(12);
  });

  it("App の持ち主の名前の控えが古くても、読み直した ID で残す", async () => {
    expect(await appOwner(await varsOf(), github().fetcher)).toBe("App-Owner");
    const owner = { ...OWNER, login: "New-Name" };
    const api = github({
      app: { owner },
      installed: [{ id: 901, account: owner }, ...strangers(1)],
    });
    vi.stubGlobal("fetch", api.fetcher);
    await run(0);
    expect(api.removals).toEqual([1]);
  });

  it("GITHUB_ACCOUNT で指したアカウントは、App の持ち主と違っても残す", async () => {
    const api = github({ installed: strangers(2) });
    vi.stubGlobal("fetch", api.fetcher);
    await run(0, { GITHUB_REPOSITORY: "", GITHUB_ACCOUNT: "Stranger-0" });
    expect(api.removals).toEqual([2]);
  });

  it("消したことを ID と名前でログに残す。404 は、もう無いものとして成功に数える", async () => {
    for (const status of [204, 404, 500]) {
      vi.stubGlobal("fetch", github({ installed: strangers(1), refuse: () => status }).fetcher);
      await run(0);
      const shown = { installation: 1, account: "stranger-0", status };
      expect(status === 500 ? error : log).toHaveBeenCalledWith(expect.any(String), shown);
    }
  });

  it("消せなくても・落ちても、突き合わせは続ける", async () => {
    vi.stubGlobal("fetch", github({ installed: strangers(1), refuse: () => 500 }).fetcher);
    await run(0);
    expect(await reconciled()).toBe(1);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("届かない")));
    await run(1);
    expect(await reconciled()).toBe(2);
  });

  it("App の持ち主の ID を読めない・止め札の間は消さず、影では消す", async () => {
    for (const app of [null, { owner: { login: "App-Owner" } }]) {
      const api = github({ app, installed: strangers(1) });
      vi.stubGlobal("fetch", api.fetcher);
      await run(0);
      expect(api.removals).toEqual([]);
    }
    const api = github({ installed: strangers(1) });
    vi.stubGlobal("fetch", api.fetcher);
    await run(0, { DIRECTOR_MODE: "paused" });
    expect(api.removals).toEqual([]);
    await run(0, { DIRECTOR_MODE: "shadow" });
    expect(api.removals).toEqual([1]);
  });

  it("よそのインストールを消してから、別の Worker の受け持つリポジトリかを決める", async () => {
    await env.DB.exec(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('stranger-0/repo', 'shadow', '{}', 0)",
    );
    vi.stubGlobal("fetch", github({ installed: strangers(1) }).fetcher);
    await run(0, { GITHUB_REPOSITORY: "", GITHUB_READ_TOKEN: "" });
    expect(await reconciled()).toBe(0);
  });
});
