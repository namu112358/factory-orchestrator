/**
 * GitHub で Admin の権限を持つ人が、CONSOLE_ADMINS に無くても、そのリポジトリの設定だけを変えられること（src/console/managers.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  type Call,
  call,
  cleanConsole,
  PORTS,
  port,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const HIDDEN = "Acme/secret";
const CLAUDE_KEYS = "/api/accounts/acme/claude";

/** リポジトリごとの設定を変える要求。道ごとに 1 つずつ */
type Change = { path: string; body: Record<string, unknown> };
const MODE: Change = { path: "/api/accounts/acme/repositories", body: { mode: "paused" } };
const CHANGES: Change[] = [
  MODE,
  { path: "/api/accounts/acme/limits", body: { kind: "implement", limit: 2, shown: null } },
  { path: "/api/accounts/acme/merge", body: { merge_mode: "hotl", shown: null } },
  { path: "/api/accounts/acme/trunk", body: { feature: "merge-protection", on: true } },
  { path: "/api/accounts/acme/labels", body: { write: true } },
  {
    path: "/api/accounts/acme/instructions",
    body: { base: 0, instructions: "決済は重く見る" },
  },
];
const change = async (who: Call, { path, body }: Change, repository: string): Promise<number> =>
  (await call(path, { ...who, method: "PUT", body: { repository, ...body } })).status;

const TABLES = [
  "limit_changes",
  "merge_mode_changes",
  "trunk_feature_changes",
  "label_write_changes",
  "label_instructions",
];

beforeAll(prepareConsole);
beforeEach(async () => {
  await seed();
  await env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'shadow', '{}', 0)",
  )
    .bind(HIDDEN)
    .run();
});
afterEach(async () => {
  await cleanConsole();
  await env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(HIDDEN).run();
  await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});

describe("GitHub の Admin の権限で、リポジトリの設定を変える", () => {
  it.each(CHANGES)(
    "Admin のリポジトリだけを変えられ、変えられるかも、リポジトリごとに答える（$path）",
    async (setting) => {
      const lead = await signIn("code-lead");
      const seen = await (await call(setting.path, lead)).json();
      expect(seen).toMatchObject({
        repositories: [
          { repository: REPOSITORY, admin: true },
          { repository: HIDDEN, admin: false },
        ],
      });
      expect(await change(lead, setting, "acme/app")).toBe(200);
      expect(await change(lead, setting, "acme/secret"), "見えるが Admin でない").toBe(403);
      expect(await change(lead, setting, "acme/unknown"), "台帳に無い").toBe(403);
    },
  );

  it("切り替えの記録に、切り替えた人の名前が残る", async () => {
    expect(await change(await signIn("code-lead"), MODE, "acme/app")).toBe(200);
    const kept = await env.DB.prepare(
      "SELECT repository, to_mode, changed_by FROM repository_mode_changes",
    ).all();
    expect(kept.results).toEqual([
      { repository: REPOSITORY, to_mode: "paused", changed_by: "lead" },
    ]);
  });

  it("別のアカウントの App でログインし直しても、前のアカウントの権限を持ち越す", async () => {
    const first = await signIn("code-lead", "access-lead");
    const both = await signIn("code-lead-other", "access-lead", { cookie: first.cookie });
    expect(await change(both, MODE, "acme/app")).toBe(200);
    expect(await change(both, MODE, "acme/secret")).toBe(403);
  });

  it("GitHub で Admin を外された人は、ログインし直すと変えられない", async () => {
    await signIn("code-lead", "access-lead");
    const removed = await signIn("code-lead-removed", "access-lead");
    expect(await change(removed, MODE, "acme/app")).toBe(403);
  });

  it("アカウント全体に効くもの（Claude API のキー・ほかの人の口・GitHub App）は、扱えない", async () => {
    const other = await signIn("code-a");
    expect((await call(PORTS, { ...other, method: "PUT", body: port() })).status).toBe(200);
    const lead = await signIn("code-lead");
    expect(await (await call(PORTS, lead)).json()).toMatchObject({ admin: false, ports: [] });
    const place = { repository: "acme/app", kind: "", slot: 0, login: "dev-a" };
    expect((await call(PORTS, { ...lead, method: "DELETE", body: place })).status).toBe(403);
    expect((await call(CLAUDE_KEYS, { ...lead, method: "PUT", body: {} })).status).toBe(403);
    const app = { account: "acme" };
    expect((await call("/api/apps", { ...lead, method: "PUT", body: app })).status).toBe(403);
  });
});
