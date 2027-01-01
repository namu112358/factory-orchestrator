/**
 * よそのアカウントのインストールを消してよいか（src/ingest/core/uninstall.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  appOwnerIdOf,
  createdInstallOf,
  type Installed,
  installedOf,
  pickRemovals,
} from "../../src/ingest/core/uninstall.ts";

const HOUR_MS = 3_600_000;
const keepers = { appOwnerId: 100, logins: new Set(["env-owner"]) };
const on = (id: number, accountId: number, login = `stranger-${id}`): Installed => ({
  id,
  account: { id: accountId, login },
});

describe("読み方", () => {
  it("名前は小文字にする", () => {
    const item = { id: 1, account: { id: 2, login: "Env-Owner", type: "User" }, app_id: 42 };
    assert.deepEqual(installedOf(item), on(1, 2, "env-owner"));
  });

  it("ID か名前を読めないインストールは null", () => {
    for (const item of [
      null,
      { id: 1 },
      { id: 1, account: null },
      { id: 1, account: { login: "stranger" } },
      { id: 1, account: { id: 2, slug: "enterprise" } },
      { id: 1, account: { id: 2, login: "" } },
      { id: 1, account: { id: "2", login: "stranger" } },
      { id: 0, account: { id: 2, login: "stranger" } },
      { account: { id: 2, login: "stranger" } },
    ])
      assert.equal(installedOf(item), null, JSON.stringify(item));
  });

  it("App が入った出来事だけから、インストールを読む", () => {
    const installation = { id: 1, account: { id: 2, login: "Stranger" } };
    const created = { action: "created", installation };
    assert.deepEqual(createdInstallOf("installation", created), on(1, 2, "stranger"));
    assert.equal(createdInstallOf("installation_repositories", created), null);
    for (const payload of [
      null,
      { action: "created" },
      { action: "created", installation: { id: 1 } },
      { action: "deleted", installation },
      { action: "unsuspend", installation },
    ])
      assert.equal(createdInstallOf("installation", payload), null, JSON.stringify(payload));
  });

  it("App の持ち主の ID", () => {
    assert.equal(appOwnerIdOf({ owner: { id: 100, login: "x" } }), 100);
    for (const json of [
      undefined,
      {},
      { owner: null },
      { owner: { login: "x" } },
      { owner: { id: 100, slug: "x" } },
    ])
      assert.equal(appOwnerIdOf(json), null);
  });
});

describe("pickRemovals", () => {
  const strangers = (count: number) => Array.from({ length: count }, (_, i) => on(i + 1, 200 + i));

  it("1 回に 10 件まで。残すものは選ばない", () => {
    const kept = [on(900, 100, "renamed"), on(901, 300, "env-owner")];
    assert.equal(pickRemovals([...kept, ...strangers(11)], keepers, 0).length, 10);
    assert.deepEqual(pickRemovals(kept, keepers, 0), []);
    assert.equal(pickRemovals([...kept, ...strangers(3)], keepers, 5 * HOUR_MS).length, 3);
  });

  it("消せないものが残り続けても、毎時の回で全部に当たる", () => {
    for (const count of [11, 20, 25, 1000]) {
      const tried = new Set<number>();
      for (let hour = 0; hour < Math.ceil(count / 10); hour += 1)
        for (const one of pickRemovals(strangers(count), keepers, (490_000 + hour) * HOUR_MS))
          tried.add(one.id);
      assert.equal(tried.size, count);
    }
  });
});
