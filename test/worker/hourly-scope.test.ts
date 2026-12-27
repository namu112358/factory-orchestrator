/**
 * 毎時の仕事を、対象のリポジトリごとに回す（src/index.ts の scheduled・src/repository/scope.ts の watchedScopes）
 */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import worker from "../../src/index.ts";
import { eachWatched, watchedScopes } from "../../src/repository/scope.ts";

const insert = (repository: string, mode: string) =>
  env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, '{}', 0)",
  )
    .bind(repository, mode)
    .run();

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM repositories"),
    env.DB.prepare("DELETE FROM reconcile_runs"),
  ]);
});

describe("watchedScopes", () => {
  it("環境変数のリポジトリと台帳のリポジトリを、名前の順に返す（台帳の行は、行の動かし方）", async () => {
    await insert("another/repo", "shadow");
    const scopes = await watchedScopes(env);
    expect(scopes.map((s) => [s.GITHUB_REPOSITORY, s.DIRECTOR_MODE])).toEqual([
      ["another/repo", "shadow"],
      [env.GITHUB_REPOSITORY, env.DIRECTOR_MODE],
    ]);
    expect(scopes[1], "行の無い環境変数のリポジトリは、渡した env そのもの").toBe(env);
  });

  it("リポジトリの名前を置かず、台帳も空なら、渡した env だけ", async () => {
    const bare = { ...env, GITHUB_REPOSITORY: "" };
    expect(await watchedScopes(bare)).toEqual([bare]);
  });
  it("台帳の行で止めたリポジトリは入れない。行の無い環境変数のリポジトリは、止め札でも入れる", async () => {
    await insert("another/repo", "paused");
    const paused = { ...env, DIRECTOR_MODE: "paused" };
    expect(await watchedScopes(paused)).toEqual([paused]);
    await insert(env.GITHUB_REPOSITORY, "paused");
    expect(await watchedScopes(env)).toEqual([]);
  });
});

describe("eachWatched", () => {
  it("1 つのリポジトリで落ちても、ほかのリポジトリを続ける", async () => {
    await insert("another/repo", "live");
    const ran: string[] = [];
    const failed: string[] = [];
    await eachWatched(
      env,
      (scoped) => {
        const repository = String(scoped.GITHUB_REPOSITORY);
        ran.push(repository);
        return repository === "another/repo"
          ? Promise.reject(new Error("GitHub が落ちている"))
          : Promise.resolve();
      },
      (repository) => failed.push(repository),
    );
    expect(ran).toEqual(["another/repo", env.GITHUB_REPOSITORY]);
    expect(failed).toEqual(["another/repo"]);
  });
});

describe("毎時の仕事", () => {
  it("対象のリポジトリごとに 1 回ずつ回し、記録をリポジトリごとに残す", async () => {
    await insert("another/repo", "shadow");
    const controller = createScheduledController({ scheduledTime: new Date(), cron: "0 * * * *" });
    await worker.scheduled(controller, env);
    const { results } = await env.DB.prepare(
      "SELECT repository, status FROM reconcile_runs ORDER BY repository",
    ).all<{ repository: string; status: string }>();
    expect(results).toEqual([
      { repository: "another/repo", status: "skipped" },
      { repository: env.GITHUB_REPOSITORY, status: "skipped" },
    ]);
  });

  const controller = () =>
    createScheduledController({ scheduledTime: new Date(), cron: "0 * * * *" });
  const recorded = async () =>
    (
      await env.DB.prepare(
        "SELECT repository, status FROM reconcile_runs ORDER BY repository",
      ).all<{ repository: string; status: string }>()
    ).results;
  /** 何を聞かれても決まった答えを返すオーケストレーター。humanEntries だけは落ちる */
  const director = (humanEntries: () => Promise<unknown>) =>
    ({
      getByName: () =>
        new Proxy(
          {},
          { get: (_, key) => (key === "humanEntries" ? humanEntries : () => Promise.resolve(0)) },
        ),
    }) as unknown as Env["DIRECTOR"];

  it("人待ちのまとめが落ちても、突き合わせの記録は残す", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json([])));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failing = {
      ...env,
      GITHUB_READ_TOKEN: "test-github-read-token",
      DIRECTOR: director(() => Promise.reject(new Error("オーケストレーターに届かない"))),
    } as unknown as Env;
    await worker.scheduled(controller(), failing);
    expect(errors).toHaveBeenCalledWith("人待ちのまとめを出せませんでした", expect.any(Error));
    expect(await recorded()).toEqual([{ repository: env.GITHUB_REPOSITORY, status: "ok" }]);
  });

  it("突き合わせの記録を書けなくても、ほかのリポジトリを続ける", async () => {
    await insert("another/repo", "shadow");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    /** another/repo の記録の書き込みだけを落とす */
    const failingBind = (statement: D1PreparedStatement) =>
      new Proxy(statement, {
        get: (inner, name) =>
          name === "bind"
            ? (...values: unknown[]) => {
                if (values.includes("another/repo")) throw new Error("D1 に書けない");
                return inner.bind(...values);
              }
            : Reflect.get(inner, name).bind(inner),
      });
    const DB = new Proxy(env.DB, {
      get: (target, key) =>
        key === "prepare"
          ? (query: string) =>
              query.includes("INTO reconcile_runs")
                ? failingBind(target.prepare(query))
                : target.prepare(query)
          : Reflect.get(target, key).bind(target),
    });
    await worker.scheduled(controller(), { ...env, DB } as unknown as Env);
    expect(errors).toHaveBeenCalledWith(
      "突き合わせの記録を D1 に書けませんでした",
      expect.any(Error),
    );
    expect(await recorded()).toEqual([{ repository: env.GITHUB_REPOSITORY, status: "skipped" }]);
  });

  it("1 つのリポジトリの毎時の仕事が落ちても、失敗を残して終える", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json([])));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = {
      ...env,
      GITHUB_READ_TOKEN: "test-github-read-token",
      DIRECTOR: {
        getByName: () => {
          throw new Error("オーケストレーターを引けない");
        },
      },
    } as unknown as Env;
    await worker.scheduled(controller(), broken);
    expect(errors).toHaveBeenCalledWith(
      "毎時の仕事が落ちました",
      env.GITHUB_REPOSITORY,
      expect.any(Error),
    );
    expect(await recorded(), "落ちた回も、失敗として残す").toEqual([
      { repository: env.GITHUB_REPOSITORY, status: "failed" },
    ]);
  });
});
