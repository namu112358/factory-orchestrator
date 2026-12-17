/**
 * 配りの設定のファイルを作る道具の決め方。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  type Env,
  legacyNames,
  legacySummary,
  parseArgs,
  parseJsonc,
  renameQueue,
  renderConfig,
  renderFile,
  valuesOf,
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
  WORKER_ENV_DIRECTOR_MODE: "live",
  WORKER_ENV_ROUTINE_FIRE_URL: "https://routine.example.test/fire",
  WORKER_ENV_WORKER_PUBLIC_URL: "https://worker.example.test",
  WORKER_ENV_GITHUB_REPOSITORY: "example-owner/example-repo",
};

/** FULL の Worker の値を、古い頭（変数なので WORKER_VAR_）で置いたもの */
const FULL_LEGACY: Env = Object.fromEntries(
  Object.entries(FULL).map(([k, v]) => [k.replace(/^WORKER_ENV_/, "WORKER_VAR_"), v]),
);

const LEAKED = "値はもう公開のログに出ている。漏れたものとして扱い、トークンなら作り直す。";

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
      WORKER_ENV_GITHUB_API_URL: "https://ghe.example.test/api/v3",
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
    "WORKER_ENV_DIRECTOR_MODE",
    "WORKER_ENV_ROUTINE_FIRE_URL",
    "WORKER_ENV_WORKER_PUBLIC_URL",
    "WORKER_ENV_GITHUB_REPOSITORY",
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
      WORKER_ENV_ROUTINE_FIRE_URL: original.vars["ROUTINE_FIRE_URL"],
      WORKER_ENV_WORKER_PUBLIC_URL: original.vars["WORKER_PUBLIC_URL"],
    });
    assert.deepEqual(errors, [
      "CLOUDFLARE_ACCOUNT_ID の形が違う（仮の値（0 だけ）のまま）",
      "D1_DATABASE_ID の形が違う（仮の値（0 だけ）のまま）",
      "WORKER_ENV_ROUTINE_FIRE_URL の形が違う（wrangler.jsonc の仮の値のまま）",
      "WORKER_ENV_WORKER_PUBLIC_URL の形が違う（wrangler.jsonc の仮の値のまま）",
    ]);
  });

  it("形の違う値で止まる。誤りの文に値を入れない", () => {
    const errors = errorsOf({
      ...FULL,
      CLOUDFLARE_ACCOUNT_ID: "secret-looking-value",
      WORKER_NAME: "Bad_Name",
      D1_DATABASE_ID: "not-a-uuid",
      QUEUE_PREFIX: "ends-with-",
      WORKER_ENV_DIRECTOR_MODE: "Live",
      WORKER_ENV_ROUTINE_FIRE_URL: "http://routine.example.test/fire",
      WORKER_ENV_GITHUB_REPOSITORY: "example-repo",
    });
    assert.equal(errors.length, 7);
    for (const e of errors) {
      assert.match(e, /の形が違う/);
      for (const v of ["secret-looking-value", "Bad_Name", "not-a-uuid", "http://"])
        assert.equal(e.includes(v), false);
    }
  });

  it("表に無い WORKER_ENV_*（古い頭も）は書き間違いとして止まる", () => {
    assert.deepEqual(
      errorsOf({
        ...FULL,
        WORKER_ENV_SIGNAL_KY: "x",
        WORKER_VAR_DIRECTR_MODE: "live",
        WORKER_SECRET_SIGNAL_KY: "x",
      }),
      [
        "WORKER_ENV_SIGNAL_KY は表（src/core/env-names.ts）に無い名前（書き間違い？）",
        "WORKER_VAR_DIRECTR_MODE は表（src/core/env-names.ts）に無い名前（書き間違い？）",
      ],
    );
  });

  it("頭を 2 重にした名前（WORKER_ENV_VAR_ など）も、表に無い名前として止まる", () => {
    assert.deepEqual(errorsOf({ ...FULL, WORKER_ENV_VAR_WIP_LIMIT_TOTAL: "3" }), [
      "WORKER_ENV_VAR_WIP_LIMIT_TOTAL は表（src/core/env-names.ts）に無い名前（書き間違い？）",
    ]);
  });

  it("wrangler.jsonc の vars に無い表の変数も受ける（任意の調整）", () => {
    const r = renderConfig(base(), {
      ...FULL,
      WORKER_ENV_WIP_LIMIT_TOTAL: "3",
      WORKER_ENV_PLAN_WRITE_STATUS: "true",
    });
    assert.ok(r.ok);
    assert.equal(r.config.vars["WIP_LIMIT_TOTAL"], "3");
    assert.equal(r.config.vars["PLAN_WRITE_STATUS"], "true");
    assert.ok(r.names.vars.includes("WIP_LIMIT_TOTAL"));
  });

  it("秘密の値（表の kind）は設定のファイルに入れず、別に返す。配る名前には GIT_SHA を足す", () => {
    const r = renderConfig(base(), {
      ...FULL,
      WORKER_ENV_SIGNAL_KEY: "k1",
      WORKER_ENV_SLACK_BOT_TOKEN: "xoxb-example",
    });
    assert.ok(r.ok);
    assert.deepEqual(r.secrets, { SIGNAL_KEY: "k1", SLACK_BOT_TOKEN: "xoxb-example" });
    assert.equal("SIGNAL_KEY" in r.config.vars, false);
    assert.equal(JSON.stringify(r.config).includes("k1"), false);
    assert.deepEqual(r.names.secrets, ["SIGNAL_KEY", "SLACK_BOT_TOKEN"]);
    assert.ok(r.names.vars.includes("GIT_SHA"));
    assert.ok(r.names.vars.includes("DIRECTOR_MODE"));
  });

  it("古い頭が種類と違えば止まり、新しい名前と置き場を言う", () => {
    assert.deepEqual(
      errorsOf({
        ...FULL,
        WORKER_VAR_SIGNAL_KEY: "k",
        WORKER_SECRET_WIP_LIMIT_TOTAL: "3",
        WORKER_SECRET_SLACK_USERS: "{}",
      }),
      [
        "WORKER_SECRET_SLACK_USERS は変数。Secrets に WORKER_ENV_SLACK_USERS として置く",
        "WORKER_SECRET_WIP_LIMIT_TOTAL は変数。Variables に WORKER_ENV_WIP_LIMIT_TOTAL として置く",
        "WORKER_VAR_SIGNAL_KEY は秘密の値。Secrets に WORKER_ENV_SIGNAL_KEY として置く",
      ],
    );
  });

  it("Slack の ID は、Secrets に置くと、Worker の変数として配る", () => {
    const { values, variables, errors } = valuesOf({
      GH_SECRETS: JSON.stringify({
        ...FULL,
        WORKER_ENV_SLACK_USERS: '{"octocat":"U0123ABCD"}',
        WORKER_ENV_SLACK_DIGEST_CHANNEL: "C0123ABCD",
      }),
    });
    assert.deepEqual(errors, []);
    const r = renderConfig(base(), values, variables);
    assert.ok(r.ok);
    assert.equal(r.config.vars["SLACK_USERS"], '{"octocat":"U0123ABCD"}');
    assert.equal(r.config.vars["SLACK_DIGEST_CHANNEL"], "C0123ABCD");
    assert.ok(r.names.vars.includes("SLACK_USERS"));
    assert.ok(r.names.vars.includes("SLACK_DIGEST_CHANNEL"));
    assert.deepEqual(r.secrets, {});
  });

  it("GIT_SHA は環境に置けない（配りが入れる）", () => {
    assert.deepEqual(errorsOf({ ...FULL, WORKER_ENV_GIT_SHA: "abc1234" }), [
      "WORKER_ENV_GIT_SHA は配りが入れる。環境には置かない",
    ]);
    assert.deepEqual(errorsOf({ ...FULL, WORKER_VAR_GIT_SHA: "abc1234" }), [
      "WORKER_VAR_GIT_SHA は配りが入れる。環境には置かない",
    ]);
  });

  it("入・切は true・false だけ（1 や yes は止める）", () => {
    for (const v of ["1", "yes", "TRUE"]) {
      assert.deepEqual(errorsOf({ ...FULL, WORKER_ENV_PLAN_WRITE_STATUS: v }), [
        "WORKER_ENV_PLAN_WRITE_STATUS の形が違う（true か false にする）",
      ]);
    }
    assert.ok(renderConfig(base(), { ...FULL, WORKER_ENV_PLAN_WRITE_STATUS: "false" }).ok);
  });

  it("人ごとの口は ROUTINE_FIRE_PORTS_BY_LOGIN から、人ごとの秘密の値に分ける", () => {
    const ports = [{ url: "https://example.invalid/fire", token: "t" }];
    const r = renderConfig(base(), {
      ...FULL,
      ROUTINE_FIRE_PORTS_BY_LOGIN: JSON.stringify({ "example-user": ports, other2: [] }),
    });
    assert.ok(r.ok);
    assert.deepEqual(r.secrets["ROUTINE_FIRE_PORTS_EXAMPLE_USER"], JSON.stringify(ports));
    assert.equal(r.secrets["ROUTINE_FIRE_PORTS_OTHER2"], "[]");
    assert.ok(r.names.secrets.includes("ROUTINE_FIRE_PORTS_EXAMPLE_USER"));
    assert.ok(r.given.includes("ROUTINE_FIRE_PORTS_BY_LOGIN（2 人）"));
    assert.ok(!r.given.join().toLowerCase().includes("example"));
  });

  it("名前にログイン名を入れた人ごとの口は止める（ログに出る）。誤りの文は前置きだけ", () => {
    for (const name of [
      "WORKER_ENV_ROUTINE_FIRE_PORTS_EXAMPLE_USER",
      "WORKER_SECRET_ROUTINE_FIRE_PORTS_EXAMPLE_USER",
      "WORKER_VAR_ROUTINE_FIRE_PORTS_EXAMPLE_USER",
    ]) {
      const errors = errorsOf({ ...FULL, [name]: "[]" });
      assert.equal(errors.length, 1);
      assert.match(errors[0] ?? "", /ROUTINE_FIRE_PORTS_<…> は名前にログイン名が入り/);
      assert.ok(!errors.join().includes("EXAMPLE"));
    }
  });

  it("ROUTINE_FIRE_PORTS_BY_LOGIN の誤りは、何番めの鍵かだけを出す", () => {
    const errorsFor = (v: string): string[] =>
      errorsOf({ ...FULL, ROUTINE_FIRE_PORTS_BY_LOGIN: v });
    assert.deepEqual(errorsFor("[]"), [
      'ROUTINE_FIRE_PORTS_BY_LOGIN が {"<ログイン名>": [口の並び]} の形の JSON でない',
    ]);
    assert.deepEqual(errorsFor('{"ok-user": [], "bad_user": []}'), [
      "ROUTINE_FIRE_PORTS_BY_LOGIN の 2 番めの鍵がログイン名の形でない",
    ]);
    assert.deepEqual(errorsFor('{"Default": []}'), [
      "ROUTINE_FIRE_PORTS_BY_LOGIN の 1 番めの鍵に default は使えない（既定の口の控えは Secrets の WORKER_ENV_ROUTINE_FIRE_PORTS_DEFAULT に置く）",
    ]);
    assert.deepEqual(errorsFor('{"a-user": "x"}'), [
      "ROUTINE_FIRE_PORTS_BY_LOGIN の 1 番めの鍵の値が口の設定（JSON の並びかオブジェクト）でない",
    ]);
    assert.deepEqual(errorsFor('{"a-user": [], "A-User": []}'), [
      "ROUTINE_FIRE_PORTS_BY_LOGIN の 2 番めの鍵が、前の鍵と同じ人になる（大文字と小文字は区別しない）",
    ]);
    for (const bad of ["-a", "a-", "a_b", "a".repeat(40)])
      assert.equal(errorsFor(JSON.stringify({ [bad]: [] })).length, 1, bad);
    // ログイン名の形は Worker と同じ判定（src/core/person.ts の login）。古いアカウントの `--` も受ける
    for (const ok of ["a".repeat(39), "old--user"])
      assert.ok(
        renderConfig(base(), { ...FULL, ROUTINE_FIRE_PORTS_BY_LOGIN: JSON.stringify({ [ok]: [] }) })
          .ok,
        ok,
      );
  });

  it("口の中身（1 組だけのオブジェクト・種類ごとの書き方）は、形を変えずに渡す", () => {
    const one = { url: "https://example.invalid/fire", token: "t" };
    const byKind = { refine: [one], implement: [one] };
    const r = renderConfig(base(), {
      ...FULL,
      ROUTINE_FIRE_PORTS_BY_LOGIN: JSON.stringify({ "a-user": one, "b-user": byKind }),
    });
    assert.ok(r.ok);
    assert.deepEqual(JSON.parse(r.secrets["ROUTINE_FIRE_PORTS_A_USER"] ?? ""), one);
    assert.deepEqual(JSON.parse(r.secrets["ROUTINE_FIRE_PORTS_B_USER"] ?? ""), byKind);
  });

  it("既定の口の控え（ROUTINE_FIRE_PORTS_DEFAULT）は、名前のまま置ける", () => {
    const r = renderConfig(base(), { ...FULL, WORKER_ENV_ROUTINE_FIRE_PORTS_DEFAULT: "[]" });
    assert.ok(r.ok);
    assert.equal(r.secrets["ROUTINE_FIRE_PORTS_DEFAULT"], "[]");
  });

  it("shadow も受ける", () => {
    const r = renderConfig(base(), { ...FULL, WORKER_ENV_DIRECTOR_MODE: "shadow" });
    assert.ok(r.ok);
    assert.equal(r.config.vars["DIRECTOR_MODE"], "shadow");
  });

  it("Variables に置いた秘密の値・伏せる変数は、漏れたものとして止める。名前のログイン名は伏せる", () => {
    const variables = new Set([
      "WORKER_ENV_SIGNAL_KEY",
      "WORKER_ENV_SLACK_USERS",
      "WORKER_ENV_ROUTINE_FIRE_PORTS_EXAMPLE_USER",
      "ROUTINE_FIRE_PORTS_BY_LOGIN",
    ]);
    const r = renderConfig(
      base(),
      {
        ...FULL,
        WORKER_ENV_SIGNAL_KEY: "k",
        WORKER_ENV_SLACK_USERS: "{}",
        WORKER_ENV_ROUTINE_FIRE_PORTS_EXAMPLE_USER: "[]",
        ROUTINE_FIRE_PORTS_BY_LOGIN: "{}",
      },
      variables,
    );
    assert.equal(r.ok, false);
    const errors = r.ok ? [] : r.errors;
    assert.ok(!errors.join().includes("EXAMPLE"));
    assert.deepEqual(
      errors.filter((e) => e.includes(LEAKED)),
      [
        `ROUTINE_FIRE_PORTS_BY_LOGIN が Variables にある。${LEAKED}Secrets の ROUTINE_FIRE_PORTS_BY_LOGIN に置く`,
        `WORKER_ENV_ROUTINE_FIRE_PORTS_<…> が Variables にある。${LEAKED}Secrets の ROUTINE_FIRE_PORTS_BY_LOGIN に置く`,
        `WORKER_ENV_SIGNAL_KEY が Variables にある。${LEAKED}Secrets に WORKER_ENV_SIGNAL_KEY として置く`,
        `WORKER_ENV_SLACK_USERS が Variables にある。${LEAKED}Secrets に WORKER_ENV_SLACK_USERS として置く`,
      ],
    );
  });

  it("伏せる変数（hidden）は、Variables にあれば止め、Secrets にあれば変数として配る", () => {
    for (const key of [
      "SLACK_USERS",
      "SLACK_DIGEST_CHANNEL",
      "ROUTINE_FIRE_URL",
      "WORKER_PUBLIC_URL",
    ]) {
      const name = `WORKER_ENV_${key}`;
      const env = { ...FULL, [name]: FULL[name] ?? "x" };
      assert.ok(renderConfig(base(), env).ok, key);
      const r = renderConfig(base(), env, new Set([name]));
      assert.deepEqual(r.ok ? [] : r.errors, [
        `${name} が Variables にある。${LEAKED}Secrets に ${name} として置く`,
      ]);
    }
  });

  it("伏せない変数は、Variables にも Secrets にも置ける", () => {
    for (const variables of [new Set<string>(), new Set(["WORKER_ENV_GITHUB_REPOSITORY"])]) {
      const r = renderConfig(base(), FULL, variables);
      assert.ok(r.ok);
      assert.equal(r.config.vars["GITHUB_REPOSITORY"], "example-owner/example-repo");
    }
  });

  it("古い頭の名前も Variables の判定に入る（WORKER_ENV_ に隠れて使わない名前も）", () => {
    const r = renderConfig(
      base(),
      { ...FULL, WORKER_VAR_SLACK_USERS: "{}", WORKER_SECRET_SIGNAL_KY: "k" },
      new Set(["WORKER_VAR_SLACK_USERS", "WORKER_SECRET_SIGNAL_KY", "WORKER_VAR_WIP_LIMIT_TOTAL"]),
    );
    assert.deepEqual(r.ok ? [] : r.errors, [
      "WORKER_SECRET_SIGNAL_KY は表（src/core/env-names.ts）に無い名前（書き間違い？）",
      `WORKER_SECRET_SIGNAL_KY が Variables にある。${LEAKED}Secrets に置く`,
      `WORKER_VAR_SLACK_USERS が Variables にある。${LEAKED}Secrets に WORKER_ENV_SLACK_USERS として置く`,
    ]);
    const hidden = renderConfig(
      base(),
      { ...FULL, WORKER_VAR_WORKER_PUBLIC_URL: "https://old.example.test" },
      new Set(["WORKER_VAR_WORKER_PUBLIC_URL"]),
    );
    assert.equal(hidden.ok, false);
  });

  it("古い頭（WORKER_VAR_・WORKER_SECRET_）も、同じ表の名前として受ける", () => {
    const r = renderConfig(base(), {
      ...FULL_LEGACY,
      WORKER_SECRET_SIGNAL_KEY: "k1",
      WORKER_VAR_WIP_LIMIT_TOTAL: "3",
    });
    assert.ok(r.ok);
    const fresh = renderConfig(base(), {
      ...FULL,
      WORKER_ENV_SIGNAL_KEY: "k1",
      WORKER_ENV_WIP_LIMIT_TOTAL: "3",
    });
    assert.ok(fresh.ok);
    assert.deepEqual(r.config, fresh.config);
    assert.deepEqual(r.secrets, fresh.secrets);
    assert.deepEqual(r.names, fresh.names);
    assert.ok(r.given.includes("WORKER_VAR_DIRECTOR_MODE"));
  });

  it("同じ名前が新旧の両方にあれば、新しい方を使う（古い方は確かめない）", () => {
    const r = renderConfig(base(), {
      ...FULL,
      WORKER_VAR_DIRECTOR_MODE: "Live",
      WORKER_ENV_SIGNAL_KEY: "new",
      WORKER_SECRET_SIGNAL_KEY: "old",
      WORKER_VAR_SIGNAL_KEY: "old",
    });
    assert.ok(r.ok);
    assert.equal(r.config.vars["DIRECTOR_MODE"], "live");
    assert.equal(r.secrets["SIGNAL_KEY"], "new");
    assert.ok(!r.given.some((g) => g.startsWith("WORKER_VAR_") || g.startsWith("WORKER_SECRET_")));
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

describe("valuesOf（ワークフローが渡す環境の Secrets・Variables）", () => {
  it("両方の JSON を 1 つの表にし、Variables から来た名前を残す。渡されていなければ環境変数のまま", () => {
    const { values, variables, errors } = valuesOf({
      GH_SECRETS: JSON.stringify({ WORKER_NAME: "w", github_token: "t" }),
      GH_VARS: JSON.stringify({ WORKER_ENV_DIRECTOR_MODE: "live" }),
      PATH: "/bin",
    });
    assert.deepEqual(errors, []);
    assert.equal(values["WORKER_NAME"], "w");
    assert.equal(values["WORKER_ENV_DIRECTOR_MODE"], "live");
    assert.equal(values["PATH"], "/bin");
    assert.equal("GH_SECRETS" in values, false);
    assert.deepEqual([...variables], ["WORKER_ENV_DIRECTOR_MODE"]);
    const local = valuesOf({ WORKER_NAME: "w", WORKER_ENV_SIGNAL_KEY: "k" });
    assert.deepEqual(local.values, { WORKER_NAME: "w", WORKER_ENV_SIGNAL_KEY: "k" });
    assert.equal(local.variables.size, 0);
  });

  it("同じ名前が両方にあるときは誤り。名前のログイン名は伏せる", () => {
    const { errors } = valuesOf({
      GH_SECRETS: JSON.stringify({
        WORKER_ENV_WORKER_PUBLIC_URL: "https://a.test",
        WORKER_ENV_ROUTINE_FIRE_PORTS_EXAMPLE_USER: "[]",
      }),
      GH_VARS: JSON.stringify({
        WORKER_ENV_WORKER_PUBLIC_URL: "https://b.test",
        WORKER_ENV_ROUTINE_FIRE_PORTS_EXAMPLE_USER: "[]",
      }),
    });
    assert.deepEqual(errors, [
      "WORKER_ENV_ROUTINE_FIRE_PORTS_<…> が Secrets と Variables の両方にある。1 つにする",
      "WORKER_ENV_WORKER_PUBLIC_URL が Secrets と Variables の両方にある。1 つにする",
    ]);
  });

  it("Variables の名前は、renderConfig で置き場を確かめる", () => {
    const { values, variables, errors } = valuesOf({
      GH_SECRETS: JSON.stringify(without(FULL, "WORKER_ENV_GITHUB_REPOSITORY")),
      GH_VARS: JSON.stringify({
        WORKER_ENV_GITHUB_REPOSITORY: "example-owner/example-repo",
        WORKER_ENV_STATE_READ_KEY: "k",
      }),
    });
    assert.deepEqual(errors, []);
    const r = renderConfig(base(), values, variables);
    assert.deepEqual(r.ok ? [] : r.errors, [
      `WORKER_ENV_STATE_READ_KEY が Variables にある。${LEAKED}Secrets に WORKER_ENV_STATE_READ_KEY として置く`,
    ]);
  });

  it("JSON のオブジェクトでなければ誤り", () => {
    assert.deepEqual(valuesOf({ GH_VARS: "[1]" }).errors, ["GH_VARS が JSON のオブジェクトでない"]);
    assert.deepEqual(valuesOf({ GH_SECRETS: "{" }).errors, [
      "GH_SECRETS が JSON のオブジェクトでない",
    ]);
  });
});

describe("legacyNames・legacySummary（古い名前の知らせ）", () => {
  it("古い頭の名前だけを、名前の順に並べる。空の値と WORKER_ENV_ は入れない。ログイン名は伏せる", () => {
    assert.deepEqual(
      legacyNames({
        ...FULL,
        WORKER_VAR_WIP_LIMIT_TOTAL: "3",
        WORKER_SECRET_SIGNAL_KEY: "k",
        WORKER_VAR_DIRECTOR_MODE: "live",
        WORKER_VAR_FIRE_LIMIT: " ",
        WORKER_SECRET_ROUTINE_FIRE_PORTS_EXAMPLE_USER: "[]",
        WORKER_SECRET_ROUTINE_FIRE_PORTS_OTHER: "[]",
      }),
      [
        "WORKER_SECRET_ROUTINE_FIRE_PORTS_<…>",
        "WORKER_SECRET_SIGNAL_KEY",
        "WORKER_VAR_DIRECTOR_MODE",
        "WORKER_VAR_WIP_LIMIT_TOTAL",
      ],
    );
    assert.deepEqual(legacyNames(FULL), []);
  });

  it("まとめには名前だけを出す。古い名前が無ければ何も出さない", () => {
    assert.equal(legacySummary([]), "");
    const text = legacySummary(
      legacyNames({ ...FULL_LEGACY, WORKER_SECRET_SIGNAL_KEY: "secret-value" }),
    );
    assert.match(text, /^## Worker の値の古い名前\n/);
    assert.match(text, /`WORKER_ENV_<名前>`/);
    assert.match(text, /`WORKER_SECRET_SIGNAL_KEY`・`WORKER_VAR_DIRECTOR_MODE`/);
    for (const v of Object.values(FULL_LEGACY)) assert.ok(!text.includes(v ?? ""), v);
    assert.ok(!text.includes("secret-value"));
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

  it("まとめのファイルを受ける", () => {
    assert.equal(
      parseArgs(["--summary-out", "/tmp/run/summary.md"]).summaryOut,
      "/tmp/run/summary.md",
    );
  });

  it("知らない引数は誤り", () => {
    assert.throws(() => parseArgs(["--remote"]), /知らない引数/);
  });

  it("秘密の値のファイルは、今のディレクトリの外の絶対パスに限る", () => {
    const cwd = "/work/repo";
    assert.equal(
      parseArgs(["--secrets-out", "/tmp/run/s.json"], cwd).secretsOut,
      "/tmp/run/s.json",
    );
    for (const p of ["s.json", "/work/repo/s.json", "/work/repo/x/s.json"])
      assert.throws(() => parseArgs(["--secrets-out", p], cwd), /外の絶対パス/, p);
  });
});
