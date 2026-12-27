/**
 * 配りの設定のファイルを作る道具の決め方。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  type Env,
  lookupsFor,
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
  WORKER_VAR_DIRECTOR_MODE: "live",
  WORKER_VAR_ROUTINE_FIRE_URL: "https://routine.example.test/fire",
  WORKER_SECRET_ROUTINE_FIRE_TOKEN: "example-fire-token",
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

const missing = (name: string): string =>
  name === "WORKER_VAR_GITHUB_REPOSITORY"
    ? `${name} が無い（WORKER_VAR_GITHUB_APP_ID か WORKER_VAR_GITHUB_ACCOUNT を置けば、無くてよい）`
    : `${name} が無い`;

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
    assert.deepEqual(parseJsonc(String.raw`{ "q": "a\"//b" }`), { q: 'a"//b' });
  });

  it("JSONC として読めなければ、誤りの種類と位置を投げる（閉じていない文字列・コメント・括弧）", () => {
    for (const text of ['{ "a": "x }', '{ "a": 1 /* x }', '{ "a": [1, 2 }', "", "{ a: 1 }"])
      assert.throws(() => parseJsonc(text), /JSONC を読めない: [A-Za-z]+（\d+ 文字め）/u, text);
  });

  it("リポジトリの wrangler.jsonc を読める", () => {
    const c = base();
    assert.equal(typeof c.name, "string");
    assert.ok("DIRECTOR_MODE" in c.vars);
  });

  it("閉じていないコメントは誤り", () => {
    assert.throws(() => parseJsonc('{ "a": 1 /* '), /UnexpectedEndOfComment（9 文字め）/u);
  });
});

describe("renameQueue", () => {
  it("終わりを残して頭を替える", () => {
    assert.equal(renameQueue("routines-metrics-fire", "w2"), "w2-fire");
    assert.equal(renameQueue("routines-metrics-github-sync", "w2"), "w2-github-sync");
    assert.equal(renameQueue("routines-metrics-issue-label", "w2"), "w2-issue-label");
    assert.equal(renameQueue("routines-metrics-slack", "w2"), "w2-slack");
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
        ["ISSUE_LABEL_QUEUE", "example-worker-issue-label"],
        ["SLACK_QUEUE", "example-worker-slack"],
      ],
    );
    assert.deepEqual(
      c.queues.consumers.map((q) => [q.queue, q["max_retries"]]),
      [
        ["example-worker-fire", 100],
        ["example-worker-github-sync", 10],
        ["example-worker-issue-label", 10],
        ["example-worker-slack", 20],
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
    "D1_DATABASE_ID",
    "WORKER_VAR_WORKER_PUBLIC_URL",
    "WORKER_VAR_GITHUB_REPOSITORY",
  ]) {
    it(`${name} が欠けたら止まる`, () => {
      assert.deepEqual(errorsOf(without(FULL, name)), [missing(name)]);
    });

    it(`${name} が空・空白だけなら欠けたのと同じ`, () => {
      assert.deepEqual(errorsOf({ ...FULL, [name]: "  " }), [missing(name)]);
    });
  }

  it("値が何も無ければ、欠けたものをすべて並べる", () => {
    const errors = errorsOf({});
    assert.equal(errors.length, 6);
    assert.ok(errors.every((e) => e.includes("が無い")));
  });

  it("wrangler.jsonc の仮の値のままなら止まる", () => {
    const original = base();
    const errors = errorsOf({
      ...FULL,
      CLOUDFLARE_ACCOUNT_ID: original.account_id,
      D1_DATABASE_ID: original.d1_databases[0]?.database_id,
      WORKER_VAR_WORKER_PUBLIC_URL: original.vars["WORKER_PUBLIC_URL"],
    });
    assert.deepEqual(errors, [
      "CLOUDFLARE_ACCOUNT_ID の形が違う（仮の値（0 だけ）のまま）",
      "D1_DATABASE_ID の形が違う（仮の値（0 だけ）のまま）",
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
      assert.match(e, /の形が違う/u);
      for (const v of ["secret-looking-value", "Bad_Name", "not-a-uuid", "http://"])
        assert.equal(e.includes(v), false);
    }
  });

  it("表に無い WORKER_VAR_*・WORKER_SECRET_* は書き間違いとして止まる", () => {
    assert.deepEqual(
      errorsOf({ ...FULL, WORKER_VAR_DIRECTR_MODE: "live", WORKER_SECRET_SIGNAL_KY: "x" }),
      [
        "WORKER_SECRET_SIGNAL_KY は表（src/repository/core/env-names.ts）に無い名前（書き間違い？）",
        "WORKER_VAR_DIRECTR_MODE は表（src/repository/core/env-names.ts）に無い名前（書き間違い？）",
      ],
    );
  });

  it("wrangler.jsonc の vars に無い表の変数も受ける（任意の調整）", () => {
    const r = renderConfig(base(), {
      ...FULL,
      WORKER_VAR_WIP_LIMIT_TOTAL: "3",
      WORKER_VAR_PLAN_AUTO_REFINE: "true",
    });
    assert.ok(r.ok);
    assert.equal(r.config.vars["WIP_LIMIT_TOTAL"], "3");
    assert.equal(r.config.vars["PLAN_AUTO_REFINE"], "true");
    assert.ok(r.names.vars.includes("WIP_LIMIT_TOTAL"));
  });

  it("秘密の値は設定のファイルに入れず、別に返す。配る名前には GIT_SHA を足す", () => {
    const r = renderConfig(base(), {
      ...FULL,
      WORKER_SECRET_SIGNAL_KEY: "k1",
      WORKER_SECRET_SLACK_BOT_TOKEN: "xoxb-example",
    });
    assert.ok(r.ok);
    assert.deepEqual(r.secrets, {
      ROUTINE_FIRE_TOKEN: "example-fire-token",
      SIGNAL_KEY: "k1",
      SLACK_BOT_TOKEN: "xoxb-example",
    });
    assert.equal("SIGNAL_KEY" in r.config.vars, false);
    assert.equal(JSON.stringify(r.config).includes("k1"), false);
    assert.deepEqual(r.names.secrets, ["ROUTINE_FIRE_TOKEN", "SIGNAL_KEY", "SLACK_BOT_TOKEN"]);
    assert.ok(r.names.vars.includes("GIT_SHA"));
    assert.ok(r.names.vars.includes("DIRECTOR_MODE"));
  });

  it("頭が種類と違えば止まる（秘密の値を WORKER_VAR_ に置くと、値がログに出うる）", () => {
    assert.deepEqual(
      errorsOf({
        ...FULL,
        WORKER_VAR_SIGNAL_KEY: "k",
        WORKER_SECRET_WIP_LIMIT_TOTAL: "3",
        WORKER_SECRET_SLACK_USERS: "{}",
      }),
      [
        "WORKER_SECRET_SLACK_USERS は変数。WORKER_VAR_SLACK_USERS に置く",
        "WORKER_SECRET_WIP_LIMIT_TOTAL は変数。WORKER_VAR_WIP_LIMIT_TOTAL に置く",
        "WORKER_VAR_SIGNAL_KEY は秘密の値。WORKER_SECRET_SIGNAL_KEY として Secrets に置く",
      ],
    );
  });

  it("Slack の ID は、Secrets に WORKER_VAR_ で置くと、Worker の変数として配る", () => {
    const { values, variables, errors } = valuesOf({
      GH_SECRETS: JSON.stringify({
        ...FULL,
        WORKER_VAR_SLACK_USERS: '{"octocat":"U0123ABCD"}',
        WORKER_VAR_SLACK_DIGEST_CHANNEL: "C0123ABCD",
      }),
    });
    assert.deepEqual(errors, []);
    const r = renderConfig(base(), values, variables);
    assert.ok(r.ok);
    assert.equal(r.config.vars["SLACK_USERS"], '{"octocat":"U0123ABCD"}');
    assert.equal(r.config.vars["SLACK_DIGEST_CHANNEL"], "C0123ABCD");
    assert.ok(r.names.vars.includes("SLACK_USERS"));
    assert.ok(r.names.vars.includes("SLACK_DIGEST_CHANNEL"));
    assert.deepEqual(r.secrets, { ROUTINE_FIRE_TOKEN: "example-fire-token" });
  });

  it("GIT_SHA は環境に置けない（配りが入れる）", () => {
    assert.deepEqual(errorsOf({ ...FULL, WORKER_VAR_GIT_SHA: "abc1234" }), [
      "WORKER_VAR_GIT_SHA は配りが入れる。環境には置かない",
    ]);
  });

  it("入・切は true・false だけ（1 や yes は止める）", () => {
    for (const v of ["1", "yes", "TRUE"]) {
      assert.deepEqual(errorsOf({ ...FULL, WORKER_VAR_PLAN_AUTO_REFINE: v }), [
        "WORKER_VAR_PLAN_AUTO_REFINE の形が違う（true か false にする）",
      ]);
    }
    assert.ok(renderConfig(base(), { ...FULL, WORKER_VAR_PLAN_AUTO_REFINE: "false" }).ok);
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
    assert.ok(!r.given.join(",").toLowerCase().includes("example"));
  });

  it("名前にログイン名を入れた人ごとの口は止める（ログに出る）。誤りの文は前置きだけ", () => {
    for (const name of [
      "WORKER_SECRET_ROUTINE_FIRE_PORTS_EXAMPLE_USER",
      "WORKER_VAR_ROUTINE_FIRE_PORTS_EXAMPLE_USER",
    ]) {
      const errors = errorsOf({ ...FULL, [name]: "[]" });
      assert.equal(errors.length, 1);
      assert.match(errors[0] ?? "", /ROUTINE_FIRE_PORTS_<…> は名前にログイン名が入り/u);
      assert.ok(!errors.join(",").includes("EXAMPLE"));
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
      "ROUTINE_FIRE_PORTS_BY_LOGIN の 1 番めの鍵に default は使えない（既定の口の控えは WORKER_SECRET_ROUTINE_FIRE_PORTS_DEFAULT に置く）",
    ]);
    assert.deepEqual(errorsFor('{"a-user": "x"}'), [
      "ROUTINE_FIRE_PORTS_BY_LOGIN の 1 番めの鍵の値が口の設定（JSON の並びかオブジェクト）でない",
    ]);
    assert.deepEqual(errorsFor('{"a-user": [], "A-User": []}'), [
      "ROUTINE_FIRE_PORTS_BY_LOGIN の 2 番めの鍵が、前の鍵と同じ人になる（大文字と小文字は区別しない）",
    ]);
    for (const bad of ["-a", "a-", "a_b", "a".repeat(40)])
      assert.equal(errorsFor(JSON.stringify({ [bad]: [] })).length, 1, bad);
    // ログイン名の形は Worker と同じ判定（src/flow/core/person.ts の login）。古いアカウントの `--` も受ける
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
    const r = renderConfig(base(), { ...FULL, WORKER_SECRET_ROUTINE_FIRE_PORTS_DEFAULT: "[]" });
    assert.ok(r.ok);
    assert.equal(r.secrets["ROUTINE_FIRE_PORTS_DEFAULT"], "[]");
  });

  for (const mode of ["shadow", "paused"]) {
    it(`${mode} も受ける`, () => {
      const r = renderConfig(base(), { ...FULL, WORKER_VAR_DIRECTOR_MODE: mode });
      assert.ok(r.ok);
      assert.equal(r.config.vars["DIRECTOR_MODE"], mode);
    });
  }

  it("元の設定のキューの終わりが知らない形なら止まる", () => {
    const c = base();
    c.queues.producers = [{ binding: "X", queue: "routines-metrics-other" }];
    const r = renderConfig(c, FULL);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : (r.errors[0] ?? ""), /routines-metrics-other の終わり/u);
  });

  it("元の設定に D1 の DB が無ければ止まる", () => {
    const c = base();
    c.d1_databases = [];
    const r = renderConfig(c, FULL);
    assert.equal(r.ok, false);
  });
});

describe("renderConfig（影と既定の口の既定）", () => {
  it("WORKER_VAR_DIRECTOR_MODE が無ければ shadow（書き込まない側）で配る", () => {
    assert.equal(base().vars["DIRECTOR_MODE"], "shadow", "wrangler.jsonc の値が既定になる");
    for (const env of [
      without(FULL, "WORKER_VAR_DIRECTOR_MODE"),
      { ...FULL, WORKER_VAR_DIRECTOR_MODE: " " },
    ]) {
      const r = renderConfig(base(), env);
      assert.ok(r.ok);
      assert.equal(r.config.vars["DIRECTOR_MODE"], "shadow");
    }
  });

  it("既定の口（URL とトークン）をどちらも置かなければ、URL を空で配る（仮の URL を配らない）", () => {
    assert.equal(base().vars["ROUTINE_FIRE_URL"], "", "wrangler.jsonc に仮の URL を置かない");
    const r = renderConfig(
      base(),
      without(without(FULL, "WORKER_VAR_ROUTINE_FIRE_URL"), "WORKER_SECRET_ROUTINE_FIRE_TOKEN"),
    );
    assert.ok(r.ok);
    assert.equal(r.config.vars["ROUTINE_FIRE_URL"], "");
    assert.equal("ROUTINE_FIRE_TOKEN" in r.secrets, false);
    // 配る名前には残す（前の配りの値が Cloudflare にあっても、空で上書きする）
    assert.ok(r.names.vars.includes("ROUTINE_FIRE_URL"));
    assert.ok(!r.names.fromSecrets.includes("ROUTINE_FIRE_URL"));
  });

  it("既定の口のトークンだけを置いたら止まる（URL が空・空白だけでも）", () => {
    const error =
      "WORKER_SECRET_ROUTINE_FIRE_TOKEN はあるが WORKER_VAR_ROUTINE_FIRE_URL が無い（既定の口は 2 つで 1 組。使わないなら両方を消す）";
    assert.deepEqual(errorsOf(without(FULL, "WORKER_VAR_ROUTINE_FIRE_URL")), [error]);
    assert.deepEqual(errorsOf({ ...FULL, WORKER_VAR_ROUTINE_FIRE_URL: " " }), [error]);
  });
});

describe("renderConfig（名前の既定）", () => {
  it("WORKER_NAME が無ければ、環境の名前を Worker の名前にする", () => {
    const r = renderConfig(base(), {
      ...without(FULL, "WORKER_NAME"),
      DEPLOY_ENVIRONMENT: "factory-example-app",
    });
    assert.ok(r.ok);
    assert.equal(r.config.name, "factory-example-app");
    assert.ok(r.given.includes("WORKER_NAME（環境の名前）"));
  });

  it("WORKER_NAME があれば、環境の名前より先に使う", () => {
    const r = renderConfig(base(), { ...FULL, DEPLOY_ENVIRONMENT: "factory-example-app-next" });
    assert.ok(r.ok);
    assert.equal(r.config.name, "example-worker");
    assert.ok(r.given.includes("WORKER_NAME"));
  });

  it("Worker の名前に使えない環境の名前は、直さずに止まる。誤りの文に名前を入れない", () => {
    const errors = errorsOf({
      ...without(without(FULL, "WORKER_NAME"), "QUEUE_PREFIX"),
      DEPLOY_ENVIRONMENT: "Worker Main",
    });
    assert.equal(errors.length, 2);
    assert.match(errors[0] ?? "", /^WORKER_NAME が無く、代わりの環境の名前は使えない/u);
    assert.equal(errors[1], "QUEUE_PREFIX が無い");
    for (const e of errors) assert.ok(!e.includes("Worker Main"));
  });

  it("QUEUE_PREFIX が無ければ、Worker の名前をキューの頭にする", () => {
    const r = renderConfig(base(), {
      ...without(without(FULL, "WORKER_NAME"), "QUEUE_PREFIX"),
      DEPLOY_ENVIRONMENT: "factory-example-app",
    });
    assert.ok(r.ok);
    assert.deepEqual(
      r.config.queues.producers.map((q) => q.queue),
      [
        "factory-example-app-fire",
        "factory-example-app-github-sync",
        "factory-example-app-issue-label",
        "factory-example-app-slack",
      ],
    );
    assert.ok(r.given.includes("QUEUE_PREFIX（Worker の名前）"));
  });
});

describe("renderConfig（並び）", () => {
  it("いくつもの区分で誤ったら、区分の順に並べる。形の違う変数も、配る名前には残す", () => {
    const c = base();
    c.queues.consumers = [{ queue: "routines-metrics-other" }];
    const env: Env = {
      ROUTINE_FIRE_PORTS_BY_LOGIN: "[]",
      WORKER_VAR_WIP_LIMIT_TOTAL: "3",
      WORKER_VAR_PLAN_AUTO_REFINE: "yes",
      WORKER_VAR_DIRECTR_MODE: "live",
      WORKER_SECRET_ROUTINE_FIRE_TOKEN: "example-fire-token",
      WORKER_SECRET_SIGNAL_KY: "x",
      WORKER_VAR_WORKER_PUBLIC_URL: "http://worker.example.test",
      WORKER_VAR_DIRECTOR_MODE: "Live",
      QUEUE_PREFIX: "ends-with-",
      D1_DATABASE_ID: "not-a-uuid",
      D1_DATABASE_NAME: "Bad_Db",
      WORKER_NAME: "Bad_Name",
      CLOUDFLARE_ACCOUNT_ID: "bad-account",
    };
    const r = renderConfig(c, env, new Set(["WORKER_VAR_DIRECTOR_MODE"]));
    assert.ok(!r.ok);
    assert.deepEqual(r.errors, [
      "CLOUDFLARE_ACCOUNT_ID の形が違う（小文字の 16 進で 32 文字にする）",
      "WORKER_NAME の形が違う（小文字・数字・- にする）",
      "D1_DATABASE_NAME の形が違う（小文字・数字・- にする）",
      "D1_DATABASE_ID の形が違う（小文字の UUID にする）",
      "QUEUE_PREFIX の形が違う（小文字・数字・- にする（- で終わらない））",
      "元の設定のキュー routines-metrics-other の終わりが -github-sync・-fire・-issue-label・-slack のどれでもない",
      "WORKER_VAR_DIRECTOR_MODE の形が違う（live・shadow・paused のどれかにする）",
      "WORKER_VAR_WORKER_PUBLIC_URL の形が違う（https:// の URL にする）",
      missing("WORKER_VAR_GITHUB_REPOSITORY"),
      "WORKER_SECRET_SIGNAL_KY は表（src/repository/core/env-names.ts）に無い名前（書き間違い？）",
      "WORKER_VAR_DIRECTR_MODE は表（src/repository/core/env-names.ts）に無い名前（書き間違い？）",
      "WORKER_VAR_PLAN_AUTO_REFINE の形が違う（true か false にする）",
      'ROUTINE_FIRE_PORTS_BY_LOGIN が {"<ログイン名>": [口の並び]} の形の JSON でない',
      "WORKER_SECRET_ROUTINE_FIRE_TOKEN はあるが WORKER_VAR_ROUTINE_FIRE_URL が無い（既定の口は 2 つで 1 組。使わないなら両方を消す）",
    ]);
    assert.deepEqual(r.names, {
      vars: [
        "BUNDLED_PACKAGES",
        "DIRECTOR_MODE",
        "GITHUB_API_URL",
        "GIT_SHA",
        "PLAN_AUTO_REFINE",
        "ROUTINE_FIRE_BETA",
        "ROUTINE_FIRE_URL",
        "WIP_LIMIT_TOTAL",
        "WORKER_PUBLIC_URL",
      ],
      secrets: ["ROUTINE_FIRE_TOKEN"],
      fromSecrets: [
        "PLAN_AUTO_REFINE",
        "ROUTINE_FIRE_PORTS_BY_LOGIN",
        "ROUTINE_FIRE_TOKEN",
        "WIP_LIMIT_TOTAL",
        "WORKER_PUBLIC_URL",
      ],
      fromVariables: ["DIRECTOR_MODE"],
      requiredVars: ["GITHUB_REPOSITORY"],
    });
  });

  it("差し込んだ値の名前は、区分の順に並べる", () => {
    const r = renderConfig(
      base(),
      {
        ROUTINE_FIRE_PORTS_BY_LOGIN: JSON.stringify({ "example-user": [] }),
        WORKER_VAR_WIP_LIMIT_TOTAL: "3",
        WORKER_SECRET_SIGNAL_KEY: "k",
        ...without(without(FULL, "WORKER_VAR_WORKER_PUBLIC_URL"), "D1_DATABASE_ID"),
      },
      new Set(),
      {
        workerPublicUrl: "https://worker.example.test",
        d1DatabaseId: "12345678-90ab-cdef-1234-567890abcdef",
      },
    );
    assert.ok(r.ok);
    assert.deepEqual(r.given, [
      "CLOUDFLARE_ACCOUNT_ID",
      "WORKER_NAME",
      "D1_DATABASE_NAME",
      "D1_DATABASE_ID（Cloudflare から名前で引いた ID）",
      "QUEUE_PREFIX",
      "WORKER_VAR_DIRECTOR_MODE",
      "WORKER_VAR_ROUTINE_FIRE_URL",
      "WORKER_VAR_WORKER_PUBLIC_URL（Cloudflare から組み立てた）",
      "WORKER_VAR_GITHUB_REPOSITORY",
      "WORKER_SECRET_ROUTINE_FIRE_TOKEN",
      "WORKER_SECRET_SIGNAL_KEY",
      "WORKER_VAR_WIP_LIMIT_TOTAL",
      "ROUTINE_FIRE_PORTS_BY_LOGIN（1 人）",
    ]);
  });
});

describe("valuesOf（ワークフローが渡す環境の Secrets・Variables）", () => {
  it("両方の JSON を 1 つの表にする。渡されていなければ環境変数のまま", () => {
    const { values, errors } = valuesOf({
      GH_SECRETS: JSON.stringify({ WORKER_NAME: "w", github_token: "t" }),
      GH_VARS: JSON.stringify({ WORKER_VAR_DIRECTOR_MODE: "live" }),
      PATH: "/bin",
    });
    assert.deepEqual(errors, []);
    assert.equal(values["WORKER_NAME"], "w");
    assert.equal(values["WORKER_VAR_DIRECTOR_MODE"], "live");
    assert.equal(values["PATH"], "/bin");
    assert.equal("GH_SECRETS" in values, false);
    assert.deepEqual(valuesOf({ WORKER_NAME: "w" }).values, { WORKER_NAME: "w" });
  });

  it("秘密の値を Variables に置いた・同じ名前が両方にあるときは誤り", () => {
    const { errors } = valuesOf({
      GH_SECRETS: JSON.stringify({ WORKER_VAR_DIRECTOR_MODE: "live" }),
      GH_VARS: JSON.stringify({
        WORKER_SECRET_SIGNAL_KEY: "k",
        WORKER_VAR_DIRECTOR_MODE: "shadow",
      }),
    });
    assert.deepEqual(errors, [
      "WORKER_SECRET_SIGNAL_KEY が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す",
      "WORKER_VAR_DIRECTOR_MODE が Secrets と Variables の両方にある。1 つにする",
    ]);
  });

  it("人ごとの口を Variables に置いたときは誤り。名前のログイン名は伏せる", () => {
    const { errors } = valuesOf({
      GH_SECRETS: JSON.stringify({ WORKER_SECRET_ROUTINE_FIRE_PORTS_EXAMPLE_USER: "[]" }),
      GH_VARS: JSON.stringify({
        ROUTINE_FIRE_PORTS_BY_LOGIN: "{}",
        WORKER_SECRET_ROUTINE_FIRE_PORTS_EXAMPLE_USER: "[]",
      }),
    });
    assert.deepEqual(errors, [
      "ROUTINE_FIRE_PORTS_BY_LOGIN が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す",
      "WORKER_SECRET_ROUTINE_FIRE_PORTS_<…> が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す",
      "WORKER_SECRET_ROUTINE_FIRE_PORTS_<…> が Secrets と Variables の両方にある。1 つにする",
    ]);
  });

  it("hidden の WORKER_VAR_ が Variables にあれば、漏れたものとして止める。ほかの WORKER_VAR_ は通す", () => {
    const { variables, errors } = valuesOf({
      GH_VARS: JSON.stringify({
        WORKER_VAR_SLACK_USERS: "{}",
        WORKER_VAR_SLACK_DIGEST_CHANNEL: "C0",
        WORKER_VAR_ROUTINE_FIRE_URL: "https://a.test",
        WORKER_VAR_WORKER_PUBLIC_URL: "https://b.test",
        WORKER_VAR_GITHUB_REPOSITORY: "o/r",
        WORKER_VAR_DIRECTOR_MODE: "live",
      }),
    });
    assert.deepEqual(errors, [
      "WORKER_VAR_ROUTINE_FIRE_URL が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す",
      "WORKER_VAR_SLACK_DIGEST_CHANNEL が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す",
      "WORKER_VAR_SLACK_USERS が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す",
      "WORKER_VAR_WORKER_PUBLIC_URL が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す",
    ]);
    assert.ok(variables.has("WORKER_VAR_DIRECTOR_MODE"));
  });

  it("秘密の値を WORKER_VAR_ で Variables に置いたときも、漏れたものとして止める", () => {
    assert.deepEqual(valuesOf({ GH_VARS: JSON.stringify({ WORKER_VAR_SIGNAL_KEY: "k" }) }).errors, [
      "WORKER_VAR_SIGNAL_KEY が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す",
    ]);
  });

  it("どちらから受けたかを、配る名前に残す（人ごとの口は 1 つ）", () => {
    const { values, variables, errors } = valuesOf({
      GH_SECRETS: JSON.stringify({
        ...without(FULL, "WORKER_VAR_GITHUB_REPOSITORY"),
        WORKER_SECRET_SIGNAL_KEY: "k",
        ROUTINE_FIRE_PORTS_BY_LOGIN: JSON.stringify({ "example-user": [] }),
      }),
      GH_VARS: JSON.stringify({
        WORKER_VAR_GITHUB_REPOSITORY: "example-owner/example-repo",
        WORKER_VAR_WIP_LIMIT_TOTAL: "3",
      }),
    });
    assert.deepEqual(errors, []);
    const r = renderConfig(base(), values, variables);
    assert.ok(r.ok);
    assert.deepEqual(r.names.fromVariables, ["GITHUB_REPOSITORY", "WIP_LIMIT_TOTAL"]);
    assert.deepEqual(r.names.fromSecrets, [
      "DIRECTOR_MODE",
      "ROUTINE_FIRE_PORTS_BY_LOGIN",
      "ROUTINE_FIRE_TOKEN",
      "ROUTINE_FIRE_URL",
      "SIGNAL_KEY",
      "WORKER_PUBLIC_URL",
    ]);
    // 渡さなくてよい vars の wrangler.jsonc の値は、GitHub から受けたものに入れない
    assert.ok(!r.names.fromSecrets.includes("GITHUB_API_URL"));
  });

  it("配りが要る変数は、wrangler.jsonc の vars のうち渡さなくてよいもの以外", () => {
    const r = renderConfig(base(), FULL);
    assert.ok(r.ok);
    // WORKER_PUBLIC_URL は、置かなければ配りが組み立てる
    assert.deepEqual(r.names.requiredVars, ["GITHUB_REPOSITORY"]);
  });

  it("GitHub App の ID があれば、リポジトリの名前は無くてよい（どちらも無ければ止める）", () => {
    const bare = without(FULL, "WORKER_VAR_GITHUB_REPOSITORY");
    const stopped = renderConfig(base(), bare);
    assert.equal(stopped.ok, false);
    assert.deepEqual(stopped.ok ? [] : stopped.errors, [missing("WORKER_VAR_GITHUB_REPOSITORY")]);
    const r = renderConfig(base(), { ...bare, WORKER_VAR_GITHUB_APP_ID: "12345" });
    assert.ok(r.ok);
    assert.equal(r.config.vars["GITHUB_REPOSITORY"], "");
    assert.deepEqual(r.names.requiredVars, []);
  });

  it("管理画面から App を作る Worker は、アカウントの名前と口の秘密鍵だけで配れる（リポジトリも App の ID も置かない）", () => {
    const bare = without(FULL, "WORKER_VAR_GITHUB_REPOSITORY");
    const r = renderConfig(base(), {
      ...bare,
      WORKER_VAR_GITHUB_ACCOUNT: "example-owner",
      WORKER_SECRET_FIRE_PORTS_PRIVATE_KEY: "example-not-a-real-key",
    });
    assert.ok(r.ok);
    assert.equal(r.config.vars["GITHUB_REPOSITORY"], "");
    assert.equal(r.config.vars["GITHUB_ACCOUNT"], "example-owner");
    assert.ok(!("GITHUB_APP_ID" in r.config.vars));
    assert.deepEqual(r.names.requiredVars, []);
    // 口の秘密鍵だけでは、何を見る Worker かが決まらない
    assert.deepEqual(
      errorsOf({ ...bare, WORKER_SECRET_FIRE_PORTS_PRIVATE_KEY: "example-not-a-real-key" }),
      [missing("WORKER_VAR_GITHUB_REPOSITORY")],
    );
  });

  it("値の誤りで止まるときも、名前（置き場の一覧に使う）は返す", () => {
    const r = renderConfig(
      base(),
      { ...without(FULL, "WORKER_VAR_WORKER_PUBLIC_URL"), WORKER_VAR_GITHUB_REPOSITORY: "bad" },
      new Set(["WORKER_VAR_GITHUB_REPOSITORY"]),
    );
    assert.equal(r.ok, false);
    assert.ok(r.names);
    assert.deepEqual(r.names.fromVariables, ["GITHUB_REPOSITORY"]);
    assert.ok(r.names.fromSecrets.includes("DIRECTOR_MODE"));
    assert.ok(!r.names.fromSecrets.includes("WORKER_PUBLIC_URL"));
    assert.ok(r.names.requiredVars.includes("GITHUB_REPOSITORY"));
    // 元の設定の形が違うときは、名前を作れない
    const broken = renderConfig({}, FULL);
    assert.equal(broken.ok, false);
    assert.equal(broken.ok ? undefined : broken.names, undefined);
  });

  it("JSON のオブジェクトでなければ誤り", () => {
    assert.deepEqual(valuesOf({ GH_VARS: "[1]" }).errors, ["GH_VARS が JSON のオブジェクトでない"]);
    assert.deepEqual(valuesOf({ GH_SECRETS: "{" }).errors, [
      "GH_SECRETS が JSON のオブジェクトでない",
    ]);
  });
});

describe("renderConfig（置かなくてよい値）", () => {
  const derived = {
    workerPublicUrl: "https://example-worker.example-sub.workers.dev",
    d1DatabaseId: "abcdef01-2345-6789-abcd-ef0123456789",
  };
  const bare = without(without(FULL, "D1_DATABASE_ID"), "WORKER_VAR_WORKER_PUBLIC_URL");

  it("D1_DATABASE_NAME が無ければ factory-records。置いた値が先", () => {
    const r = renderConfig(base(), without(FULL, "D1_DATABASE_NAME"));
    assert.ok(r.ok);
    assert.equal(r.config.d1_databases[0]?.database_name, "factory-records");
    assert.ok(r.given.includes("D1_DATABASE_NAME（既定の名前）"));
    assert.deepEqual(errorsOf({ ...FULL, D1_DATABASE_NAME: "Bad_Name" }), [
      "D1_DATABASE_NAME の形が違う（小文字・数字・- にする）",
    ]);
  });

  it("置いていない Worker の URL と D1 の ID に使い、GitHub から受けた名前には入れない", () => {
    const r = renderConfig(base(), bare, new Set(), derived);
    assert.ok(r.ok);
    assert.equal(r.config.vars["WORKER_PUBLIC_URL"], derived.workerPublicUrl);
    assert.equal(r.config.d1_databases[0]?.database_id, derived.d1DatabaseId);
    assert.ok(r.names.vars.includes("WORKER_PUBLIC_URL"));
    assert.ok(!r.names.fromSecrets.includes("WORKER_PUBLIC_URL"));
    assert.ok(r.given.includes("WORKER_VAR_WORKER_PUBLIC_URL（Cloudflare から組み立てた）"));
    assert.ok(r.given.includes("D1_DATABASE_ID（Cloudflare から名前で引いた ID）"));
  });

  it("置いた値が先", () => {
    const r = renderConfig(base(), FULL, new Set(), derived);
    assert.ok(r.ok);
    assert.equal(r.config.vars["WORKER_PUBLIC_URL"], FULL["WORKER_VAR_WORKER_PUBLIC_URL"]);
    assert.equal(r.config.d1_databases[0]?.database_id, FULL["D1_DATABASE_ID"]);
    assert.ok(r.names.fromSecrets.includes("WORKER_PUBLIC_URL"));
  });

  it("引けていなければ、欠けたまま止まる", () => {
    assert.deepEqual(errorsOf(bare), [
      "D1_DATABASE_ID が無い",
      "WORKER_VAR_WORKER_PUBLIC_URL が無い",
    ]);
  });
});

describe("lookupsFor（Cloudflare から引くもの）", () => {
  const account = FULL["CLOUDFLARE_ACCOUNT_ID"] ?? "";

  it("置いた値があれば引かない", () => {
    assert.equal(lookupsFor(FULL), undefined);
  });

  it("Worker の URL が無ければ Worker の名前（無ければ環境の名前）で、D1 の ID が無ければ D1 の名前で引く", () => {
    assert.deepEqual(lookupsFor(without(FULL, "WORKER_VAR_WORKER_PUBLIC_URL")), {
      accountId: account,
      workerName: "example-worker",
    });
    assert.deepEqual(lookupsFor(without(FULL, "D1_DATABASE_ID")), {
      accountId: account,
      databaseName: "example-db",
    });
    assert.deepEqual(
      lookupsFor({ CLOUDFLARE_ACCOUNT_ID: account, DEPLOY_ENVIRONMENT: "factory-example-app" }),
      { accountId: account, workerName: "factory-example-app", databaseName: "factory-records" },
    );
  });

  it("アカウントの ID・名前が無い・形が違うものは引かない（作る段がその誤りを出す）", () => {
    const bare = without(without(FULL, "D1_DATABASE_ID"), "WORKER_VAR_WORKER_PUBLIC_URL");
    assert.equal(lookupsFor(without(bare, "CLOUDFLARE_ACCOUNT_ID")), undefined);
    assert.equal(lookupsFor({ ...bare, CLOUDFLARE_ACCOUNT_ID: "../x" }), undefined);
    assert.deepEqual(lookupsFor({ ...bare, WORKER_NAME: "Bad_Name" }), {
      accountId: account,
      databaseName: "example-db",
    });
    assert.deepEqual(lookupsFor({ ...bare, D1_DATABASE_NAME: "bad name&x=1" }), {
      accountId: account,
      workerName: "example-worker",
    });
    assert.equal(
      lookupsFor({ ...without(bare, "WORKER_NAME"), D1_DATABASE_NAME: "x_" }),
      undefined,
    );
  });
});

describe("renderFile", () => {
  it("頭に commit しないことを書き、JSONC として読み戻せる", () => {
    const r = renderConfig(base(), FULL);
    assert.ok(r.ok);
    const text = renderFile(r.config);
    assert.match(text, /^\/\/ .*commit しない/u);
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
    assert.throws(() => parseArgs(["--out", "wrangler.jsonc"]), /wrangler\.<名前>\.local\.jsonc/u);
    assert.throws(() => parseArgs(["--out", "deploy.json"]), /wrangler\.<名前>\.local\.jsonc/u);
    assert.deepEqual(
      parseArgs(["--out", "out/wrangler.x.local.jsonc"]).out,
      "out/wrangler.x.local.jsonc",
    );
  });

  it("知らない引数・値の無い引数は誤り", () => {
    assert.throws(() => parseArgs(["--remote"]), /知らない引数/u);
    assert.throws(() => parseArgs(["--out"]), /知らない引数/u);
    assert.throws(() => parseArgs(["--out", "--base", "x"]), /知らない引数/u);
  });

  it("秘密の値のファイルは、今のディレクトリの外の絶対パスに限る", () => {
    const cwd = "/work/repo";
    assert.equal(
      parseArgs(["--secrets-out", "/tmp/run/s.json"], cwd).secretsOut,
      "/tmp/run/s.json",
    );
    for (const p of ["s.json", "/work/repo/s.json", "/work/repo/x/s.json"])
      assert.throws(() => parseArgs(["--secrets-out", p], cwd), /外の絶対パス/u, p);
  });
});
