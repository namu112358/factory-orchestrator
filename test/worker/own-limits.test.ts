/**
 * 同時に進める Issue の数を、人が自分の分だけ選ぶところ（src/console/own-limits-api.ts・src/dispatch/owner-limits.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { carryOwnerLimits, ownerLimitsIn } from "../../src/dispatch/ports.ts";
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

const OWN = "/api/accounts/acme/own-limits";

const register = (login: string) =>
  env.DB.prepare(
    `INSERT INTO fire_ports (account, login, repository, kind, slot, label, key_id, wrapped_key, iv,
       ciphertext, token_tail, updated_at, updated_by)
     VALUES ('acme', ?1, 'acme/other', 'implement', 0, '', 'k', 'w', 'i', 'c', 'tail', 1, ?1)`,
  )
    .bind(login)
    .run();
const put = (who: Call, limit: unknown, over: object = {}) =>
  call(OWN, {
    ...who,
    method: "PUT",
    body: { repository: "acme/app", kind: "implement", limit, ...over },
  });
const shown = async (who: Call) => (await call(OWN, who)).json();
const answer = (implement: number | null, registered: boolean) => ({
  registered,
  repositories: [
    {
      repository: REPOSITORY,
      limits: { implement, "refine-scope": null, "refine-priority": null },
    },
  ],
});
const scoped = (db: D1Database = env.DB) => ({ DB: db, GITHUB_REPOSITORY: REPOSITORY });
const seen = async () => ownerLimitsIn(await carryOwnerLimits(scoped(), null));

beforeAll(prepareConsole);
beforeEach(async () => {
  await seed();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', '{\"limits\":{}}', ?)",
  )
    .bind(NOW)
    .run();
});
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec("DELETE FROM owner_limits");
});

describe("自分の、同時に進める数", () => {
  it("管理しない人が自分の分だけ選べ、本体の Worker が読む。戻すと消える", async () => {
    await register("dev-a");
    const member = await signIn("code-a");
    expect(await shown(member)).toEqual(answer(null, true));
    expect((await put(member, 6)).status).toBe(200);
    expect((await put(member, 7)).status).toBe(200);
    expect(await shown(member)).toEqual(answer(7, true));
    expect(await shown(await signIn("code-b")), "ほかの人").toEqual(answer(null, false));
    expect(await seen()).toEqual([{ login: "dev-a", kind: "implement", max: 7, registered: true }]);

    expect((await put(member, null)).status).toBe(200);
    expect(await shown(member)).toEqual(answer(null, true));
    const bare = scoped();
    expect(await carryOwnerLimits(bare, null), "選んだ人がいない").toBe(bare);
  });

  it("自分の口の無い人は、リポジトリの数より多くできない。口を消した後も、超えない", async () => {
    const member = await signIn("code-b");
    expect((await put(member, 4)).status).toBe(403);
    expect((await put(member, 2)).status).toBe(200);
    await register("dev-b");
    expect((await put(member, 9)).status).toBe(200);
    await env.DB.exec("DELETE FROM fire_ports");
    expect(await shown(member)).toEqual(answer(3, false));
    expect(await seen()).toMatchObject([{ login: "dev-b", max: 9, registered: false }]);
  });

  it("本体の Worker の数がまだ分からなければ、口の無い人は選べない", async () => {
    await env.DB.exec("DELETE FROM worker_status");
    expect((await put(await signIn("code-b"), 1)).status).toBe(403);
  });

  it("形の合わない数・見られないリポジトリ・入れない人は断る", async () => {
    await register("dev-a");
    const member = await signIn("code-a");
    for (const limit of [0, 11, 1.5, "3", undefined]) {
      expect((await put(member, limit)).status, String(limit)).toBe(400);
    }
    expect((await put(member, 2, { kind: "refine" })).status).toBe(400);
    expect((await put(member, 2, { repository: "acme/unknown" })).status).toBe(400);
    expect((await call(OWN, await signIn("code-outsider"))).status).toBe(403);
    expect(await seen()).toEqual([]);
  });

  it("表がまだ無い D1 では、画面は断り、本体の Worker はリポジトリの数で動く。D1 が答えないときは、前の数のまま", async () => {
    const before = { ownerLimits: [{ login: "dev-a", kind: "implement", max: 1 }] };
    await env.DB.exec("ALTER TABLE owner_limits RENAME TO owner_limits_later");
    try {
      expect((await call(OWN, await signIn("code-a"))).status).toBe(503);
      expect(ownerLimitsIn(await carryOwnerLimits(scoped(), before))).toEqual([]);
    } finally {
      await env.DB.exec("ALTER TABLE owner_limits_later RENAME TO owner_limits");
    }
    const down = {
      prepare: () => {
        throw new Error("D1_ERROR: down");
      },
    } as unknown as D1Database;
    expect(ownerLimitsIn(await carryOwnerLimits(scoped(down), before))).toEqual(before.ownerLimits);
  });
});
