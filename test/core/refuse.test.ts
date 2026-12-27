/**
 * 起動の口の宛先が合わないときに、指示文（docs/routine/prompt.md）が送るもの
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { claimTarget, parseRefuseInput } from "../../src/dispatch/core/refuse.ts";

const prompt = readFileSync(new URL("../../docs/routine/prompt.md", import.meta.url), "utf8");
const script = /\*\*宛先が違うとき。\*\*[\s\S]*?```bash\n([\s\S]*?)```/u.exec(prompt)?.[1] ?? "";

const TOKEN = "A".repeat(43);
const CLAIM_URL = "https://other.example/r/owner/name/claim";

/** curl を、引数と本文をファイルに残すだけの偽物に替えて流す */
function send(workerUrl: string): { args: string; body: string } {
  const dir = mkdtempSync(join(tmpdir(), "refuse-"));
  try {
    const curl = `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > "${dir}/body"\n`;
    writeFileSync(join(dir, "curl"), curl, { mode: 0o755 });
    execFileSync("bash", ["-c", script], {
      env: {
        PATH: `${dir}:${process.env["PATH"]}`,
        FACTORY_WORKER_URL: workerUrl,
        FACTORY_CLAIM_KEY: "shared-key",
        ISSUE: "7",
        RUN: "2",
        CLAIM_TOKEN: TOKEN,
        CLAIM_URL,
      },
    });
    return {
      args: readFileSync(join(dir, "args"), "utf8"),
      body: readFileSync(join(dir, "body"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

describe("宛先違いの知らせ", () => {
  it("環境の Worker にだけ送り、鍵も生の札も入れない", () => {
    for (const url of ["https://mine.example", "https://mine.example/r/owner/mine"]) {
      const { args, body } = send(url);
      assert.match(args, /^https:\/\/mine\.example\/refuse$/mu);
      assert.doesNotMatch(args, /other\.example/u);
      for (const secret of [TOKEN, "shared-key"]) assert.ok(!`${args}${body}`.includes(secret));
      assert.deepEqual(parseRefuseInput(JSON.parse(body)), {
        issue: 7,
        run: 2,
        claimUrl: CLAIM_URL,
        tokenHash: createHash("sha256").update(TOKEN).digest("hex"),
      });
    }
  });

  it("claim_url が、この Worker の `/claim` のときだけ、リポジトリを読む", () => {
    const mine = "https://mine.example";
    assert.deepEqual(claimTarget(`${mine}/claim`, mine), { repository: null });
    assert.deepEqual(claimTarget(`${mine}/r/o/n/claim`, mine), { repository: "o/n" });
    assert.equal(claimTarget(CLAIM_URL, mine), null);
    assert.equal(claimTarget(`${mine}/r/o/n/done`, mine), null);
    assert.equal(claimTarget("http://mine.example/claim", mine), null);
    assert.equal(claimTarget(`${mine}/claim`, ""), null);
  });
});
