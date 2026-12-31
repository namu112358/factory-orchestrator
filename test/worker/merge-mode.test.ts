/**
 * Merge Mode と、支払い先の上限の印を、管理画面で選ぶ（src/console/merge-mode-api.ts）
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
  await env.DB.exec("DELETE FROM costs_capped_changes");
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

  it("古い画面からの要求は断り、設定も変えない", async () => {
    const boss = await signIn("code-admin");
    expect((await put(boss, "hotl", "hitl")).status).toBe(409);
    expect(await settings()).toBe("{}");
    expect(await changes()).toEqual([]);
  });
});

const COSTS = "/api/accounts/acme/costs";

const turn = (who: Call, on: unknown, repository = "acme/app") =>
  call(COSTS, { ...who, method: "PUT", body: { repository, on } });
const turns = async () =>
  (
    await env.DB.prepare(
      "SELECT repository, from_on, to_on, changed_by, changed_at FROM costs_capped_changes ORDER BY id",
    ).all()
  ).results;

describe("支払い先の上限の印を入・切する", () => {
  it("ほかの設定を残して書き、だれがいつ変えたかを残す", async () => {
    await settle('{"MERGE_MODE":"hotl"}');
    const boss = await signIn("code-admin");
    const row = { repository: REPOSITORY, admin: true };
    expect(await (await call(COSTS, boss)).json()).toEqual({
      repositories: [{ ...row, on: false, changed_by: null, changed_at: null }],
    });

    expect(await (await turn(boss, true)).json()).toEqual({ changed: true, on: true });
    expect(JSON.parse((await settings()) ?? "")).toEqual({
      MERGE_MODE: "hotl",
      COSTS_CAPPED: "true",
    });
    expect(await (await turn(boss, true)).json(), "送り直し").toEqual({ changed: false, on: true });
    expect((await turn(boss, false)).status).toBe(200);
    expect(await settings()).toContain('"COSTS_CAPPED":"false"');

    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await (await call(COSTS, boss)).json()).toEqual({
      repositories: [{ ...by, admin: true, on: false }],
    });
    expect(await turns()).toEqual([
      { ...by, from_on: null, to_on: 1 },
      { ...by, from_on: 1, to_on: 0 },
    ]);
  });

  it("本体の Worker が入と読まない値は、切と出す", async () => {
    await settle('{"COSTS_CAPPED":"True"}');
    const boss = await signIn("code-admin");
    expect(await (await call(COSTS, boss)).json()).toMatchObject({ repositories: [{ on: false }] });
  });
});

type Api = {
  path: string;
  table: string;
  send: (who: Call, repository?: string) => ReturnType<typeof call>;
  malformed: (who: Call) => ReturnType<typeof call>;
  records: () => Promise<unknown[]>;
};

const APIS: [string, Api][] = [
  [
    "Merge Mode",
    {
      path: PATH,
      table: "merge_mode_changes",
      send: (who, repository) => put(who, "hotl", null, repository),
      malformed: (who) => put(who, "hootl"),
      records: changes,
    },
  ],
  [
    "支払い先の上限の印",
    {
      path: COSTS,
      table: "costs_capped_changes",
      send: (who, repository) => turn(who, true, repository),
      malformed: (who) => turn(who, "true"),
      records: turns,
    },
  ],
];

const withoutTable = async (table: string, run: () => Promise<void>) => {
  await env.DB.exec(`ALTER TABLE ${table} RENAME TO ${table}_later`);
  try {
    await run();
  } finally {
    await env.DB.exec(`ALTER TABLE ${table}_later RENAME TO ${table}`);
  }
};

describe.each(APIS)("%s の API が断るとき", (_, { path, table, send, malformed, records }) => {
  it("管理しない人・形の合わない要求・見ていないリポジトリ・壊れた設定は断り、記録も残さない", async () => {
    const member = await signIn("code-a");
    expect((await send(member)).status).toBe(403);
    expect(await (await call(path, member)).json()).toMatchObject({
      repositories: [{ admin: false }],
    });
    const boss = await signIn("code-admin");
    expect((await malformed(boss)).status, "形が合わない").toBe(400);
    expect((await send(boss, "acme/unknown")).status, "見ていないリポジトリ").toBe(400);
    expect(await settings()).toBe("{}");
    await settle("[]");
    expect((await send(boss)).status, "設定が壊れている").toBe(409);
    expect(await settings()).toBe("[]");
    expect(await records()).toEqual([]);
  });

  it("表がまだ無い D1 では、理由を出して閉じ、設定も変えない", async () => {
    const boss = await signIn("code-admin");
    await withoutTable(table, async () => {
      expect((await call(path, boss)).status).toBe(503);
      expect((await send(boss)).status).toBe(503);
      expect(await settings()).toBe("{}");
    });
  });
});

it("印の記録の表がまだ無い D1 でも、Merge Mode は変えられる", async () => {
  const boss = await signIn("code-admin");
  await withoutTable("costs_capped_changes", async () => {
    expect((await put(boss, "hitl")).status).toBe(200);
  });
});
