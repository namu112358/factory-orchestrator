import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";

import { byCodeUnit } from "../../src/flow/core/order.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const FALLOW = join(ROOT, "node_modules/.bin/fallow");

interface Report {
  findings: { rule_id: string; severity: string; line: number }[];
}

it("文字列をコードとして実行する書き方と、生の HTML の書き込みを、落とす重さで見つける", () => {
  const dir = mkdtempSync(join(tmpdir(), "rule-pack-"));
  try {
    const pack = "rule-packs/no-code-injection.jsonc";
    assert.ok(
      readFileSync(join(ROOT, ".fallowrc.json"), "utf8").includes(`"rulePacks": ["${pack}"]`),
    );
    copyFileSync(join(ROOT, pack), join(dir, "pack.jsonc"));
    writeFileSync(join(dir, "package.json"), '{ "name": "sample" }');
    const config = { entry: ["sample.ts"], rulePacks: ["pack.jsonc"] };
    writeFileSync(join(dir, ".fallowrc.json"), JSON.stringify(config));
    writeFileSync(
      join(dir, "sample.ts"),
      [
        "export const a = (s: string) => eval(s);",
        "export const b = (s: string) => new Function(s);",
        'export const c = (e: Element, s: string) => e.insertAdjacentHTML("beforeend", s);',
        "export const d = (s: string) => document.write(s);",
        "export const e = (s: string) => window.eval(s);",
        "export const f = (s: string) => new window.Function(s);",
        "export const g = (s: string) => window.document.writeln(s);",
        "export const ok = (done: () => void) => setTimeout(done, 1);",
      ].join("\n"),
    );
    const args = ["config", "rule-pack", "test", "--format", "json", "--root", dir];
    const { stdout, stderr } = spawnSync(FALLOW, args, { encoding: "utf8" });
    assert.notEqual(stdout, "", stderr);
    const { findings } = JSON.parse(stdout) as Report;
    assert.deepEqual(
      findings.map((f) => `${f.line} ${f.rule_id} ${f.severity}`).toSorted(byCodeUnit),
      [
        "1 no-dynamic-code error",
        "2 no-dynamic-code error",
        "3 no-raw-html error",
        "4 no-raw-html error",
        "5 no-dynamic-code error",
        "6 no-dynamic-code error",
        "7 no-raw-html error",
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
