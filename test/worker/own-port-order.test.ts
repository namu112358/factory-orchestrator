/**
 * 起動用 API の使い方を、人が自分の分だけ選ぶところ（src/console/own-port-order-api.ts・src/dispatch/owner-port-orders.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { carryOwnerPortOrders, ownerPortOrdersIn } from "../../src/dispatch/ports.ts";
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

const OWN = "/api/accounts/acme/own-port-order";

const shown = async (who: Call) => (await call(OWN, who)).json();
const put = async (who: Call, order: unknown, own: unknown, over: object = {}) => {
  const body = { repository: "acme/app", order, shown: { own, shared: "first" }, ...over };
  return (await call(OWN, { ...who, method: "PUT", body })).status;
};
const answer = (...choices: object[]) => ({
  repositories: [
    { repository: REPOSITORY, choices },
    { repository: HIDDEN, choices: [] },
  ],
});
/** 本体の Worker が重ねる選択 */
const used = async () =>
  ownerPortOrdersIn(
    await carryOwnerPortOrders({ DB: env.DB, GITHUB_REPOSITORY: REPOSITORY }, null),
  );

beforeAll(prepareConsole);
beforeEach(async () => {
  await seedWithHidden();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', '{"fire_port_order":"first"}', ?)`,
  )
    .bind(NOW)
    .run();
});
afterEach(async () => {
  await cleanWithHidden();
  await env.DB.exec("DELETE FROM owner_port_orders");
});

describe("自分の、起動用 API の使い方", () => {
  it("管理しない人が自分の分だけ選べ、本体の Worker が読む。ほかの人の分は変わらず、戻すと消える", async () => {
    const [a, b] = [await signIn("code-a"), await signIn("code-b")];
    const mine = { login: "dev-a", order: "rotate" };
    const other = { login: "dev-b", order: "first" };
    expect(await shown(a)).toEqual(answer());
    expect(await put(a, "rotate", null, { login: "dev-b" })).toBe(200);
    expect(await used(), "ほかの人を名指ししても、書くのは自分の分").toEqual([mine]);
    expect(await put(b, "rotate", null)).toBe(200);
    expect(await put(b, "first", "rotate")).toBe(200);
    expect(await used()).toEqual([mine, other]);
    expect(await shown(a), "ほかの人の選択は見えない").toEqual(answer(mine));
    expect(await shown(await signIn("code-admin")), "CONSOLE_ADMINS の人には見える").toEqual(
      answer(mine, other),
    );

    expect(await put(a, null, "rotate")).toBe(200);
    expect(await shown(a)).toEqual(answer());
    expect(await used()).toEqual([other]);
  });

  it("画面に出ていた自分の使い方か既定が今と違えば、書かずに 409 を返す。もう頼んだ使い方なら断らない", async () => {
    const a = await signIn("code-a");
    expect(await put(a, "rotate", "first"), "自分").toBe(409);
    const old = { shown: { own: null, shared: "rotate" } };
    expect(await put(a, "rotate", null, old), "既定").toBe(409);
    expect(await used()).toEqual([]);
    expect(await put(a, "rotate", null)).toBe(200);
    expect(await put(a, "rotate", null), "送り直し").toBe(200);
  });

  it("選べない値・見られないリポジトリ・入れない人は断る", async () => {
    const a = await signIn("code-a");
    for (const order of ["most-room", "random", undefined]) {
      expect(await put(a, order, null), String(order)).toBe(400);
    }
    const helper = await signIn("code-helper");
    for (const repository of ["acme/secret", "acme/unknown", "other/app"]) {
      expect(await put(helper, "rotate", null, { repository }), repository).toBe(400);
    }
    expect((await call(OWN, await signIn("code-outsider"))).status).toBe(403);
    expect(await used()).toEqual([]);
    expect(await put(helper, "rotate", null), "コラボレーターも、自分の分は選べる").toBe(200);
    expect(await used()).toEqual([{ login: "helper", order: "rotate" }]);
  });

  it("表がまだ無い D1 では、断る", async () => {
    await env.DB.exec("ALTER TABLE owner_port_orders RENAME TO owner_port_orders_later");
    try {
      expect((await call(OWN, await signIn("code-a"))).status).toBe(503);
    } finally {
      await env.DB.exec("ALTER TABLE owner_port_orders_later RENAME TO owner_port_orders");
    }
  });
});
