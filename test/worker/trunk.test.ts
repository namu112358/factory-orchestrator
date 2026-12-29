/**
 * Trunk 向けの機能を管理画面で入・切する（src/console/trunk-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { usesTrunkAutoMerge } from "../../src/repository/repository.ts";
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
    body: { repository: "acme/app", feature: "merge-protection", on, ...over },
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
      repositories: [
        {
          repository: REPOSITORY,
          admin: true,
          features: { queue: false, "merge-protection": false, "auto-merge": false },
          other_queue: null,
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

  it("マージの列に Trunk を使うかは、台帳の値が環境の値に勝つ。入れると列のチェックを読まない設定にする", async () => {
    const boss = await signIn("code-admin");
    await env.DB.prepare(
      "INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
    )
      .bind(JSON.stringify({ tools: { MERGE_QUEUE_CHECK: "none" } }), NOW)
      .run();
    expect(await shown(boss)).toMatchObject(one({ features: { queue: true } }));
    const queue = { feature: "queue" };
    expect((await put(boss, false, queue)).status).toBe(200);
    expect(await settings()).toBe('{"MERGE_QUEUE_CHECK":"Mergify Merge Queue"}');
    expect(await shown(boss)).toMatchObject(one({ features: { queue: false } }));
    expect((await put(boss, true, queue)).status).toBe(200);
    expect(await settings()).toBe('{"MERGE_QUEUE_CHECK":"none"}');
    expect(await changes()).toMatchObject([
      { feature: "queue", from_on: null, to_on: 0 },
      { feature: "queue", from_on: 0, to_on: 1 },
    ]);
  });

  it("Mergify でも Trunk でもない列は、名前を出し、変えさせない", async () => {
    const boss = await signIn("code-admin");
    const text = '{"MERGE_QUEUE_CHECK":"My Queue"}';
    await settle(text);
    expect(await shown(boss)).toMatchObject(
      one({ features: { queue: false }, other_queue: "My Queue" }),
    );
    expect((await put(boss, true, { feature: "queue" })).status).toBe(409);
    expect(await settings()).toBe(text);
    expect((await put(boss, true)).status, "判定は入れられる").toBe(200);
  });

  it("Trunk Auto Merge は、本体の Worker が動かす組み合わせのときだけ入れられ、切るのはいつでもできる", async () => {
    const boss = await signIn("code-admin");
    const auto = { feature: "auto-merge" };
    for (const refused of [
      {},
      { TRUNK_MERGE_PROTECTION: "true" },
      { MERGE_QUEUE_CHECK: "none" },
      { MERGE_QUEUE_CHECK: "none", TRUNK_MERGE_PROTECTION: "false" },
    ]) {
      const text = JSON.stringify(refused);
      await settle(text);
      expect((await put(boss, true, auto)).status, text).toBe(409);
      expect(await settings()).toBe(text);
    }
    await settle('{"MERGE_QUEUE_CHECK":"none","TRUNK_MERGE_PROTECTION":"true"}');
    expect((await put(boss, true, auto)).status).toBe(200);
    const saved = JSON.parse((await settings()) ?? "") as Record<string, string>;
    expect(saved["TRUNK_AUTO_MERGE"]).toBe("true");
    expect(usesTrunkAutoMerge(saved)).toBe(true);

    await settle('{"TRUNK_AUTO_MERGE":"true"}');
    expect((await put(boss, false, auto)).status).toBe(200);
    expect(await settings()).toBe('{"TRUNK_AUTO_MERGE":"false"}');
  });

  it("条件を崩す切り替えは、Trunk Auto Merge も切にする。条件が戻っても、勝手に動き出さない", async () => {
    const boss = await signIn("code-admin");
    const running = {
      MERGE_QUEUE_CHECK: "none",
      TRUNK_MERGE_PROTECTION: "true",
      TRUNK_AUTO_MERGE: "true",
    };
    const saved = async () => JSON.parse((await settings()) ?? "") as Record<string, string>;
    const autoStopped = { feature: "auto-merge", from_on: 1, to_on: 0, changed_by: "boss" };
    for (const feature of ["merge-protection", "queue"]) {
      await env.DB.exec("DELETE FROM trunk_feature_changes");
      await settle(JSON.stringify(running));
      expect((await put(boss, false, { feature })).status, feature).toBe(200);
      expect(await changes()).toMatchObject([{ feature }, autoStopped]);
      expect((await put(boss, true, { feature })).status, feature).toBe(200);
      expect(await saved()).toEqual({ ...running, TRUNK_AUTO_MERGE: "false" });
      expect(usesTrunkAutoMerge(await saved())).toBe(false);
    }

    await settle(JSON.stringify({ ...running, TRUNK_MERGE_PROTECTION: "false" }));
    expect((await put(boss, true)).status, "D1 を直に変えて崩れていた").toBe(200);
    expect(usesTrunkAutoMerge(await saved())).toBe(false);
  });

  it("管理しない人は見るだけ。形の合わない要求・見ていないリポジトリは断る", async () => {
    const member = await signIn("code-a");
    expect((await put(member, true)).status).toBe(403);
    expect(await shown(member)).toMatchObject({ repositories: [{ admin: false }] });
    const boss = await signIn("code-admin");
    expect((await put(boss, "true")).status).toBe(400);
    expect((await put(boss, true, { feature: "toString" })).status, "知らない機能").toBe(400);
    expect((await put(boss, true, { repository: "acme/unknown" })).status).toBe(400);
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
