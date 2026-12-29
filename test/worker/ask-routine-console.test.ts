/**
 * 判定用の Routine の登録（src/console/ask-routine-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { askRoutinesOf } from "../../src/dispatch/ask-store.ts";
import {
  call,
  cleanConsole,
  FIRE_URL,
  NOW,
  portKey,
  prepareConsole,
  seed,
  signIn,
  TOKEN,
} from "./support/console.ts";

const PATH = "/api/accounts/acme/ask-routine";
const given = { url: FIRE_URL, token: TOKEN };

const shown = async (who: object) => (await call(PATH, who)).json();
const opened = (account = "acme") =>
  askRoutinesOf({ DB: env.DB, FIRE_PORTS_PRIVATE_KEY: portKey.privateJwk }, account);

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec("DELETE FROM ask_routines; DELETE FROM routine_asks");
});

it("管理する人が登録すると、本体の Worker だけが開ける。画面には末尾だけを返す", async () => {
  const boss = await signIn("code-admin");
  expect(await shown(boss)).toEqual({ admin: true, ready: true, routine: null });
  const saved = await call(PATH, { ...boss, method: "PUT", body: given });
  expect(saved.status).toBe(200);
  expect(await opened()).toEqual([given]);
  const body = JSON.stringify(await shown(await signIn("code-a")));
  expect(JSON.parse(body)).toMatchObject({
    admin: false,
    routine: { token_tail: TOKEN.slice(-4), updated_by: "boss", current: true, last: null },
  });
  expect(body).not.toContain(TOKEN);
  expect(body).not.toContain(FIRE_URL);

  await env.DB.exec(
    "INSERT INTO ask_routines SELECT 'other', slot, key_id, wrapped_key, iv, ciphertext, token_tail, updated_at, updated_by FROM ask_routines",
  );
  expect(await opened("other"), "別のアカウントの行に写しても開かない").toEqual([]);

  expect((await call(PATH, { ...boss, method: "DELETE", body: {} })).status).toBe(200);
  expect(await opened()).toEqual([]);
});

it("管理する人でなければ変えられず、許したホストのほかの URL は置けない", async () => {
  const member = await signIn("code-a");
  expect((await call(PATH, { ...member, method: "PUT", body: given })).status).toBe(403);
  expect((await call(PATH, { ...member, method: "DELETE", body: {} })).status).toBe(403);
  const boss = await signIn("code-admin");
  const elsewhere = { ...given, url: "https://example.com/fire" };
  expect((await call(PATH, { ...boss, method: "PUT", body: elsewhere })).status).toBe(400);
  expect(await opened()).toEqual([]);
});

it.each([
  ["answered", NOW, "answered"],
  ["failed", NOW, "failed"],
  ["claimed", NOW + 1, "waiting"],
  ["fired", NOW, "silent"],
])("最後の判定の様子を出す（%s・期限 %i → %s）", async (state, expiresAt, words) => {
  const boss = await signIn("code-admin");
  await call(PATH, { ...boss, method: "PUT", body: given });
  const ask = env.DB.prepare(
    `INSERT INTO routine_asks (id, repository, kind, subject, state, token_hash, fired_at,
       expires_at, context) VALUES (?, ?, 'pull-risk', ?, ?, 'x', ?, ?, '{}')`,
  );
  await ask.bind("a", "Acme/app", "1@a", state, NOW, expiresAt).run();
  await ask.bind("b", "other/tool", "1@a", "failed", NOW + 5, NOW + 5).run();
  expect(await shown(boss)).toMatchObject({ routine: { last: { state: words, fired_at: NOW } } });
});
