/**
 * 配りの前に、Worker に必ず要る秘密の値がそろっているかを確かめる道具（Issue #350。scripts/check-worker-secrets.ts）。
 * 名前と値はすべて作り物。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { checkSecrets, OPTIONAL_NOTE } from "../../scripts/check-worker-secrets.ts";
import { ENV_NAMES } from "../../src/core/env-names.ts";

const required = ENV_NAMES.filter(
  (r) => r.kind === "secret" && r.need === "required" && !r.prefix,
).map((r) => r.name);
const optional = ENV_NAMES.filter(
  (r) => r.kind === "secret" && r.need === "optional" && !r.prefix,
).map((r) => r.name);

/** wrangler secret list --format json の答えの形。値の項目（text）は wrangler は返さないが、入っていても出さないことを確かめるために足す */
const FAKE_VALUE = "fake-secret-value-0123456789";
const listOf = (names: readonly string[]): string =>
  JSON.stringify(names.map((name) => ({ name, type: "secret_text", text: FAKE_VALUE })));

describe("checkSecrets", () => {
  it("必ず要るものがそろえば 0。機能を使うときだけ要るものもそろえば、そう書く", () => {
    const r = checkSecrets(listOf([...required, ...optional]));
    assert.equal(r.code, 0);
    assert.match(r.report, /必ず要る秘密の値: そろっている（6 個）/);
    assert.match(r.report, /機能を使うときだけ要る秘密の値: すべてある/);
    assert.ok(!r.report.includes(OPTIONAL_NOTE));
  });

  it("機能を使うときだけ要るものが欠けていても 0（名前を出すだけで止めない）", () => {
    const r = checkSecrets(listOf(required));
    assert.equal(r.code, 0);
    assert.match(
      r.report,
      /機能を使うときだけ要る秘密の値で、Worker に無いもの（止めない）: .*GITHUB_READ_TOKEN/,
    );
    // ダッシュボードの変数（平文）として置いた名前は wrangler secret list に出ないので、確かめ方を添える
    assert.ok(r.report.includes(OPTIONAL_NOTE));
    assert.match(OPTIONAL_NOTE, /GET \/state の missingEnv/);
  });

  it("必ず要るものが欠けていれば 2。欠けた名前を名前の順で出す", () => {
    const r = checkSecrets(
      listOf(
        [...required, ...optional].filter((n) => n !== "SIGNAL_KEY" && n !== "ROUTINE_CLAIM_KEY"),
      ),
    );
    assert.equal(r.code, 2);
    assert.match(
      r.report,
      /必ず要る秘密の値で、Worker に無いもの: ROUTINE_CLAIM_KEY・SIGNAL_KEY$/m,
    );
  });

  it("秘密の値が 1 つも無ければ 2（必ず要るものが全部出る）", () => {
    const r = checkSecrets("[]");
    assert.equal(r.code, 2);
    for (const name of required) assert.ok(r.report.includes(name), name);
  });

  it("答えを読めなければ 1", () => {
    for (const text of ["", "error: Worker not found", '{"name":"SIGNAL_KEY"}']) {
      assert.equal(checkSecrets(text).code, 1, text);
    }
  });

  it("出すのは表にある名前だけで、答えのほかの項目（値など）と、表に無い名前は出さない", () => {
    for (const names of [[...required, ...optional, "EXTRA_SECRET_NAME"], ["EXTRA_SECRET_NAME"]]) {
      const r = checkSecrets(listOf(names));
      assert.ok(!r.report.includes(FAKE_VALUE));
      assert.ok(!r.report.includes("secret_text"));
      assert.ok(!r.report.includes("EXTRA_SECRET_NAME"));
    }
  });
});

describe("道具として流す（終わりの値）", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-worker-secrets-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../../scripts/check-worker-secrets.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, ...args], {
      encoding: "utf8",
    });
  const file = (name: string, text: string): string => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };

  it("そろえば 0・欠ければ 2・読めなければ 1。値は出力に出ない", () => {
    const ok = run(file("ok.json", listOf(required)));
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(!ok.stdout.includes(FAKE_VALUE));
    const lacking = run(file("lacking.json", listOf(required.filter((n) => n !== "SIGNAL_KEY"))));
    assert.equal(lacking.status, 2, lacking.stderr);
    assert.match(lacking.stdout, /Worker に無いもの: SIGNAL_KEY$/m);
    assert.equal(run(file("broken.json", "not json")).status, 1);
  });

  it("引数が違えば 1", () => {
    assert.equal(run().status, 1);
    assert.equal(run("--apply").status, 1);
  });
});
