/**
 * 配りの前の、置き場の突き合わせの報告（scripts/check-worker-values.ts）。名前はすべて表のものか作り物。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { checkValues, placeList } from "../../scripts/check-worker-values.ts";
import {
  DEPLOY_SET_VARS,
  parseJsonc,
  renderConfig,
  valuesOf,
  type WranglerConfig,
} from "../../scripts/render-wrangler-config.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { ENV_NAMES } from "../../src/repository/core/env-names.ts";

/** 必ず要る秘密の値と、GitHub に書く資格（個人のトークンのほう） */
const required = [
  ...ENV_NAMES.filter((r) => r.kind === "secret" && r.need === "required").map((r) => r.name),
  "GITHUB_WRITE_TOKEN",
];
const bindings = (rows: readonly [string, string][]): string =>
  JSON.stringify(rows.map(([type, name]) => ({ name, type })));
const names = (vars: readonly string[], secrets: readonly string[]): string =>
  JSON.stringify({ vars, secrets, fromSecrets: [], fromVariables: [], requiredVars: [] });

describe("checkValues", () => {
  it("全部 GitHub から配るなら 0。置き場が GitHub だけと出す", () => {
    const r = checkValues(bindings([]), names(["DIRECTOR_MODE", "GIT_SHA"], required));
    assert.equal(r.code, 0);
    assert.match(r.report, /変数 2 個・秘密の値 5 個/u);
    assert.match(r.report, /置き場: GitHub の環境だけ/u);
  });

  it("Cloudflare にだけある変数があれば 2。移す先の名前を、表の種類で出す", () => {
    const r = checkValues(
      bindings([
        ["plain_text", "WIP_LIMIT_TOTAL"],
        ["plain_text", "SLACK_BOT_TOKEN"],
        ["plain_text", "SLACK_USERS"],
        ["plain_text", "SLACK_DIGEST_CHANNEL"],
      ]),
      names([], required),
    );
    assert.equal(r.code, 2);
    assert.match(r.report, /WIP_LIMIT_TOTAL → WORKER_VAR_WIP_LIMIT_TOTAL/u);
    assert.match(r.report, /SLACK_BOT_TOKEN → WORKER_SECRET_SLACK_BOT_TOKEN/u);
    assert.match(r.report, /SLACK_USERS → WORKER_VAR_SLACK_USERS/u);
    assert.match(r.report, /SLACK_DIGEST_CHANNEL → WORKER_VAR_SLACK_DIGEST_CHANNEL/u);
  });

  it("必ず要る秘密の値がどこにも無ければ 2", () => {
    const r = checkValues(bindings([]), names([], []));
    assert.equal(r.code, 2);
    assert.match(r.report, /GitHub の環境にも Cloudflare にも無いもの（止める）: .*SIGNAL_KEY/u);
  });

  it("既定の口の URL を置いたのに、トークンが GitHub にも Cloudflare にも無ければ 2（URL が無ければ見ない）", () => {
    const given = (secrets: readonly string[], fromSecrets: readonly string[]): string =>
      JSON.stringify({
        vars: ["ROUTINE_FIRE_URL"],
        secrets,
        fromSecrets,
        fromVariables: [],
        requiredVars: [],
      });
    const lacks = checkValues(bindings([]), given(required, ["ROUTINE_FIRE_URL"]));
    assert.equal(lacks.code, 2);
    assert.match(lacks.report, /WORKER_VAR_ROUTINE_FIRE_URL を置いたが、ROUTINE_FIRE_TOKEN が/u);

    const withToken = [...required, "ROUTINE_FIRE_TOKEN"];
    assert.equal(checkValues(bindings([]), given(withToken, ["ROUTINE_FIRE_URL"])).code, 0);
    // 移す間は、Cloudflare に秘密の値で残っていれば足りる（変数で置いたものは数えない）
    const onCloudflare = (type: string): string =>
      bindings([
        ["plain_text", "ROUTINE_FIRE_URL"],
        [type, "ROUTINE_FIRE_TOKEN"],
      ]);
    assert.equal(
      checkValues(onCloudflare("secret_text"), given(required, ["ROUTINE_FIRE_URL"])).code,
      0,
    );
    assert.equal(
      checkValues(onCloudflare("plain_text"), given(required, ["ROUTINE_FIRE_URL"])).code,
      2,
    );
    // URL を置いていない（空で配る）なら、既定の口は無いだけで、止めない
    assert.equal(checkValues(bindings([]), given(required, [])).code, 0);
  });

  it("Cloudflare にだけある秘密の値は止めずに出す。人ごとの名前は前置きだけ", () => {
    const r = checkValues(
      bindings([
        ...required.map((n): [string, string] => ["secret_text", n]),
        ["secret_text", "ROUTINE_FIRE_PORTS_example-user"],
      ]),
      names([], []),
    );
    assert.equal(r.code, 0);
    assert.match(r.report, /Cloudflare にだけある秘密の値（止めない）/u);
    assert.match(r.report, /ROUTINE_FIRE_PORTS_<…>/u);
    assert.match(r.report, /ROUTINE_FIRE_PORTS_<…> → ROUTINE_FIRE_PORTS_BY_LOGIN/u);
    assert.ok(!r.report.includes("example-user"), "ログイン名を出さない");
    assert.ok(!r.report.includes("置き場: GitHub の環境だけ"));
  });

  it("GitHub から変数で配る名前が、Cloudflare に秘密の値で残っていれば止める", () => {
    const r = checkValues(
      bindings([
        ...required.map((n): [string, string] => ["secret_text", n]),
        ["secret_text", "AXIOM_DOMAIN"],
      ]),
      names(["AXIOM_DOMAIN"], []),
    );
    assert.equal(r.code, 2);
    assert.match(
      r.report,
      /Cloudflare に秘密の値として残っている.*: AXIOM_DOMAIN。.*secret delete/u,
    );
  });

  it("Cloudflare にだけある秘密の値は、表の種類に合う移し先を出す", () => {
    const r = checkValues(
      bindings([
        ...required.map((n): [string, string] => ["secret_text", n]),
        ["secret_text", "AXIOM_DOMAIN"],
        ["secret_text", "AXIOM_TOKEN"],
      ]),
      names([], []),
    );
    assert.equal(r.code, 0);
    assert.match(
      r.report,
      /AXIOM_DOMAIN → WORKER_VAR_AXIOM_DOMAIN・AXIOM_TOKEN → WORKER_SECRET_AXIOM_TOKEN/u,
    );
  });

  it("表に無い名前は、止めずに出す", () => {
    const r = checkValues(
      bindings([
        ["plain_text", "OLD_SETTING"],
        ["secret_text", "OLD_KEY"],
      ]),
      names([], required),
    );
    assert.equal(r.code, 0);
    assert.match(r.report, /表に無い変数（もう読まない。配ると消える）: OLD_SETTING/u);
    assert.match(r.report, /表に無い秘密の値.*: OLD_KEY/u);
  });

  it("GitHub に書く資格が、App の 2 つも個人のトークンも無ければ 2。App の 2 つで足りる", () => {
    const base = required.filter((n) => n !== "GITHUB_WRITE_TOKEN");
    const lacks = checkValues(bindings([]), names(["GITHUB_APP_ID"], base));
    assert.equal(lacks.code, 2);
    assert.match(lacks.report, /GITHUB_APP_ID・GITHUB_APP_PRIVATE_KEY か GITHUB_WRITE_TOKEN/u);
    const app = names(["GITHUB_APP_ID"], [...base, "GITHUB_APP_PRIVATE_KEY"]);
    assert.equal(checkValues(bindings([]), app).code, 0);
  });

  it("読めない JSON は 1", () => {
    assert.equal(checkValues("not json", names([], [])).code, 1);
    assert.equal(checkValues("[]", "{}").code, 1);
    assert.equal(checkValues('[{"name":"A"}]', names([], [])).code, 1);
    assert.equal(checkValues("[]", JSON.stringify({ vars: [], secrets: [] })).code, 1);
  });
});

describe("placeList（まとめに出す置き場の一覧）", () => {
  const none = { vars: [], secrets: [], fromSecrets: [], fromVariables: [], requiredVars: [] };
  const rows = (text: string): string[] => text.split("\n").filter((l) => l.startsWith("| `"));
  const rowOf = (text: string, name: string): string =>
    rows(text).find((l) => l.startsWith(`| \`${name}\` |`)) ?? "";

  it("表の行がすべて 1 度ずつ出る。人ごとの行は ROUTINE_FIRE_PORTS_BY_LOGIN の 1 行", () => {
    const shown = rows(placeList([], none)).map((l) => /^\| `([^`]+)`/u.exec(l)?.[1] ?? "");
    const expected = ENV_NAMES.map((r) =>
      r.prefix
        ? "ROUTINE_FIRE_PORTS_BY_LOGIN"
        : DEPLOY_SET_VARS.has(r.name)
          ? r.name
          : `${r.kind === "secret" ? "WORKER_SECRET_" : "WORKER_VAR_"}${r.name}`,
    );
    assert.deepEqual([...shown].sort(byCodeUnit), [...expected].sort(byCodeUnit));
  });

  it("表では任意でも配りが要る変数は「必ず（配りが要る）」と出し、どこにも無くてもたたまない", () => {
    const text = placeList([], { ...none, requiredVars: ["DIRECTOR_MODE", "GITHUB_REPOSITORY"] });
    const [open = "", folded = ""] = text.split("<details>");
    assert.equal(
      rowOf(open, "WORKER_VAR_DIRECTOR_MODE"),
      "| `WORKER_VAR_DIRECTOR_MODE` | Variables（Secrets でも通る） | 変数 | 必ず（配りが要る） | 無い |",
    );
    assert.match(rowOf(open, "WORKER_VAR_GITHUB_REPOSITORY"), /\| 必ず（配りが要る） \| 無い \|$/u);
    assert.equal(rowOf(folded, "WORKER_VAR_DIRECTOR_MODE"), "");
    assert.match(rowOf(folded, "WORKER_VAR_ROUTINE_FIRE_BETA"), /\| 任意 \| 無い \|$/u);
  });

  it("名前と置き場がひと目で分かる（hidden の WORKER_VAR_ は Secrets。ほかは Secrets でも通る）", () => {
    const text = placeList([], none);
    assert.equal(
      rowOf(text, "WORKER_SECRET_SIGNAL_KEY"),
      "| `WORKER_SECRET_SIGNAL_KEY` | Secrets | 秘密の値 | 必ず | 無い |",
    );
    assert.equal(
      rowOf(text, "WORKER_VAR_SLACK_USERS"),
      "| `WORKER_VAR_SLACK_USERS` | Secrets | 変数 | 任意 | 無い |",
    );
    assert.equal(
      rowOf(text, "WORKER_VAR_WIP_LIMIT_TOTAL"),
      "| `WORKER_VAR_WIP_LIMIT_TOTAL` | Variables（Secrets でも通る） | 変数 | 任意 | 無い |",
    );
    assert.equal(
      rowOf(text, "GIT_SHA"),
      "| `GIT_SHA` | 置かない（配りが入れる） | 変数 | 任意 | 無い |",
    );
    assert.equal(
      rowOf(text, "ROUTINE_FIRE_PORTS_BY_LOGIN"),
      "| `ROUTINE_FIRE_PORTS_BY_LOGIN` | Secrets | 秘密の値 | 任意 | 無い |",
    );
  });

  it("今どこにあるかを出し、必ず要るもの・どこかにあるものを先に、ほかはたたむ", () => {
    const text = placeList(
      [
        { name: "FIRE_LIMIT", type: "plain_text" },
        { name: "DIRECTOR_MODE", type: "plain_text" },
        { name: "ROUTINE_FIRE_PORTS_example-user", type: "secret_text" },
      ],
      { ...none, fromSecrets: ["SLACK_USERS"], fromVariables: ["DIRECTOR_MODE"] },
    );
    assert.match(
      rowOf(text, "WORKER_VAR_DIRECTOR_MODE"),
      /\| GitHub の Variables・Cloudflare \|$/u,
    );
    assert.match(rowOf(text, "WORKER_VAR_SLACK_USERS"), /\| GitHub の Secrets \|$/u);
    assert.match(rowOf(text, "WORKER_VAR_FIRE_LIMIT"), /\| Cloudflare \|$/u);
    assert.match(rowOf(text, "ROUTINE_FIRE_PORTS_BY_LOGIN"), /\| Cloudflare \|$/u);
    assert.match(rowOf(text, "WORKER_SECRET_ROUTINE_FIRE_PORTS_DEFAULT"), /\| 無い \|$/u);
    const [open = "", folded = ""] = text.split("<details>");
    for (const name of [
      "WORKER_SECRET_SIGNAL_KEY",
      "WORKER_VAR_DIRECTOR_MODE",
      "WORKER_VAR_SLACK_USERS",
      "WORKER_VAR_FIRE_LIMIT",
      "ROUTINE_FIRE_PORTS_BY_LOGIN",
    ])
      assert.notEqual(rowOf(open, name), "", name);
    assert.notEqual(rowOf(folded, "WORKER_VAR_WIP_LIMIT_TOTAL"), "");
    assert.equal(rowOf(folded, "WORKER_SECRET_SIGNAL_KEY"), "");
    assert.ok(!text.includes("example-user"), "ログイン名を出さない");
  });

  it("3 つともにある名前は、GitHub の Secrets・GitHub の Variables・Cloudflare の順で出す", () => {
    const text = placeList([{ name: "DIRECTOR_MODE", type: "plain_text" }], {
      ...none,
      fromSecrets: ["DIRECTOR_MODE"],
      fromVariables: ["DIRECTOR_MODE"],
    });
    assert.match(
      rowOf(text, "WORKER_VAR_DIRECTOR_MODE"),
      /\| GitHub の Secrets・GitHub の Variables・Cloudflare \|$/u,
    );
  });

  it("配りの設定から作った名前で、値とログイン名を出さない", () => {
    const base = parseJsonc(
      readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"),
    ) as WranglerConfig;
    const { values, variables, errors } = valuesOf({
      GH_SECRETS: JSON.stringify({
        CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        WORKER_NAME: "example-worker",
        D1_DATABASE_NAME: "example-db",
        D1_DATABASE_ID: "12345678-90ab-cdef-1234-567890abcdef",
        QUEUE_PREFIX: "example-worker",
        WORKER_VAR_WORKER_PUBLIC_URL: "https://worker.example.test",
        WORKER_SECRET_SIGNAL_KEY: "signal-secret-value",
        ROUTINE_FIRE_PORTS_BY_LOGIN: JSON.stringify({ "octo-user": [] }),
      }),
      GH_VARS: JSON.stringify({
        WORKER_VAR_DIRECTOR_MODE: "shadow",
        WORKER_VAR_GITHUB_REPOSITORY: "octo-owner/octo-repo",
      }),
    });
    assert.deepEqual(errors, []);
    const r = renderConfig(base, values, variables);
    assert.ok(r.ok);
    const text = placeList([], r.names);
    assert.match(rowOf(text, "WORKER_SECRET_SIGNAL_KEY"), /\| GitHub の Secrets \|$/u);
    assert.match(rowOf(text, "WORKER_VAR_GITHUB_REPOSITORY"), /\| GitHub の Variables \|$/u);
    assert.match(rowOf(text, "ROUTINE_FIRE_PORTS_BY_LOGIN"), /\| GitHub の Secrets \|$/u);
    for (const v of [
      "example.test",
      "octo",
      "OCTO",
      "signal-secret-value",
      "shadow",
      "0123456789ab",
    ])
      assert.ok(!text.includes(v), v);
  });
});
