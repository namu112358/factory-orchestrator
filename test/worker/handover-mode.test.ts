/**
 * ハンドオーバーモードを、管理画面の API で選ぶ（src/console/handover-api.ts）
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  call,
  type Call,
  cleanWithHidden,
  HIDDEN,
  NOW,
  prepareConsole,
  REPOSITORY,
  seedWithHidden,
  signIn,
} from "./support/console.ts";

const PATH = "/api/accounts/acme/handover";

const put = (who: Call, mode: string, shown: string, repository = "acme/app") =>
  call(PATH, { ...who, method: "PUT", body: { repository, mode, shown } });
/** プラグインが聞く、本体の Worker の答え */
const installed = async (repository: string) =>
  (await exports.default.fetch(`https://worker.example/r/${repository}/installed`)).json();
/** 台帳の設定と、変えた記録 */
const saved = async () => {
  const [row, changes] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare("SELECT settings FROM repositories WHERE repository = ?").bind(REPOSITORY),
    env.DB.prepare(
      "SELECT repository, from_mode, to_mode, changed_by, changed_at FROM handover_mode_changes ORDER BY id",
    ),
  ]);
  return { settings: row?.results[0]?.["settings"], changes: changes?.results };
};
const UNTOUCHED = { settings: "{}", changes: [] };

beforeAll(prepareConsole);
beforeEach(seedWithHidden);
afterEach(async () => {
  await cleanWithHidden();
  await env.DB.exec("DELETE FROM handover_mode_changes");
});

describe("ハンドオーバーモードを選ぶ", () => {
  it("切を選ぶと、そのリポジトリの GET /installed だけが off になり、入に戻すと on になる。変えた記録も残る", async () => {
    const boss = await signIn("code-admin");
    const off = await put(boss, "off", "on");
    expect(await off.json()).toEqual({ changed: true, mode: "off" });
    expect(await installed(REPOSITORY)).toEqual({ installed: true, handover: "off" });
    expect(await installed(HIDDEN)).toEqual({ installed: true, handover: "on" });
    expect(await (await call(PATH, boss)).json()).toMatchObject({
      repositories: expect.arrayContaining([
        { repository: REPOSITORY, admin: true, mode: "off", changed_by: "boss", changed_at: NOW },
      ]),
    });

    expect((await put(boss, "on", "off")).status).toBe(200);
    expect(await installed(REPOSITORY)).toEqual({ installed: true, handover: "on" });
    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await saved()).toEqual({
      settings: '{"HANDOVER_MODE":"on"}',
      changes: [
        { ...by, from_mode: null, to_mode: "off" },
        { ...by, from_mode: "off", to_mode: "on" },
      ],
    });
  });

  it("管理しない人・古い画面・on と off のほかの値は断り、設定も記録も変えない", async () => {
    expect((await put(await signIn("code-a"), "off", "on")).status, "管理しない人").toBe(403);
    const boss = await signIn("code-admin");
    expect((await put(boss, "off", "off")).status, "古い画面").toBe(409);
    expect((await put(boss, "observe", "on")).status, "ほかの値").toBe(400);
    expect(await saved()).toEqual(UNTOUCHED);
  });

  it("記録の表がまだ無い D1 では、この切り替えだけを断り、手元の検査は変えられる", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE handover_mode_changes RENAME TO handover_later");
    try {
      expect((await put(boss, "off", "on")).status).toBe(503);
      expect(await installed(REPOSITORY)).toEqual({ installed: true, handover: "on" });
      const body = { repository: "acme/app", mode: "observe", shown: "off" };
      const other = await call("/api/accounts/acme/local-ci", { ...boss, method: "PUT", body });
      expect(other.status).toBe(200);
    } finally {
      await env.DB.exec("ALTER TABLE handover_later RENAME TO handover_mode_changes");
      await env.DB.exec("DELETE FROM local_ci_mode_changes");
    }
  });
});
