/** 全リポジトリに共通の設定「自動で進める範囲」の今の段階を、D1 から読むところ */
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";

import { forgetAutoStage, readAutoStage } from "../../src/repository/auto-stage.ts";
import { scopeFor } from "../../src/repository/scope.ts";
import { MIN, T0 } from "./support/inputs.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  await clearRecords();
  forgetAutoStage();
});

const set = (stage: string) =>
  env.DB.prepare(
    "INSERT INTO auto_scope_changes (stage, per_day, changed_by, changed_at) VALUES (?, 5, 'boss', 0)",
  )
    .bind(stage)
    .run();

const broken = {
  prepare: () => {
    throw new Error("D1_ERROR（試験）");
  },
} as unknown as D1Database;

it("いちばん新しい行を 1 分だけ覚え、fresh なら読み直す", async () => {
  await set("wide");
  expect(await readAutoStage(env.DB, { now: T0 })).toBe("wide");
  await set("standard");
  expect(await readAutoStage(env.DB, { now: T0 + MIN - 1 })).toBe("wide");
  expect(await readAutoStage(env.DB, { now: T0 + MIN - 1, fresh: true })).toBe("standard");
  await set("wide");
  expect(await readAutoStage(env.DB, { now: T0 + 2 * MIN })).toBe("wide");
});

it("読めなければ standard にし、覚えない", async () => {
  await set("wide");
  expect(await readAutoStage(broken, { now: T0 })).toBe("standard");
  expect(await readAutoStage(env.DB, { now: T0 })).toBe("wide");
  expect(await readAutoStage(broken, { now: T0, fresh: true })).toBe("standard");
});

it("1 度入れると、持ち主のアカウントの違うリポジトリでも同じに効く", async () => {
  const names = ["acme/one", "other/two"];
  try {
    for (const name of names)
      await env.DB.prepare(
        "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
      )
        .bind(name)
        .run();
    await set("wide");
    for (const name of names) {
      forgetAutoStage();
      const scoped = await scopeFor(env, name);
      expect(scoped?.GITHUB_REPOSITORY).toBe(name);
      expect(await readAutoStage(scoped!.DB, { now: T0 })).toBe("wide");
    }
  } finally {
    await env.DB.exec("DELETE FROM repositories");
  }
});
