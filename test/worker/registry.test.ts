/**
 * 係が見るリポジトリの台帳（D1 の repositories）と、GET /state の repositories
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { watchedRepositoriesOf } from "../../src/repository/registry.ts";
import { handleState } from "../../src/telemetry/state.ts";

type StateRepository = {
  repository: string;
  mode: string;
  source: string;
  settings: string[];
  ignored: string[];
  malformed: boolean;
};

const state = async (override: { GITHUB_REPOSITORY: string; DIRECTOR_MODE: string }) => {
  const response = await handleState(
    new Request("https://worker.example/state", {
      headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
    }),
    { ...env, ...override } as unknown as Env,
  );
  expect(response.status).toBe(200);
  return response.json<{ repositories: StateRepository[]; unavailable: string[] }>();
};

const insert = (repository: string, mode: string, settings: string) =>
  env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, ?, 0)",
  )
    .bind(repository, mode, settings)
    .run();

afterEach(async () => {
  await env.DB.exec("DELETE FROM repositories");
});

describe("GET /state の repositories", () => {
  it("台帳が空なら、環境変数のリポジトリ 1 つが出る", async () => {
    const body = await state({ GITHUB_REPOSITORY: "owner/one", DIRECTOR_MODE: "live" });
    expect(body.repositories).toEqual([
      {
        repository: "owner/one",
        mode: "live",
        source: "env",
        settings: [],
        ignored: [],
        malformed: false,
      },
    ]);
    expect(body.unavailable).not.toContain("repositories");
  });

  it("台帳の行は、動かし方と、設定の名前だけが出る（値は出ない）", async () => {
    await insert(
      "owner/two",
      "shadow",
      JSON.stringify({ BASE_BRANCH: "develop-secret-name", WIP_LIMIT_TOTAL: "9" }),
    );
    const response = await state({ GITHUB_REPOSITORY: "owner/one", DIRECTOR_MODE: "live" });
    expect(response.repositories.map((r) => r.repository)).toEqual(["owner/one", "owner/two"]);
    expect(response.repositories[1]).toEqual({
      repository: "owner/two",
      mode: "shadow",
      source: "registry",
      settings: ["BASE_BRANCH"],
      ignored: ["WIP_LIMIT_TOTAL"],
      malformed: false,
    });
    expect(JSON.stringify(response)).not.toContain("develop-secret-name");
  });
});

describe("台帳の表の縛り", () => {
  it("前後に空白のある名前・owner/name の形でない名前は、足せない", async () => {
    for (const name of ["owner/two ", " owner/two", "owner", "/two", "owner/"]) {
      await expect(insert(name, "shadow", "{}"), name).rejects.toThrow(/CHECK/u);
    }
  });
});

describe("watchedRepositoriesOf（台帳を読めないとき）", () => {
  it("D1 が落ちても投げず、環境変数のリポジトリだけを返して unavailable にする", async () => {
    const broken = {
      prepare: () => {
        throw new Error("D1_ERROR: no such table: repositories");
      },
    } as unknown as D1Database;
    const watched = await watchedRepositoriesOf({
      DB: broken,
      GITHUB_REPOSITORY: "owner/one",
      DIRECTOR_MODE: "paused",
    });
    expect(watched.unavailable).toBe(true);
    expect(watched.repositories.map((r) => [r.repository, r.mode, r.source])).toEqual([
      ["owner/one", "paused", "env"],
    ]);
  });
});
