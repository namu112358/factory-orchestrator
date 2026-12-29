/**
 * Merge Mode を管理画面で選ぶ（src/console/merge-mode-api.ts）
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

const PATH = "/api/accounts/acme/merge";

const settle = (settings: string) =>
  env.DB.prepare("UPDATE repositories SET settings = ? WHERE repository = ?")
    .bind(settings, REPOSITORY)
    .run();
const settings = async () =>
  (
    await env.DB.prepare("SELECT settings FROM repositories WHERE repository = ?")
      .bind(REPOSITORY)
      .first<{ settings: string }>()
  )?.settings;
const changes = async () =>
  (
    await env.DB.prepare(
      "SELECT repository, from_mode, to_mode, changed_by, changed_at FROM merge_mode_changes ORDER BY id",
    ).all()
  ).results;
const put = (who: Call, merge_mode: unknown, shown: unknown = null, repository = "acme/app") =>
  call(PATH, { ...who, method: "PUT", body: { repository, merge_mode, shown } });
const shown = async (who: Call) => (await call(PATH, who)).json();

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec("DELETE FROM merge_mode_changes");
});

describe("Merge Mode を選ぶ", () => {
  it("ほかの設定を残して書き、だれがいつ変えたかを残す", async () => {
    await settle('{"BASE_BRANCH":"develop"}');
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toEqual({
      repositories: [
        {
          repository: REPOSITORY,
          admin: true,
          merge_mode: null,
          changed_by: null,
          changed_at: null,
        },
      ],
    });

    expect(await (await put(boss, "hotl")).json()).toEqual({ changed: true, merge_mode: "hotl" });
    expect(JSON.parse((await settings()) ?? "")).toEqual({
      BASE_BRANCH: "develop",
      MERGE_MODE: "hotl",
    });
    expect(await (await put(boss, "hotl")).json(), "送り直し").toEqual({
      changed: false,
      merge_mode: "hotl",
    });
    expect((await put(boss, "hitl", "hotl")).status).toBe(200);

    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await changes()).toEqual([
      { ...by, from_mode: null, to_mode: "hotl" },
      { ...by, from_mode: "hotl", to_mode: "hitl" },
    ]);
  });

  it("管理しない人は見るだけ。形の合わない要求・見ていないリポジトリ・古い画面からの要求は断る", async () => {
    const member = await signIn("code-a");
    expect((await put(member, "hotl")).status).toBe(403);
    expect(await shown(member)).toMatchObject({ repositories: [{ admin: false }] });
    const boss = await signIn("code-admin");
    expect((await put(boss, "hootl")).status, "選べない型").toBe(400);
    expect((await put(boss, "hotl", null, "acme/unknown")).status).toBe(400);
    expect((await put(boss, "hotl", "hitl")).status, "画面の型が古い").toBe(409);
    await settle("[]");
    expect((await put(boss, "hotl")).status, "設定が壊れている").toBe(409);
    expect(await settings()).toBe("[]");
    expect(await changes()).toEqual([]);
  });

  it("表がまだ無い D1 では、理由を出して閉じ、設定も変えない", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE merge_mode_changes RENAME TO merge_mode_changes_later");
    try {
      expect((await call(PATH, boss)).status).toBe(503);
      expect((await put(boss, "hotl")).status).toBe(503);
      expect(await settings()).toBe("{}");
    } finally {
      await env.DB.exec("ALTER TABLE merge_mode_changes_later RENAME TO merge_mode_changes");
    }
  });
});
