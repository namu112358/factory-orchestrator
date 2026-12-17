/**
 * 配りの設定のファイルを作る道具の決め方（Issue #322）。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  type Env,
  parseArgs,
  parseJsonc,
  renameQueue,
  renderConfig,
  renderFile,
  type WranglerConfig,
} from "../../scripts/render-wrangler-config.ts";

const BASE_TEXT = readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8");
const base = (): WranglerConfig => parseJsonc(BASE_TEXT) as WranglerConfig;

/** 欠けの無い、作り物の値 */
const FULL: Env = {
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  WORKER_NAME: "example-worker",
  D1_DATABASE_NAME: "example-db",
  D1_DATABASE_ID: "12345678-90ab-cdef-1234-567890abcdef",
  QUEUE_PREFIX: "example-worker",
  WORKER_VAR_DIRECTOR_MODE: "live",
  WORKER_VAR_ROUTINE_FIRE_URL: "https://routine.example.test/fire",
  WORKER_VAR_WORKER_PUBLIC_URL: "https://worker.example.test",
  WORKER_VAR_GITHUB_REPOSITORY: "example-owner/example-repo",
};

const without = (env: Env, name: string): Env =>
  Object.fromEntries(Object.entries(env).filter(([k]) => k !== name));

const errorsOf = (env: Env): string[] => {
  const r = renderConfig(base(), env);
  assert.equal(r.ok, false);
  return r.ok ? [] : r.errors;
};

describe("parseJsonc", () => {
  it("コメントと終わりのコンマを外して読む", () => {
    assert.deepEqual(parseJsonc('// 頭\n{ "a": 1, /* 間 */ "b": [1, 2,], }\n'), {
      a: 1,
      b: [1, 2],
    });
  });

  it("文字列の中の // と /* とコンマはそのまま", () => {
    assert.deepEqual(parseJsonc('{ "u": "https://x.test/a", "c": "/* x */", "d": ",}" }'), {
      u: "https://x.test/a",
      c: "/* x */",
      d: ",}",
    });
  });

  it("文字列の中の逃がした引用符を越えて読む", () => {
    assert.deepEqual(parseJsonc('{ "q": "a\\"//b" }'), { q: 'a"//b' });
  });

  it("リポジトリの wrangler.jsonc を読める", () => {
    const c = base();
    assert.equal(typeof c.name, "string");
    assert.ok("DIRECTOR_MODE" in c.vars);
  });

  it("閉じていないコメントは誤り", () => {
    assert.throws(() => parseJsonc('{ "a": 1 /* '), /閉じていないコメント/);
  });
});

describe("renameQueue", () => {
  it("終わりを残して頭を替える", () => {
    assert.equal(renameQueue("routines-metrics-fire", "w2"), "w2-fire");
    assert.equal(renameQueue("routines-metrics-github-sync", "w2"), "w2-github-sync");
    assert.equal(renameQueue("routines-metrics-slack", "w2"), "w2-slack");
    assert.equal(renameQueue("routines-metrics-axiom", "w2"), "w2-axiom");
  });

  it("知らない終わりは undefined", () => {
    assert.equal(renameQueue("routines-metrics-other", "w2"), undefined);
  });
});

describe("renderConfig", () => {
  it("値をすべて差し込み、ほかの設定はそのまま写す", () => {
    const original = base();
    const r = renderConfig(original, FULL);
    assert.ok(r.ok);
    const c = r.config;
    assert.equal(c.account_id, FULL["CLOUDFLARE_ACCOUNT_ID"]);
    assert.equal(c.name, "example-worker");
    assert.deepEqual(
      c.d1_databases.map((d) => [d.binding, d.database_name, d.database_id, d["migrations_dir"]]),
      [["DB", "example-db", FULL["D1_DATABASE_ID"], "migrations"]],
    );
    assert.deepEqual(
      c.queues.producers.map((q) => [q["binding"], q.queue]),
      [
        ["FIRE_QUEUE", "example-worker-fire"],
        ["GITHUB_SYNC_QUEUE", "example-worker-github-sync"],
        ["SLACK_QUEUE", "example-worker-slack"],
        ["AXIOM_QUEUE", "example-worker-axiom"],
      ],
    );
    assert.deepEqual(
      c.queues.consumers.map((q) => [q.queue, q["max_retries"]]),
      [
        ["example-worker-fire", 100],
        ["example-worker-github-sync", 10],
        ["example-worker-slack", 20],
        ["example-worker-axiom", 5],
      ],
    );
    assert.equal(c.vars["DIRECTOR_MODE"], "live");
    assert.equal(c.vars["GITHUB_REPOSITORY"], "example-owner/example-repo");
    assert.equal(c.vars["WORKER_PUBLIC_URL"], "https://worker.example.test");
    // 渡さなくてよい vars は wrangler.jsonc の値のまま
    assert.equal(c.vars["ROUTINE_FIRE_BETA"], original.vars["ROUTINE_FIRE_BETA"]);
    assert.equal(c.vars["GITHUB_API_URL"], original.vars["GITHUB_API_URL"]);
    // 差し込まない設定はそのまま
    assert.deepEqual(c["durable_objects"], original["durable_objects"]);
    assert.deepEqual(c["secrets"], original["secrets"]);
    assert.deepEqual(c["triggers"], original["triggers"]);
    assert.equal(c["main"], original["main"]);
    // 元の設定は変えない
    assert.deepEqual(original, base());
  });

  it("渡さなくてよい vars も、渡せばその値", () => {
    const r = renderConfig(base(), {
      ...FULL,
      WORKER_VAR_GITHUB_API_URL: "https://ghe.example.test/api/v3",
    });
    assert.ok(r.ok);
    assert.equal(r.config.vars["GITHUB_API_URL"], "https://ghe.example.test/api/v3");
  });

  it("GIT_SHA は vars に足さない（--var で渡す）", () => {
    const r = renderConfig(base(), FULL);
    assert.ok(r.ok);
    assert.equal("GIT_SHA" in r.config.vars, false);
  });

  for (const name of [
    "CLOUDFLARE_ACCOUNT_ID",
    "WORKER_NAME",
    "D1_DATABASE_NAME",
    "D1_DATABASE_ID",
    "QUEUE_PREFIX",
    "WORKER_VAR_DIRECTOR_MODE",
    "WORKER_VAR_ROUTINE_FIRE_URL",
    "WORKER_VAR_WORKER_PUBLIC_URL",
    "WORKER_VAR_GITHUB_REPOSITORY",
  ]) {
    it(`${name} が欠けたら止まる`, () => {
      assert.deepEqual(errorsOf(without(FULL, name)), [`${name} が無い`]);
    });

    it(`${name} が空・空白だけなら欠けたのと同じ`, () => {
      assert.deepEqual(errorsOf({ ...FULL, [name]: "  " }), [`${name} が無い`]);
    });
  }

  it("値が何も無ければ、欠けたものをすべて並べる", () => {
    const errors = errorsOf({});
    assert.equal(errors.length, 9);
    assert.ok(errors.every((e) => e.endsWith("が無い")));
  });

  it("wrangler.jsonc の仮の値のままなら止まる", () => {
    const original = base();
    const errors = errorsOf({
      ...FULL,
      CLOUDFLARE_ACCOUNT_ID: original.account_id,
      D1_DATABASE_ID: original.d1_databases[0]?.database_id,
      WORKER_VAR_ROUTINE_FIRE_URL: original.vars["ROUTINE_FIRE_URL"],
      WORKER_VAR_WORKER_PUBLIC_URL: original.vars["WORKER_PUBLIC_URL"],
    });
    assert.deepEqual(errors, [
      "CLOUDFLARE_ACCOUNT_ID の形が違う（仮の値（0 だけ）のまま）",
      "D1_DATABASE_ID の形が違う（仮の値（0 だけ）のまま）",
      "WORKER_VAR_ROUTINE_FIRE_URL の形が違う（wrangler.jsonc の仮の値のまま）",
      "WORKER_VAR_WORKER_PUBLIC_URL の形が違う（wrangler.jsonc の仮の値のまま）",
    ]);
  });

  it("形の違う値で止まる。誤りの文に値を入れない", () => {
    const errors = errorsOf({
      ...FULL,
      CLOUDFLARE_ACCOUNT_ID: "secret-looking-value",
      WORKER_NAME: "Bad_Name",
      D1_DATABASE_ID: "not-a-uuid",
      QUEUE_PREFIX: "ends-with-",
      WORKER_VAR_DIRECTOR_MODE: "Live",
      WORKER_VAR_ROUTINE_FIRE_URL: "http://routine.example.test/fire",
      WORKER_VAR_GITHUB_REPOSITORY: "example-repo",
    });
    assert.equal(errors.length, 7);
    for (const e of errors) {
      assert.match(e, /の形が違う/);
      for (const v of ["secret-looking-value", "Bad_Name", "not-a-uuid", "http://"])
        assert.equal(e.includes(v), false);
    }
  });

  it("vars に無い WORKER_VAR_* は書き間違いとして止まる", () => {
    assert.deepEqual(errorsOf({ ...FULL, WORKER_VAR_DIRECTR_MODE: "live" }), [
      "WORKER_VAR_DIRECTR_MODE は wrangler.jsonc の vars に無い名前（書き間違い？）",
    ]);
  });

  it("shadow も受ける", () => {
    const r = renderConfig(base(), { ...FULL, WORKER_VAR_DIRECTOR_MODE: "shadow" });
    assert.ok(r.ok);
    assert.equal(r.config.vars["DIRECTOR_MODE"], "shadow");
  });

  it("元の設定のキューの終わりが知らない形なら止まる", () => {
    const c = base();
    c.queues.producers = [{ binding: "X", queue: "routines-metrics-other" }];
    const r = renderConfig(c, FULL);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : (r.errors[0] ?? ""), /routines-metrics-other の終わり/);
  });

  it("元の設定に D1 の DB が無ければ止まる", () => {
    const c = base();
    c.d1_databases = [];
    const r = renderConfig(c, FULL);
    assert.equal(r.ok, false);
  });
});

describe("renderFile", () => {
  it("頭に commit しないことを書き、JSONC として読み戻せる", () => {
    const r = renderConfig(base(), FULL);
    assert.ok(r.ok);
    const text = renderFile(r.config);
    assert.match(text, /^\/\/ .*commit しない/);
    assert.deepEqual(parseJsonc(text), r.config);
  });
});

describe("parseArgs", () => {
  it("既定は wrangler.jsonc から wrangler.deploy.local.jsonc", () => {
    assert.deepEqual(parseArgs([]), {
      base: "wrangler.jsonc",
      out: "wrangler.deploy.local.jsonc",
    });
  });

  it("作るファイルは .gitignore に入る名前に限る", () => {
    assert.throws(() => parseArgs(["--out", "wrangler.jsonc"]), /wrangler\.<名前>\.local\.jsonc/);
    assert.throws(() => parseArgs(["--out", "deploy.json"]), /wrangler\.<名前>\.local\.jsonc/);
    assert.deepEqual(
      parseArgs(["--out", "out/wrangler.x.local.jsonc"]).out,
      "out/wrangler.x.local.jsonc",
    );
  });

  it("知らない引数は誤り", () => {
    assert.throws(() => parseArgs(["--remote"]), /知らない引数/);
  });
});
