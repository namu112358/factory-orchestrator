/**
 * Worker が読む秘密の値・変数の名前の表と、足りない名前の判定（Issue #323。src/core/env-names.ts）
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ENV_NAMES,
  isKnownEnvName,
  missingEnv,
  missingSecrets,
  presentEnvNames,
  secretNamesOfList,
} from "../../src/core/env-names.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const requiredNames = ENV_NAMES.filter((r) => r.need === "required" && !r.prefix).map(
  (r) => r.name,
);
const optionalNames = ENV_NAMES.filter((r) => r.need === "optional" && !r.prefix).map(
  (r) => r.name,
);

describe("missingEnv（足りない名前の判定）", () => {
  it("全部あれば、どちらも空", () => {
    const present = new Set([...requiredNames, ...optionalNames]);
    assert.deepEqual(missingEnv(present), { required: [], optional: [] });
  });

  it("required が足りなければ、足りない名前を名前の順で返す", () => {
    const present = new Set(
      [...requiredNames, ...optionalNames].filter(
        (n) => n !== "STATE_READ_KEY" && n !== "GITHUB_WEBHOOK_SECRET",
      ),
    );
    assert.deepEqual(missingEnv(present), {
      required: ["GITHUB_WEBHOOK_SECRET", "STATE_READ_KEY"],
      optional: [],
    });
  });

  it("optional だけ足りなければ、required は空で optional に名前の順で出る", () => {
    const present = new Set(
      [...requiredNames, ...optionalNames].filter(
        (n) => n !== "SLACK_BOT_TOKEN" && n !== "GITHUB_READ_TOKEN",
      ),
    );
    assert.deepEqual(missingEnv(present), {
      required: [],
      optional: ["GITHUB_READ_TOKEN", "SLACK_BOT_TOKEN"],
    });
  });

  it("何も無ければ、表の名前が全部出る（名前の順）", () => {
    const missing = missingEnv(new Set());
    assert.deepEqual(missing.required, [...requiredNames].sort());
    assert.deepEqual(missing.optional, [...optionalNames].sort());
  });

  it("空の文字列（空白だけも）は無いとみなす。文字列でない値も入れない", () => {
    const env: Record<string, unknown> = Object.fromEntries(requiredNames.map((n) => [n, "x"]));
    env.SIGNAL_KEY = "";
    env.ROUTINE_CLAIM_KEY = "  ";
    env.DB = {};
    const present = presentEnvNames(env);
    assert.equal(present.has("SIGNAL_KEY"), false);
    assert.equal(present.has("ROUTINE_CLAIM_KEY"), false);
    assert.equal(present.has("DB"), false);
    assert.deepEqual(missingEnv(present).required, ["ROUTINE_CLAIM_KEY", "SIGNAL_KEY"]);
  });

  it("前置きの行（ROUTINE_FIRE_PORTS_）は、足りない判定に出ない", () => {
    const missing = missingEnv(new Set());
    const all = [...missing.required, ...missing.optional];
    assert.equal(all.includes("ROUTINE_FIRE_PORTS_"), false);
    assert.equal(
      ENV_NAMES.some((r) => r.prefix && r.name === "ROUTINE_FIRE_PORTS_"),
      true,
      "前置きの行は表にある",
    );
    assert.equal(isKnownEnvName("ROUTINE_FIRE_PORTS_DEV_A"), true);
  });
});

const secretRequired = ENV_NAMES.filter(
  (r) => r.kind === "secret" && r.need === "required" && !r.prefix,
).map((r) => r.name);
const secretOptional = ENV_NAMES.filter(
  (r) => r.kind === "secret" && r.need === "optional" && !r.prefix,
).map((r) => r.name);
const varNames = ENV_NAMES.filter((r) => r.kind === "var").map((r) => r.name);

/** wrangler secret list --format json の答えの形（値は入っていない） */
const listOf = (names: readonly string[]): string =>
  JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));

describe("missingSecrets（配りの関門で、足りない秘密の値の判定。Issue #350）", () => {
  it("秘密の値が全部あれば、どちらも空（変数が無くても止めない）", () => {
    const present = new Set([...secretRequired, ...secretOptional]);
    assert.deepEqual(missingSecrets(present), { required: [], optional: [] });
  });

  it("必ず要るものが欠けていれば、欠けた名前を名前の順で返す", () => {
    const present = new Set(
      [...secretRequired, ...secretOptional].filter(
        (n) => n !== "STATE_READ_KEY" && n !== "GITHUB_WEBHOOK_SECRET",
      ),
    );
    assert.deepEqual(missingSecrets(present), {
      required: ["GITHUB_WEBHOOK_SECRET", "STATE_READ_KEY"],
      optional: [],
    });
  });

  it("機能を使うときだけ要るものだけ欠けていれば、required は空", () => {
    const present = new Set(secretRequired);
    const missing = missingSecrets(present);
    assert.deepEqual(missing.required, []);
    assert.deepEqual(missing.optional, [...secretOptional].sort());
    assert.ok(missing.optional.includes("GITHUB_READ_TOKEN"));
  });

  it("何も無ければ、表の秘密の値が全部出る。変数の名前と前置きの行は出ない", () => {
    const missing = missingSecrets(new Set());
    assert.deepEqual(missing.required, [...secretRequired].sort());
    assert.deepEqual(missing.optional, [...secretOptional].sort());
    for (const name of [...missing.required, ...missing.optional]) {
      assert.ok(!varNames.includes(name), `変数の名前が出た: ${name}`);
    }
    assert.ok(!missing.optional.includes("ROUTINE_FIRE_PORTS_"));
  });

  it("表に無い名前（人ごとの口など）が Worker にあっても、判定は変わらない", () => {
    const present = new Set([...secretRequired, "ROUTINE_FIRE_PORTS_example-user", "EXTRA"]);
    assert.deepEqual(missingSecrets(present).required, []);
  });

  it("必ず要る秘密の値は、wrangler.jsonc の secrets.required と同じ 6 つ", () => {
    assert.equal(secretRequired.length, 6);
    assert.deepEqual([...secretRequired].sort(), [...requiredNames].sort());
  });
});

describe("secretNamesOfList（wrangler secret list の答えを読む。Issue #350）", () => {
  it("名前の一覧を読む（名前のほかの項目は読まない）", () => {
    assert.deepEqual(secretNamesOfList(listOf(["A_KEY", "B_KEY"])), new Set(["A_KEY", "B_KEY"]));
    assert.deepEqual(secretNamesOfList("[]"), new Set());
  });

  it("答えの前に JSON でない行があれば、[ で始まる最初の行から読む", () => {
    const text = `▲ [WARNING] something\n${listOf(["A_KEY"])}\n`;
    assert.deepEqual(secretNamesOfList(text), new Set(["A_KEY"]));
  });

  it("形が違えば読めない（null）", () => {
    for (const text of [
      "",
      "not json",
      '{"name":"A_KEY"}',
      '["A_KEY"]',
      '[{"type":"secret_text"}]',
      '[{"name":""}]',
      '[{"name":1}]',
      "[null]",
    ]) {
      assert.equal(secretNamesOfList(text), null, text);
    }
  });
});

describe("表とほかの所の突き合わせ", () => {
  it("表の名前は重ならない", () => {
    const names = ENV_NAMES.map((r) => r.name);
    assert.equal(new Set(names).size, names.length);
  });

  it("表の required の秘密の値の集合が、wrangler.jsonc の secrets.required と同じ", () => {
    const text = readFileSync(join(root, "wrangler.jsonc"), "utf8");
    const block = /"secrets"\s*:\s*\{\s*"required"\s*:\s*\[([^\]]*)\]/.exec(text);
    assert.ok(block, "wrangler.jsonc に secrets.required がある");
    const wrangler = [...block[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]).sort();
    const table = ENV_NAMES.filter((r) => r.kind === "secret" && r.need === "required")
      .map((r) => r.name)
      .sort();
    assert.deepEqual(table, wrangler);
    assert.equal(wrangler.length, 6);
  });

  it("src/ の .ts で読む名前（env.X・vars.X・[名前] の形。大文字と _）が、バインディングと古い名前を除いて、すべて表にある", () => {
    const text = readFileSync(join(root, "wrangler.jsonc"), "utf8");
    // バインディングの名前（"binding": "..."・"class_name" を持つ Durable Object の "name"）
    const bindings = new Set([
      ...[...text.matchAll(/"binding"\s*:\s*"([A-Z0-9_]+)"/g)].map((m) => m[1]),
      ...[...text.matchAll(/"name"\s*:\s*"([A-Z0-9_]+)"\s*,\s*"class_name"/g)].map((m) => m[1]),
    ]);
    assert.ok(bindings.has("DB") && bindings.has("DIRECTOR"), "バインディングを読めている");
    const files = (readdirSync(join(root, "src"), { recursive: true }) as string[]).filter((f) =>
      f.endsWith(".ts"),
    );
    const used = new Set<string>();
    for (const file of files) {
      const source = readFileSync(join(root, "src", file), "utf8");
      // env.X だけでなく、vars.X・record?.X・vars["X"]・(env as Record<string, unknown>)["X"] の形も拾う
      // （src/naming.ts・src/ports.ts・src/core/plan-ledger.ts はこの形で読む）
      for (const m of source.matchAll(/\b[a-z][A-Za-z]*\??\.([A-Z][A-Z0-9_]{3,})\b/g))
        used.add(m[1]);
      for (const m of source.matchAll(/\["([A-Z][A-Z0-9_]{3,})"\]/g)) used.add(m[1]);
    }
    assert.ok(used.has("PLAN_CONFLICT_RECHECK_MS"), "vars.<名前> の形も拾えている");
    // 表に入れない名前: 古い設定の有無を見るだけの ROUTINE_FIRE_PORTS（src/ports.ts）
    const ignored = new Set(["ROUTINE_FIRE_PORTS"]);
    const unknown = [...used]
      .filter((n) => !bindings.has(n) && !ignored.has(n) && !isKnownEnvName(n))
      .sort();
    assert.deepEqual(unknown, [], "表に無い名前");
  });
});
