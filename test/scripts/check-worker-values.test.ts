/**
 * 配りの前の、置き場の突き合わせの報告（scripts/check-worker-values.ts）。名前はすべて表のものか作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkValues } from "../../scripts/check-worker-values.ts";
import { ENV_NAMES } from "../../src/core/env-names.ts";

const required = ENV_NAMES.filter((r) => r.kind === "secret" && r.need === "required").map(
  (r) => r.name,
);
const bindings = (rows: readonly [string, string][]): string =>
  JSON.stringify(rows.map(([type, name]) => ({ name, type })));
const names = (vars: readonly string[], secrets: readonly string[]): string =>
  JSON.stringify({ vars, secrets });

describe("checkValues", () => {
  it("全部 GitHub から配るなら 0。置き場が GitHub だけと出す", () => {
    const r = checkValues(bindings([]), names(["DIRECTOR_MODE", "GIT_SHA"], required));
    assert.equal(r.code, 0);
    assert.match(r.report, /変数 2 個・秘密の値 6 個/);
    assert.match(r.report, /置き場: GitHub の環境だけ/);
  });

  it("Cloudflare にだけある変数があれば 2。移す先の名前と置き場を、表で出す", () => {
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
    assert.match(r.report, /WIP_LIMIT_TOTAL → Variables の WORKER_ENV_WIP_LIMIT_TOTAL/);
    assert.match(r.report, /SLACK_BOT_TOKEN → Secrets の WORKER_ENV_SLACK_BOT_TOKEN/);
    assert.match(r.report, /SLACK_USERS → Secrets の WORKER_ENV_SLACK_USERS/);
    assert.match(r.report, /SLACK_DIGEST_CHANNEL → Secrets の WORKER_ENV_SLACK_DIGEST_CHANNEL/);
  });

  it("必ず要る秘密の値がどこにも無ければ 2", () => {
    const r = checkValues(bindings([]), names([], []));
    assert.equal(r.code, 2);
    assert.match(
      r.report,
      /GitHub の環境にも Cloudflare にも無いもの（止める）: .*SIGNAL_KEY.*。環境の Secrets に WORKER_ENV_<名前> として置く/,
    );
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
    assert.match(r.report, /Cloudflare にだけある秘密の値（止めない）/);
    assert.match(r.report, /ROUTINE_FIRE_PORTS_<…>/);
    assert.match(r.report, /ROUTINE_FIRE_PORTS_<…> → Secrets の ROUTINE_FIRE_PORTS_BY_LOGIN/);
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
      /Cloudflare に秘密の値として残っている.*: AXIOM_DOMAIN。.*secret delete/,
    );
  });

  it("Cloudflare にだけある秘密の値は、表に合う移し先を出す", () => {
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
      /AXIOM_DOMAIN → Variables の WORKER_ENV_AXIOM_DOMAIN・AXIOM_TOKEN → Secrets の WORKER_ENV_AXIOM_TOKEN/,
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
    assert.match(r.report, /表に無い変数（もう読まない。配ると消える）: OLD_SETTING/);
    assert.match(r.report, /表に無い秘密の値.*: OLD_KEY/);
  });

  it("読めない JSON は 1", () => {
    assert.equal(checkValues("not json", names([], [])).code, 1);
    assert.equal(checkValues("[]", "{}").code, 1);
    assert.equal(checkValues('[{"name":"A"}]', names([], [])).code, 1);
  });
});
