/**
 * 見立てのラベルを GitHub に付けるかの切り替え（src/console/label-write-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { scopeFor } from "../../src/repository/scope.ts";
import {
  call,
  type Call,
  cleanConsole,
  consoleEnv,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const LABELS = "/api/accounts/acme/labels";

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
      "SELECT repository, from_write, to_write, changed_by, changed_at FROM label_write_changes ORDER BY id",
    ).all()
  ).results;
const put = (who: Call, write: unknown, repository = "acme/app") =>
  call(LABELS, { ...who, method: "PUT", body: { repository, write } });
const shown = async (who: Call) => (await call(LABELS, who)).json();

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec("DELETE FROM label_write_changes");
});

describe("ラベルを付けるかの切り替え", () => {
  it("ほかの設定を残して切り替え、本体の Worker がその値で動き、だれがいつ変えたかを残す", async () => {
    await settle('{"BASE_BRANCH":"develop","ISSUE_LABEL_MODEL":"claude-sonnet-5-6"}');
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toEqual({
      admin: true,
      repositories: [
        {
          repository: REPOSITORY,
          mode: "shadow",
          write: null,
          changed_by: null,
          changed_at: null,
        },
      ],
    });

    expect(await (await put(boss, true)).json()).toEqual({ changed: true, write: true });
    expect(await scopeFor(env, REPOSITORY)).toMatchObject({
      BASE_BRANCH: "develop",
      ISSUE_LABEL_MODEL: "claude-sonnet-5-6",
      ISSUE_LABEL_WRITE: "true",
    });
    expect(await (await put(boss, true)).json(), "同じ値").toEqual({ changed: false, write: true });
    expect((await put(boss, false)).status).toBe(200);
    expect(await scopeFor(env, REPOSITORY)).toMatchObject({ ISSUE_LABEL_WRITE: "false" });

    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await changes()).toEqual([
      { ...by, from_write: null, to_write: 1 },
      { ...by, from_write: 1, to_write: 0 },
    ]);
    expect(await shown(boss)).toMatchObject({
      repositories: [{ write: false, changed_by: "boss", changed_at: NOW }],
    });
  });

  it("管理しない人は見るだけ。見られないリポジトリ・形の合わない要求は断る", async () => {
    const member = await signIn("code-a");
    expect((await put(member, true)).status).toBe(403);
    expect(await shown(member)).toMatchObject({
      admin: false,
      repositories: [{ repository: REPOSITORY }],
    });
    expect((await call(LABELS, await signIn("code-outsider"))).status).toBe(403);
    const boss = await signIn("code-admin");
    expect((await put(boss, "true")).status, "真偽でない値").toBe(400);
    expect((await put(boss, true, "acme/unknown")).status, "台帳に無い").toBe(400);
    expect(await settings()).toBe("{}");
    expect(await changes()).toEqual([]);
  });

  it("GitHub で見られないリポジトリは、管理する人にも出さず、切り替えさせない", async () => {
    await env.DB.exec(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('Acme/secret', 'live', '{}', 0)",
    );
    try {
      const boss = await signIn("code-admin-external");
      expect(JSON.stringify(await shown(boss))).not.toContain("secret");
      expect((await put(boss, true, "acme/secret")).status).toBe(400);
    } finally {
      await env.DB.exec("DELETE FROM repositories WHERE repository = 'Acme/secret'");
    }
  });

  it("設定が JSON のオブジェクトでなければ、書き換えずに断る", async () => {
    const boss = await signIn("code-admin");
    for (const broken of ["{", "[]"]) {
      await settle(broken);
      expect((await put(boss, true)).status, broken).toBe(409);
      expect(await settings()).toBe(broken);
    }
    expect(await changes()).toEqual([]);
  });

  it("読んでから書くまでの間に設定が変わったら、書かずに 409 を返す", async () => {
    const boss = await signIn("code-admin");
    const raced = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        await settle('{"BASE_BRANCH":"next"}');
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    const answer = await put({ ...boss, env: consoleEnv({ DB: raced }) }, true);
    expect(answer.status).toBe(409);
    expect(await settings()).toBe('{"BASE_BRANCH":"next"}');
    expect(await changes()).toEqual([]);
  });

  it("表がまだ無い D1 では、理由を出して閉じ、設定も変えない", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE label_write_changes RENAME TO label_write_changes_later");
    try {
      expect((await call(LABELS, boss)).status).toBe(503);
      expect((await put(boss, true)).status).toBe(503);
      expect(await settings()).toBe("{}");
    } finally {
      await env.DB.exec("ALTER TABLE label_write_changes_later RENAME TO label_write_changes");
    }
  });
});
