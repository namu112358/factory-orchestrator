import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { CONSOLE_VALUES, renderConsoleConfig } from "../../scripts/render-console-config.ts";
import { parseJsonc } from "../../scripts/render-wrangler-config.ts";

const root = join(import.meta.dirname, "..", "..");
const base = parseJsonc(readFileSync(join(root, "wrangler.console.jsonc"), "utf8"));
const D1 = "11111111-2222-3333-4444-555555555555";
const given = Object.fromEntries(
  CONSOLE_VALUES.required.map((name) => [`CONSOLE_SECRET_${name}`, `value-of-${name}`]),
);
const env = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  DEPLOY_ENVIRONMENT: "factory-console",
  ...given,
};

describe("管理画面の配りの設定", () => {
  it("口座・名前・D1 を差し込み、値は秘密の値として分ける（設定のファイルに入れない）", () => {
    const r = renderConsoleConfig(base, { ...env, CONSOLE_SECRET_CONSOLE_ADMINS: "boss" }, D1);
    assert.ok(r.ok);
    assert.equal(r.config.name, "factory-console");
    assert.equal(r.config.account_id, "a".repeat(32));
    assert.deepEqual(r.config.d1_databases, [
      { binding: "DB", database_name: "factory-records", database_id: D1 },
    ]);
    assert.equal((r.config as { main?: string }).main, "console/src/server.ts");
    assert.deepEqual(
      (r.config as { assets?: unknown }).assets,
      { binding: "ASSETS", run_worker_first: true },
      "静的なファイルも、Worker が Access の印を確かめてから返す",
    );
    assert.deepEqual(
      new Set(Object.keys(r.secrets)),
      new Set([...CONSOLE_VALUES.required, "CONSOLE_ADMINS"]),
    );
    assert.doesNotMatch(JSON.stringify(r.config), /value-of-/u);
  });

  it("要る値・口座・D1 が無ければ、作らずに名前だけを返す（値は出さない）", () => {
    const r = renderConsoleConfig(base, { DEPLOY_ENVIRONMENT: "factory-console" }, "");
    assert.ok(!r.ok);
    assert.equal(r.errors.length, 2 + CONSOLE_VALUES.required.length);
    const placeholder = renderConsoleConfig(base, env, "00000000-0000-0000-0000-000000000000");
    assert.ok(!placeholder.ok, "仮の ID のままでは作らない");
  });

  it("ほかのアカウントの App の値は、形が違えば作らない（値は出さない）", () => {
    const placed = (value: string) =>
      renderConsoleConfig(base, { ...env, CONSOLE_SECRET_GITHUB_APP_CLIENTS: value }, D1);
    const good = placed("Acme:Iv1.a:secret-a\nother:Iv1.b:secret-b\n");
    assert.ok(good.ok);
    assert.doesNotMatch(JSON.stringify(good.config), /secret-a/u);
    for (const value of ["acme:Iv1.a", "acme:Iv1.a:secret-a:x", "a:b:c,a:d:e", "{}"]) {
      const bad = placed(value);
      assert.ok(!bad.ok, value);
      assert.equal(bad.errors.length, 1);
      assert.doesNotMatch(bad.errors.join("\n"), /secret-a|Iv1/u);
    }
  });

  it("要る値の一覧は、wrangler.console.jsonc の secrets.required と同じ", () => {
    const required = (base as { secrets: { required: string[] } }).secrets.required;
    assert.deepEqual(required, [...CONSOLE_VALUES.required]);
  });

  it("src/console/ が読む値の名前は、配りが入れる値の一覧にある", () => {
    const dir = join(root, "src", "console");
    const used = new Set<string>();
    for (const file of readdirSync(dir, { recursive: true }) as string[]) {
      if (!file.endsWith(".ts")) continue;
      const source = readFileSync(join(dir, file), "utf8");
      for (const m of source.matchAll(/\benv\??\.([A-Z][A-Z0-9_]{3,})\b/gu)) used.add(m[1] ?? "");
    }
    assert.ok(used.has("ACCESS_AUD"), "読む名前を拾えている");
    const known = new Set<string>([...CONSOLE_VALUES.required, ...CONSOLE_VALUES.optional]);
    assert.deepEqual(
      [...used].filter((name) => !known.has(name)),
      [],
    );
  });
});
