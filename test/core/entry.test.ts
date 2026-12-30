/**
 * Routine に貼る指示文（docs/routine/prompt.md）が手順を取るコマンドと、取った手順（docs/routine/entry.md）が回を取るコマンド
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { parseClaimInput } from "../../src/dispatch/core/run.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const entry = read("docs/routine/entry.md");
const fetchScript = /```bash\n([\s\S]*?)```/u.exec(read("docs/routine/prompt.md"))?.[1] ?? "";
const claimScript = /\*\*回を取る。\*\*[\s\S]*?```bash\n([\s\S]*?)```/u.exec(entry)?.[1] ?? "";

const LAUNCH_URL = "https://other.example/r/owner/name/claim";
const TOKEN = "A".repeat(43);

/**
 * curl を、引数を残して answer を `-o` の先に書く偽物に替えて流す（null は失敗。本物と同じく何も書かない）。
 * 手順の `/tmp` は、ほかのセッションのファイルに触らないよう、試験の置き場に替える
 */
function run(
  script: string,
  {
    answer,
    stale,
    ...env
  }: { answer: string | null; stale?: string } & Record<string, string | null>,
): { args: string[]; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "entry-"));
  try {
    writeFileSync(join(dir, "answer"), answer ?? "");
    if (stale !== undefined) writeFileSync(join(dir, "entry.md"), stale);
    const curl = `#!/bin/bash
printf '%s\\n' "$@" > "${dir}/args"
[[ "$*" == *" https://"* ]] || exit 3
${answer === null ? "exit 22" : ""}
while [ "$1" != "-o" ]; do shift; done
cat "${dir}/answer" > "$2"
`;
    writeFileSync(join(dir, "curl"), curl, { mode: 0o755 });
    const result = spawnSync("bash", ["-c", script.replaceAll("/tmp/", `${dir}/`)], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env["PATH"]}`, ...env } as NodeJS.ProcessEnv,
    });
    const args = join(dir, "args");
    return {
      args: existsSync(args) ? readFileSync(args, "utf8").split("\n") : [],
      stdout: result.stdout,
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

describe("貼る指示文が、手順を取るコマンド", () => {
  it("環境の URL の頭の有無によらず、同じ口に聞いて、手順をそのまま出す。起動の文の URL には送らない", () => {
    for (const url of ["https://mine.example", "https://mine.example/r/owner/mine"]) {
      const { args, stdout } = run(fetchScript, {
        answer: entry,
        FACTORY_WORKER_URL: url,
        CLAIM_URL: LAUNCH_URL,
      });
      assert.deepEqual(
        args.filter((arg) => arg.includes("://")),
        ["https://mine.example/entry/1"],
      );
      assert.equal(stdout, entry);
    }
  });

  it("URL が無い・失敗・1 行めが違うときは、前に取った手順が残っていても、何も出さない", () => {
    const worker = { FACTORY_WORKER_URL: "https://mine.example", stale: entry };
    assert.equal(run(fetchScript, { answer: entry, stale: entry }).stdout, "", "URL が無い");
    assert.equal(run(fetchScript, { ...worker, answer: null }).stdout, "", "失敗");
    for (const answer of [
      "",
      "<html></html>\n",
      entry.replace("factory-entry:1", "factory-entry:2"),
      `\n${entry}`,
    ]) {
      assert.equal(run(fetchScript, { ...worker, answer }).stdout, "", answer.slice(0, 30));
    }
  });

  it("https でない URL には、curl が送らない", () => {
    assert.match(fetchScript, /^\s*curl [^\n]*--proto '=https'/u);
  });
});

describe("取った手順が、回を取るコマンド", () => {
  it("渡された claim_url に、札と、受け口が読める本文（貼った指示文の版を含む）を送る", () => {
    const { args, stdout } = run(claimScript, {
      answer: '{"claimed":true,"action":"work","job":"implement","token":"secret"}',
      ISSUE: "7",
      RUN: "2",
      CLAIM_TOKEN: TOKEN,
      CLAIM_URL: LAUNCH_URL,
      CLAUDE_CODE_SESSION_ID: "session-a",
    });
    assert.deepEqual(
      args.filter((arg) => arg.includes("://")),
      [LAUNCH_URL],
    );
    assert.ok(args.includes(`X-Factory-Claim-Token: ${TOKEN}`));
    const body = args[args.indexOf("-d") + 1] ?? "";
    assert.deepEqual(parseClaimInput(JSON.parse(body)), {
      issue: 7,
      run: 2,
      sessionId: "session-a",
      paste: 1,
    });
    assert.doesNotMatch(stdout, /secret/u);
  });
});
