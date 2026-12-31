/**
 * D1 を共有する別の Worker が受け持つリポジトリを、毎時の仕事で回さない（src/github/other-account.ts）。鍵と値はすべて作り物
 */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { otherAccountCheck } from "../../src/github/other-account.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import worker from "../../src/index.ts";
import { testAppPem } from "./support/app-key.ts";

const MINE = "my-account/app";
const THEIRS = "their-account/app";

/** App の持ち主は my-account。installed は App の入っているアカウント（null なら 502）、brokenPage は 502 を返すページ */
const github = (o: { owner?: number; installed?: string[] | null; brokenPage?: number } = {}) => {
  const asked: string[] = [];
  const fetcher = ((input: RequestInfo | URL) => {
    const { pathname, searchParams } = new URL(
      input instanceof Request ? input.url : String(input),
    );
    const page = Number(searchParams.get("page") ?? 1);
    asked.push(pathname);
    if (pathname === "/app")
      return Promise.resolve(
        Response.json({ owner: { login: "My-Account" } }, { status: o.owner ?? 200 }),
      );
    if (pathname === "/app/installations" && o.installed !== null && page !== o.brokenPage) {
      const shown = (o.installed ?? ["My-Account"]).slice((page - 1) * 100, page * 100);
      return Promise.resolve(Response.json(shown.map((login) => ({ account: { login } }))));
    }
    return Promise.resolve(Response.json({}, { status: 502 }));
  }) as typeof fetch;
  return { asked, fetcher };
};

const strangers = (count: number) => Array.from({ length: count }, (_, i) => `stranger-${i}`);

const app = async () => ({ GITHUB_APP_ID: "7", GITHUB_APP_PRIVATE_KEY: await testAppPem() });

beforeEach(() => {
  forgetReadTokens();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await env.DB.batch(
    ["repositories", "reconcile_runs", "director_inbox"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

describe("otherAccountCheck", () => {
  it("持ち主のアカウントでなく、App も入っていないリポジトリだけを、よそのものとする", async () => {
    const api = github();
    const isOther = otherAccountCheck(await app(), api.fetcher);
    expect(await isOther(THEIRS)).toBe(true);
    expect(await isOther("their-account/second")).toBe(true);
    expect(await isOther("MY-account/app")).toBe(false);
    expect(api.asked, "1 回の仕事で 1 度ずつ読む").toEqual(["/app", "/app/installations"]);
  });

  it("持ち主のアカウントから App を外していても、よそのものとしない（読めない記録を残す）", async () => {
    const isOther = otherAccountCheck(await app(), github({ installed: [] }).fetcher);
    expect(await isOther(MINE)).toBe(false);
  });

  it("App が入っていれば、よそのアカウントでも回す", async () => {
    const api = github({ installed: ["My-Account", "Their-Account"] });
    expect(await otherAccountCheck(await app(), api.fetcher)(THEIRS)).toBe(false);
  });

  it("インストールが 100 件を越えても、次のページまで読んで決める", async () => {
    const second = github({ installed: [...strangers(100), "Their-Account"] });
    expect(await otherAccountCheck(await app(), second.fetcher)(THEIRS)).toBe(false);
    const absent = github({ installed: strangers(150) });
    expect(await otherAccountCheck(await app(), absent.fetcher)(THEIRS)).toBe(true);
    expect(absent.asked.filter((path) => path === "/app/installations")).toHaveLength(2);
  });

  it("途中のページを読めない・10 ページで読み切れないときは、よそのものと言い切らない", async () => {
    const broken = github({ installed: strangers(150), brokenPage: 2 });
    expect(await otherAccountCheck(await app(), broken.fetcher)(THEIRS)).toBe(false);
    const endless = github({ installed: strangers(1500) });
    expect(await otherAccountCheck(await app(), endless.fetcher)(THEIRS)).toBe(false);
    expect(endless.asked.filter((path) => path === "/app/installations")).toHaveLength(10);
  });

  it("GitHub が答えないときは、飛ばさない", async () => {
    const values = await app();
    expect(await otherAccountCheck(values, github({ owner: 502 }).fetcher)(THEIRS)).toBe(false);
    expect(await otherAccountCheck(values, github({ installed: null }).fetcher)(THEIRS)).toBe(
      false,
    );
  });

  it("App が無い・個人のトークンがあるときは、GitHub に聞かずに回す", async () => {
    const api = github();
    expect(await otherAccountCheck({}, api.fetcher)(THEIRS)).toBe(false);
    const values = { ...(await app()), GITHUB_READ_TOKEN: "test-github-read-token" };
    expect(await otherAccountCheck(values, api.fetcher)(THEIRS)).toBe(false);
    expect(api.asked).toEqual([]);
  });
});

describe("毎時の仕事", () => {
  const run = async (extra: object) => {
    const controller = createScheduledController({ scheduledTime: new Date(), cron: "0 * * * *" });
    const vars = { ...env, ...(await app()), ...extra } as unknown as Env;
    await worker.scheduled(controller, vars);
    const { results } = await env.DB.prepare(
      "SELECT repository FROM reconcile_runs ORDER BY repository",
    ).all<{ repository: string }>();
    return results.map((row) => row.repository);
  };

  it("よそのリポジトリは、記録を残さず、受け箱の出来事にも触らない", async () => {
    vi.stubGlobal("fetch", github().fetcher);
    const row = "INSERT INTO repositories (repository, mode, settings, updated_at)";
    await env.DB.batch([
      env.DB.prepare(`${row} VALUES (?, 'shadow', '{}', 0)`).bind(MINE),
      env.DB.prepare(`${row} VALUES (?, 'shadow', '{}', 0)`).bind(THEIRS),
      ...[MINE, THEIRS].map((repository) =>
        env.DB.prepare(
          `INSERT INTO director_inbox (delivery_id, issue, event, received_at, repository)
           VALUES ('d1', 1, 'null', 1, ?)`,
        ).bind(repository),
      ),
    ]);
    expect(await run({ GITHUB_REPOSITORY: "" })).toEqual([MINE]);
    const { results } = await env.DB.prepare(
      `SELECT repository, forwarded_at IS NOT NULL AS forwarded, attempts
       FROM director_inbox ORDER BY repository`,
    ).all();
    expect(results).toEqual([
      { repository: MINE, forwarded: 1, attempts: 0 },
      { repository: THEIRS, forwarded: 0, attempts: 0 },
    ]);
  });

  it("環境変数のリポジトリは、よそのアカウントでも回す", async () => {
    vi.stubGlobal("fetch", github().fetcher);
    expect(await run({ GITHUB_REPOSITORY: THEIRS })).toEqual([THEIRS]);
  });
});
