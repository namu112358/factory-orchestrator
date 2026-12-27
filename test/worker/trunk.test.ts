/**
 * Trunk 向けの機能を管理画面で入・切する（src/console/trunk-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  call,
  type Call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const PATH = "/api/accounts/acme/trunk";

const settle = (settings: string) =>
  env.DB.prepare("UPDATE repositories SET settings = ? WHERE repository = ?")
    .bind(settings, REPOSITORY)
    .run();
const settings = () =>
  env.DB.prepare("SELECT settings FROM repositories WHERE repository = ?")
    .bind(REPOSITORY)
    .first<string>("settings");
const changes = async () =>
  (
    await env.DB.prepare(
      "SELECT repository, feature, from_on, to_on, changed_by, changed_at FROM trunk_feature_changes ORDER BY id",
    ).all()
  ).results;
const put = (who: Call, on: unknown, over: Record<string, unknown> = {}) =>
  call(PATH, {
    ...who,
    method: "PUT",
    body: { repository: "acme/app", feature: "merge-protection", on, shown: on !== true, ...over },
  });
const shown = async (who: Call) => (await call(PATH, who)).json();
const one = (row: Record<string, unknown>) => ({ repositories: [row] });

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec("DELETE FROM trunk_feature_changes");
});

describe("Trunk 向けの機能を入・切する", () => {
  it("選ぶまでは切。ほかの設定を残して書き、だれがいつ変えたかを残す", async () => {
    await settle('{"BASE_BRANCH":"develop"}');
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toEqual({
      admin: true,
      repositories: [
        {
          repository: REPOSITORY,
          features: { "merge-protection": false },
          mergify: true,
          changed_by: null,
          changed_at: null,
        },
      ],
    });

    expect(await (await put(boss, true)).json()).toEqual({ changed: true, on: true });
    expect(JSON.parse((await settings()) ?? "")).toEqual({
      BASE_BRANCH: "develop",
      TRUNK_MERGE_PROTECTION: "true",
    });
    expect(await (await put(boss, true)).json(), "送り直し").toEqual({ changed: false, on: true });
    expect((await put(boss, false)).status).toBe(200);
    expect(await shown(boss)).toMatchObject(
      one({ features: { "merge-protection": false }, changed_by: "boss", changed_at: NOW }),
    );

    const by = { repository: REPOSITORY, feature: "merge-protection", changed_by: "boss" };
    expect(await changes()).toEqual([
      { ...by, from_on: null, to_on: 1, changed_at: NOW },
      { ...by, from_on: 1, to_on: 0, changed_at: NOW },
    ]);
  });

  it("列のチェックが Mergify のものでなければ、Mergify と出さない。台帳の値が環境の値に勝つ", async () => {
    const boss = await signIn("code-admin");
    await env.DB.prepare(
      "INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
    )
      .bind(JSON.stringify({ tools: { MERGE_QUEUE_CHECK: "none" } }), NOW)
      .run();
    expect(await shown(boss)).toMatchObject(one({ mergify: false }));
    await settle('{"MERGE_QUEUE_CHECK":"Mergify Merge Queue"}');
    expect(await shown(boss)).toMatchObject(one({ mergify: true }));
  });

  it("管理しない人は見るだけ。形の合わない要求・見ていないリポジトリ・古い画面からの要求は断る", async () => {
    const member = await signIn("code-a");
    expect((await put(member, true)).status).toBe(403);
    expect(await shown(member)).toMatchObject({ admin: false });
    const boss = await signIn("code-admin");
    expect((await put(boss, "true")).status).toBe(400);
    expect((await put(boss, true, { feature: "toString" })).status, "知らない機能").toBe(400);
    expect((await put(boss, true, { repository: "acme/unknown" })).status).toBe(400);
    expect((await put(boss, true, { shown: true })).status, "画面が古い").toBe(409);
    await settle("[]");
    expect((await put(boss, true)).status, "設定が壊れている").toBe(409);
    expect(await settings()).toBe("[]");
    expect(await changes()).toEqual([]);
  });

  it("表がまだ無い D1 では、理由を出して閉じ、設定も変えない", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE trunk_feature_changes RENAME TO trunk_feature_changes_later");
    try {
      expect((await call(PATH, boss)).status).toBe(503);
      expect((await put(boss, true)).status).toBe(503);
      expect(await settings()).toBe("{}");
    } finally {
      await env.DB.exec("ALTER TABLE trunk_feature_changes_later RENAME TO trunk_feature_changes");
    }
  });
});
