/**
 * 手元の検査の記録の扱いを、管理画面で選ぶ（src/console/local-ci-api.ts）
 */
import { env, exports } from "cloudflare:workers";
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

const PATH = "/api/accounts/acme/local-ci";
const TABLE = "local_ci_mode_changes";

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
      `SELECT repository, from_mode, to_mode, changed_by, changed_at FROM ${TABLE} ORDER BY id`,
    ).all()
  ).results;

const put = (who: Call, mode: string, shown: string, repository = "acme/app") =>
  call(PATH, { ...who, method: "PUT", body: { repository, mode, shown } });
const listed = async (who: Call) =>
  (await (await call(PATH, who)).json<{ repositories: unknown[] }>()).repositories[0];
/** push の前のフックが聞く、本体の Worker の答え */
const asked = async () => {
  const url = `https://worker.example/r/${REPOSITORY}/local-ci`;
  return (await exports.default.fetch(url)).json();
};

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec(`DELETE FROM ${TABLE}`);
});

describe("手元の検査の記録の扱いを選ぶ", () => {
  it("observe を選ぶと GET /local-ci が observe を返し、off に戻すと off を返す。変えた記録も残る", async () => {
    await settle('{"BASE_BRANCH":"develop"}');
    const boss = await signIn("code-admin");
    const row = { repository: REPOSITORY, admin: true };
    expect(await listed(boss)).toEqual({ ...row, mode: "off", changed_by: null, changed_at: null });
    expect(await (await put(boss, "observe", "off")).json()).toEqual({
      changed: true,
      mode: "observe",
    });
    expect(await asked()).toEqual({ mode: "observe" });
    expect(JSON.parse((await settings()) ?? "")).toEqual({
      BASE_BRANCH: "develop",
      LOCAL_CI_MODE: "observe",
    });
    expect(await listed(boss)).toEqual({
      ...row,
      mode: "observe",
      changed_by: "boss",
      changed_at: NOW,
    });

    expect((await put(boss, "off", "observe")).status).toBe(200);
    expect(await asked()).toEqual({ mode: "off" });
    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await changes()).toEqual([
      { ...by, from_mode: null, to_mode: "observe" },
      { ...by, from_mode: "observe", to_mode: "off" },
    ]);
  });

  it("同じ切り替えの送り直しは、断らず、記録も増やさない", async () => {
    const boss = await signIn("code-admin");
    await put(boss, "observe", "off");
    const again = await put(boss, "observe", "off");
    expect(await again.json()).toEqual({ changed: false, mode: "observe" });
    expect(await changes()).toHaveLength(1);
  });

  it("知らない値は off と出し、記録の「前」を空にして選び直せる", async () => {
    await settle('{"LOCAL_CI_MODE":"on"}');
    const boss = await signIn("code-admin");
    expect(await listed(boss)).toMatchObject({ mode: "off" });
    expect((await put(boss, "off", "off")).status).toBe(200);
    expect(await settings()).toBe('{"LOCAL_CI_MODE":"off"}');
    expect(await changes()).toMatchObject([{ from_mode: null, to_mode: "off" }]);
  });
});

describe("手元の検査の API が断るとき", () => {
  it("管理しない人・古い画面・on・見ていないリポジトリは断り、設定も記録も変えない", async () => {
    const member = await signIn("code-a");
    expect((await put(member, "observe", "off")).status, "管理しない人").toBe(403);
    expect(await listed(member)).toMatchObject({ admin: false });
    const boss = await signIn("code-admin");
    expect((await put(boss, "observe", "observe")).status, "古い画面").toBe(409);
    expect((await put(boss, "on", "off")).status, "on").toBe(400);
    expect((await put(boss, "observe", "off", "acme/unknown")).status).toBe(400);
    expect(await settings()).toBe("{}");
    expect(await changes()).toEqual([]);
  });

  it("壊れた設定には書き足さず、画面では off と出す", async () => {
    await settle("[]");
    const boss = await signIn("code-admin");
    expect(await listed(boss)).toMatchObject({ mode: "off" });
    expect((await put(boss, "observe", "off")).status).toBe(409);
    expect(await settings()).toBe("[]");
    expect(await changes()).toEqual([]);
  });

  it("記録の表がまだ無い D1 では、この切り替えだけを断り、レビューする対象は変えられる", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec(`ALTER TABLE ${TABLE} RENAME TO ${TABLE}_later`);
    try {
      expect((await call(PATH, boss)).status).toBe(503);
      expect((await put(boss, "observe", "off")).status).toBe(503);
      expect(await settings()).toBe("{}");
      const body = {
        repository: "acme/app",
        target: "all",
        shown: null,
        limits_checked: false,
        per_day: null,
        shown_per_day: null,
      };
      const merge = await call("/api/accounts/acme/merge", { ...boss, method: "PUT", body });
      expect(merge.status).toBe(200);
    } finally {
      await env.DB.exec(`ALTER TABLE ${TABLE}_later RENAME TO ${TABLE}`);
      await env.DB.exec("DELETE FROM review_target_changes");
    }
  });
});
