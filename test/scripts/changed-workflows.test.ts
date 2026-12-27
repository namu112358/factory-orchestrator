import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { prepare, touchesWorkflows } from "../../scripts/changed-workflows.ts";

describe("ワークフローを変えたときだけ zizmor を流す", () => {
  let dir = "";
  let requirements = "";
  let calls: string[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "zizmor-"));
    requirements = join(dir, "requirements.txt");
    writeFileSync(requirements, "zizmor==1.0.0");
    calls = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** 本物の python の代わりに、道具のファイルを置く */
  const runner =
    (statuses: number[] = []) =>
    (command: string, args: readonly string[]) => {
      calls.push(command);
      const venv = args[2];
      if (args[1] === "venv" && venv !== undefined) {
        mkdirSync(join(venv, "bin"), { recursive: true });
        if (statuses.length === 0) writeFileSync(join(venv, "bin", "zizmor"), "");
      }
      return { status: statuses.shift() ?? 0 };
    };

  it(".github の下を変えたときだけ流す", () => {
    assert.equal(touchesWorkflows(["src/a.ts", ".github/workflows/ci.yml"]), true);
    assert.equal(touchesWorkflows(["src/a.ts", "README.md"]), false);
    assert.equal(touchesWorkflows([]), false);
  });

  it("同じ版は 1 度だけ入れ、版が変わったら入れ直す", () => {
    const run = runner();
    const tool = prepare(requirements, { dir, run });
    assert.ok(tool !== undefined && existsSync(tool));
    assert.equal(prepare(requirements, { dir, run }), tool);
    assert.equal(calls.length, 2);
    writeFileSync(requirements, "zizmor==2.0.0");
    assert.notEqual(prepare(requirements, { dir, run }), tool);
  });

  it("入れられなければ undefined にし、作りかけを残さない", () => {
    assert.equal(prepare(requirements, { dir, run: runner([0, 1]) }), undefined);
    assert.equal(prepare(requirements, { dir, run: runner([0, 1]) }), undefined);
    assert.equal(calls.length, 4);
  });
});
