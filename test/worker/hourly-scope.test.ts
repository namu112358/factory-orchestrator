/**
 * 毎時の仕事を、係が見るリポジトリごとに回す（src/index.ts の scheduled・src/repository/scope.ts の watchedScopes）
 */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import worker from "../../src/index.ts";
import { eachWatched, watchedScopes } from "../../src/repository/scope.ts";

const insert = (repository: string, mode: string) =>
  env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, '{}', 0)",
  )
    .bind(repository, mode)
    .run();

afterEach(async () => {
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
  it("係が見るリポジトリごとに 1 回ずつ回し、記録をリポジトリごとに残す", async () => {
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
});
