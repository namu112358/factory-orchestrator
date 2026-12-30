/**
 * Worker が読む秘密の値・変数の名前の表と、足りない名前の判定（src/repository/core/env-names.ts）
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { byCodeUnit } from "../../src/flow/core/order.ts";
import { bindingsOf, type WorkerBinding } from "../../src/repository/core/env-bindings.ts";
import {
  displayEnvName,
  ENV_NAMES,
  githubPlace,
  isKnownEnvName,
  missingEnv,
  presentEnvNames,
} from "../../src/repository/core/env-names.ts";
import { checkPlacement } from "../../src/repository/core/env-placement.ts";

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
    const app = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"];
    assert.deepEqual(missing.required, [...requiredNames, ...app].sort(byCodeUnit));
    assert.deepEqual(
      missing.optional,
      optionalNames.filter((n) => !app.includes(n)).sort(byCodeUnit),
    );
  });

  it("GitHub に書く資格は、どの組もそろわないときだけ、App の足りない名前を required に出す", () => {
    const without = (...names: string[]) =>
      missingEnv(new Set([...requiredNames, ...optionalNames].filter((n) => !names.includes(n))));
    assert.deepEqual(without("GITHUB_WRITE_TOKEN"), {
      required: [],
      optional: ["GITHUB_WRITE_TOKEN"],
    });
    assert.deepEqual(without("GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"), {
      required: [],
      optional: ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"],
    });
    assert.deepEqual(
      without("GITHUB_WRITE_TOKEN", "GITHUB_APP_PRIVATE_KEY"),
      { required: [], optional: ["GITHUB_APP_PRIVATE_KEY", "GITHUB_WRITE_TOKEN"] },
      "管理画面から作った App で動く組（アカウントの名前と、口の秘密鍵）がそろっている",
    );
    assert.deepEqual(without("GITHUB_WRITE_TOKEN", "GITHUB_APP_PRIVATE_KEY", "GITHUB_ACCOUNT"), {
      required: ["GITHUB_APP_PRIVATE_KEY"],
      optional: ["GITHUB_ACCOUNT", "GITHUB_WRITE_TOKEN"],
    });
  });

  it("空の文字列（空白だけも）は無いとみなす。文字列でない値も入れない", () => {
    const env: Record<string, unknown> = Object.fromEntries(requiredNames.map((n) => [n, "x"]));
    env.GITHUB_WRITE_TOKEN = "x";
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
/** 必ず要る秘密の値と、GitHub に書く資格（個人のトークンのほう） */
const secretEnough = [...secretRequired, "GITHUB_WRITE_TOKEN"];

const secretsOf = (names: readonly string[]): WorkerBinding[] =>
  names.map((name) => ({ name, type: "secret_text" }));
const varsOf = (names: readonly string[]): WorkerBinding[] =>
  names.map((name) => ({ name, type: "plain_text" }));
const none = { vars: [], secrets: [] };

describe("checkPlacement（Worker の今の名前と、GitHub の環境から配る名前の突き合わせ）", () => {
  it("GitHub から変数で配る名前が Cloudflare に秘密の値で残っていれば、拾う（秘密の値で配る名前は拾わない）", () => {
    const r = checkPlacement(
      [
        { name: "AXIOM_DOMAIN", type: "secret_text" },
        { name: "AXIOM_TOKEN", type: "secret_text" },
        { name: "WIP_LIMIT_TOTAL", type: "plain_text" },
      ],
      { vars: ["AXIOM_DOMAIN", "WIP_LIMIT_TOTAL"], secrets: ["AXIOM_TOKEN"] },
    );
    assert.deepEqual(r.secretsBlockingVars, ["AXIOM_DOMAIN"]);
  });

  it("変数の配りを妨げる秘密の値が 2 件以上あれば、名前の順に並べる", () => {
    const r = checkPlacement(secretsOf(["WIP_LIMIT_TOTAL", "AXIOM_DOMAIN"]), {
      vars: ["WIP_LIMIT_TOTAL", "AXIOM_DOMAIN"],
      secrets: [],
    });
    assert.deepEqual(r.secretsBlockingVars, ["AXIOM_DOMAIN", "WIP_LIMIT_TOTAL"]);
  });

  it("全部 GitHub から配れば、何も出ない（Cloudflare にある名前は上書きされる）", () => {
    const r = checkPlacement([...secretsOf(secretEnough), ...varsOf(["DIRECTOR_MODE"])], {
      vars: ["DIRECTOR_MODE", "GIT_SHA"],
      secrets: [...secretEnough],
    });
    assert.deepEqual(r, {
      cloudflareOnlyVars: [],
      cloudflareOnlySecrets: [],
      unknownVars: [],
      unknownSecrets: [],
      missingRequired: [],
      missingEither: [],
      secretsBlockingVars: [],
    });
  });

  it("Cloudflare にだけある表の変数は、配ると消えるので並べる（秘密の値の名前を変数に置いたものも）", () => {
    const r = checkPlacement(varsOf(["WIP_LIMIT_TOTAL", "SLACK_BOT_TOKEN", "DIRECTOR_MODE"]), {
      vars: ["DIRECTOR_MODE"],
      secrets: [...secretEnough],
    });
    assert.deepEqual(r.cloudflareOnlyVars, ["SLACK_BOT_TOKEN", "WIP_LIMIT_TOTAL"]);
  });

  it("Cloudflare の変数を、GitHub から秘密の値で配るなら、並べない（配りで置き換わる）", () => {
    const r = checkPlacement(varsOf(["SLACK_BOT_TOKEN"]), {
      vars: [],
      secrets: [...secretEnough, "SLACK_BOT_TOKEN"],
    });
    assert.deepEqual(r.cloudflareOnlyVars, []);
  });

  it("Cloudflare にだけある表の秘密の値は、別に並べる。必ず要るものは Cloudflare にあれば足りる（移す間）", () => {
    const r = checkPlacement(secretsOf([...secretEnough, "SLACK_BOT_TOKEN"]), none);
    assert.deepEqual(
      r.cloudflareOnlySecrets,
      [...secretEnough, "SLACK_BOT_TOKEN"].sort(byCodeUnit),
    );
    assert.deepEqual(r.missingRequired, []);
    assert.deepEqual(r.cloudflareOnlyVars, []);
  });

  it("必ず要る秘密の値が、GitHub にも Cloudflare にも無ければ並べる（変数で置いても足りない）", () => {
    const r = checkPlacement(varsOf(["SIGNAL_KEY"]), {
      vars: [],
      secrets: secretEnough.filter((n) => n !== "SIGNAL_KEY" && n !== "STATE_READ_KEY"),
    });
    assert.deepEqual(r.missingRequired, ["SIGNAL_KEY", "STATE_READ_KEY"]);
    assert.deepEqual(r.missingEither, []);
  });

  it("GitHub に書く資格は、App の 2 つか個人のトークンのどちらかがそろえば足りる", () => {
    const either = [
      "GITHUB_APP_ID・GITHUB_APP_PRIVATE_KEY か GITHUB_WRITE_TOKEN か GITHUB_ACCOUNT・FIRE_PORTS_PRIVATE_KEY",
    ];
    const lacks = (vars: string[], secrets: string[], cloudflare: WorkerBinding[] = []) =>
      checkPlacement(cloudflare, { vars, secrets: [...secretRequired, ...secrets] }).missingEither;
    assert.deepEqual(lacks([], []), either);
    assert.deepEqual(lacks([], ["GITHUB_WRITE_TOKEN"]), []);
    assert.deepEqual(lacks(["GITHUB_APP_ID"], ["GITHUB_APP_PRIVATE_KEY"]), []);
    assert.deepEqual(lacks(["GITHUB_APP_ID"], []), either, "片方だけでは足りない");
    assert.deepEqual(lacks([], ["GITHUB_APP_PRIVATE_KEY"]), either);
    assert.deepEqual(lacks([], [], secretsOf(["GITHUB_WRITE_TOKEN"])), [], "Cloudflare の秘密の値");
    assert.deepEqual(
      lacks([], ["GITHUB_APP_PRIVATE_KEY"], varsOf(["GITHUB_APP_ID"])),
      either,
      "Cloudflare にだけある変数は、配ると消える",
    );
  });

  it("初めての配り（Worker が無い）は、GitHub の秘密の値だけで判定する", () => {
    assert.deepEqual(
      checkPlacement([], none).missingRequired,
      [...secretRequired].sort(byCodeUnit),
    );
    assert.deepEqual(
      checkPlacement([], { vars: [], secrets: [...secretEnough] }).missingRequired,
      [],
    );
  });

  it("表に無い名前は、変数と秘密の値に分けて並べる。人ごとの口は表の名前として扱う", () => {
    const r = checkPlacement(
      [...varsOf(["OLD_SETTING"]), ...secretsOf(["OLD_KEY", "ROUTINE_FIRE_PORTS_example-user"])],
      { vars: [], secrets: [...secretEnough] },
    );
    assert.deepEqual(r.unknownVars, ["OLD_SETTING"]);
    assert.deepEqual(r.unknownSecrets, ["OLD_KEY"]);
    assert.deepEqual(r.cloudflareOnlySecrets, ["ROUTINE_FIRE_PORTS_example-user"]);
  });

  it("JSON の変数（type が json）も、変数として扱う", () => {
    const r = checkPlacement(
      [
        { name: "WIP_LIMIT_TOTAL", type: "json" },
        { name: "OLD_SETTING", type: "json" },
      ],
      none,
    );
    assert.deepEqual(r.cloudflareOnlyVars, ["WIP_LIMIT_TOTAL"]);
    assert.deepEqual(r.unknownVars, ["OLD_SETTING"]);
    assert.deepEqual(r.cloudflareOnlySecrets, []);
    assert.deepEqual(r.unknownSecrets, []);
  });

  it("変数と秘密の値でないバインディング（D1・キューなど）は見ない", () => {
    const r = checkPlacement(
      [
        { name: "DB", type: "d1" },
        { name: "FIRE_QUEUE", type: "queue" },
      ],
      { vars: [], secrets: [...secretEnough] },
    );
    assert.deepEqual(r.unknownVars, []);
    assert.deepEqual(r.unknownSecrets, []);
  });

  it("必ず要る秘密の値は、wrangler.jsonc の secrets.required と同じ 4 つ", () => {
    assert.equal(secretRequired.length, 4);
    assert.deepEqual([...secretRequired].sort(byCodeUnit), [...requiredNames].sort(byCodeUnit));
  });
});

describe("bindingsOf（Worker の名前と種類の JSON を読む）", () => {
  it("名前と種類だけを読む（ほかの項目は捨てる）", () => {
    assert.deepEqual(bindingsOf([{ name: "A", type: "plain_text", text: "v" }]), [
      { name: "A", type: "plain_text" },
    ]);
    assert.deepEqual(bindingsOf([]), []);
  });

  it("形が違えば読めない（null）", () => {
    for (const v of [null, {}, ["A"], [{ name: "A" }], [{ name: "", type: "x" }], [null]]) {
      assert.equal(bindingsOf(v), null, JSON.stringify(v));
    }
  });
});

describe("displayEnvName（ログに出す名前）", () => {
  it("人ごとの名前は前置きだけにする（ログイン名を公開のログに出さない）", () => {
    assert.equal(displayEnvName("ROUTINE_FIRE_PORTS_example-user"), "ROUTINE_FIRE_PORTS_<…>");
    assert.equal(displayEnvName("ROUTINE_FIRE_PORTS_DEFAULT"), "ROUTINE_FIRE_PORTS_DEFAULT");
    assert.equal(displayEnvName("SIGNAL_KEY"), "SIGNAL_KEY");
    assert.equal(displayEnvName("UNKNOWN_NAME"), "UNKNOWN_NAME");
  });
});

describe("入・切の名前", () => {
  it("入・切の印は変数にだけ付く", () => {
    const flags = ENV_NAMES.filter((r) => r.flag === true);
    assert.ok(flags.some((r) => r.name === "PLAN_AUTO_REFINE"));
    for (const r of flags) assert.equal(r.kind, "var", r.name);
  });
});

describe("GitHub の置き場（githubPlace）", () => {
  it("hidden の印は変数にだけ付く（秘密の値はもとから Secrets）", () => {
    const hidden = ENV_NAMES.filter((r) => r.hidden === true);
    assert.deepEqual(hidden.map((r) => r.name).sort(byCodeUnit), [
      "ROUTINE_FIRE_URL",
      "SLACK_DIGEST_CHANNEL",
      "SLACK_USERS",
      "WORKER_PUBLIC_URL",
    ]);
    for (const r of hidden) assert.equal(r.kind, "var", r.name);
  });

  it("秘密の値と hidden の変数は Secrets、ほかの変数は Variables", () => {
    const place = (name: string) => {
      const row = ENV_NAMES.find((r) => r.name === name);
      assert.ok(row, name);
      return githubPlace(row);
    };
    assert.equal(place("SIGNAL_KEY"), "Secrets");
    assert.equal(place("SLACK_USERS"), "Secrets");
    assert.equal(place("WORKER_PUBLIC_URL"), "Secrets");
    assert.equal(place("GITHUB_REPOSITORY"), "Variables");
    assert.equal(place("DIRECTOR_MODE"), "Variables");
  });
});

describe("表とほかの所の突き合わせ", () => {
  it("表の名前は重ならない", () => {
    const names = ENV_NAMES.map((r) => r.name);
    assert.equal(new Set(names).size, names.length);
  });

  it("表の required の秘密の値の集合が、wrangler.jsonc の secrets.required と同じ", () => {
    const text = readFileSync(join(root, "wrangler.jsonc"), "utf8");
    const block = /"secrets"\s*:\s*\{\s*"required"\s*:\s*\[([^\]]*)\]/u.exec(text);
    assert.ok(block, "wrangler.jsonc に secrets.required がある");
    const wrangler = [...block[1].matchAll(/"([A-Z0-9_]+)"/gu)].map((m) => m[1]).sort(byCodeUnit);
    const table = ENV_NAMES.filter((r) => r.kind === "secret" && r.need === "required")
      .map((r) => r.name)
      .sort(byCodeUnit);
    assert.deepEqual(table, wrangler);
    assert.equal(wrangler.length, 4);
  });

  it("src/ の .ts で読む名前（env.X・vars.X・[名前] の形。大文字と _）が、バインディングと古い名前を除いて、すべて表にある", () => {
    const text = readFileSync(join(root, "wrangler.jsonc"), "utf8");
    // バインディングの名前（"binding": "..."・"class_name" を持つ Durable Object の "name"）
    const bindings = new Set([
      ...[...text.matchAll(/"binding"\s*:\s*"([A-Z0-9_]+)"/gu)].map((m) => m[1]),
      ...[...text.matchAll(/"name"\s*:\s*"([A-Z0-9_]+)"\s*,\s*"class_name"/gu)].map((m) => m[1]),
    ]);
    assert.ok(bindings.has("DB") && bindings.has("DIRECTOR"), "バインディングを読めている");
    // 管理画面の Worker（src/console/）は別に配り、値の一覧も別に持つ（scripts/render-console-config.ts）
    const files = (readdirSync(join(root, "src"), { recursive: true }) as string[]).filter(
      (f) => f.endsWith(".ts") && !f.startsWith("console/"),
    );
    const used = new Set<string>();
    for (const file of files) {
      const source = readFileSync(join(root, "src", file), "utf8");
      // env.X だけでなく、vars.X・record?.X・vars["X"]・(env as Record<string, unknown>)["X"] の形も拾う
      // （src/repository/naming.ts・src/dispatch/ports.ts・src/director/core/plan-ledger.ts はこの形で読む）
      for (const m of source.matchAll(/\b[a-z][A-Za-z]*\??\.([A-Z][A-Z0-9_]{3,})\b/gu))
        used.add(m[1]);
      for (const m of source.matchAll(/\["([A-Z][A-Z0-9_]{3,})"\]/gu)) used.add(m[1]);
    }
    assert.ok(used.has("PLAN_CONFLICT_RECHECK_MS"), "vars.<名前> の形も拾えている");
    // 表に入れない名前: 古い設定の有無を見るだけの ROUTINE_FIRE_PORTS（src/dispatch/ports.ts）
    const ignored = new Set(["ROUTINE_FIRE_PORTS"]);
    const unknown = [...used]
      .filter((n) => !bindings.has(n) && !ignored.has(n) && !isKnownEnvName(n))
      .sort(byCodeUnit);
    assert.deepEqual(unknown, [], "表に無い名前");
  });
});
