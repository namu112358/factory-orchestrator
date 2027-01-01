/** 計画・分割・実装をどこまで人に聞かずに始めるかを、台帳の行から読むところ */
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";

import { autoRefinesIn, autoStageIn, readAutoStage } from "../../src/repository/auto-stage.ts";
import { scopeFor } from "../../src/repository/scope.ts";

afterEach(() => env.DB.exec("DELETE FROM repositories"));

const WIDE = { MERGE_MODE: "high-risk", AUTO_START_PER_DAY: "5" };

const put = (repository: string, settings: object) =>
  env.DB.prepare(
    `INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', ?, 0)
     ON CONFLICT (repository) DO UPDATE SET settings = excluded.settings`,
  )
    .bind(repository, JSON.stringify(settings))
    .run();

it("広げたリポジトリだけが広く、仕事を受けた後の変更もすぐ読む。行を消しても、受けたときの値では広げない", async () => {
  await put("acme/one", WIDE);
  await put("other/two", { MERGE_MODE: "high-risk" });
  const one = (await scopeFor(env, "acme/one"))!;
  const two = (await scopeFor({ ...env, ...WIDE }, "other/two"))!;
  expect([await readAutoStage(one), await readAutoStage(two)]).toEqual(["wide", "standard"]);
  await put("acme/one", { ...WIDE, MERGE_MODE: "behavior" });
  expect(await readAutoStage(one)).toBe("standard");
  await put("acme/one", WIDE);
  expect(await readAutoStage(one)).toBe("wide");
  await env.DB.exec("DELETE FROM repositories");
  expect(await readAutoStage(one)).toBe("standard");
});

it("台帳を読めなければ標準", async () => {
  await put("acme/one", WIDE);
  const one = (await scopeFor(env, "acme/one"))!;
  const DB = {
    prepare: () => {
      throw new Error("D1_ERROR（試験）");
    },
  } as unknown as D1Database;
  expect(await readAutoStage({ ...one, DB })).toBe("standard");
});

it("仕事の環境変数からも、台帳の行だけで決める。行の無いリポジトリは Worker の値で広げない", async () => {
  await put("acme/one", WIDE);
  await put("other/two", { PLAN_AUTO_REFINE: "false" });
  const one = (await scopeFor(env, "acme/one"))!;
  const two = (await scopeFor({ ...env, ...WIDE }, "other/two"))!;
  const without = { ...env, ...WIDE };
  expect([one, two, without].map(autoStageIn)).toEqual(["wide", "standard", "standard"]);
  expect([one, two, without].map(autoRefinesIn)).toEqual([true, false, false]);
});
