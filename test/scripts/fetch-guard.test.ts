import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const GUARD = new URL("../support/fetch-guard.mjs", import.meta.url).href;
const OWNER_GUARD = fileURLToPath(new URL("../../.claude/hooks/owner-guard.mjs", import.meta.url));
const PUSH = JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" } });
const SECRET = randomUUID();

/** フックと同じく、通信の失敗を飲み込む */
const HOOK = `
await fetch(process.argv[2] ?? process.env.FACTORY_WORKER_URL + "/owner?key=${SECRET}", {
  headers: { "x-key": String(process.env.FACTORY_CLAIM_KEY) },
}).catch(() => {});
`;

/** 子のプロセスでフックを動かすだけの、通るテスト */
const sample = (argv: string[], when: string) => `
import { spawnSync } from "node:child_process";
import { after, it } from "node:test";
it("空", () => {});
${when}(() => {
  const { status } = spawnSync(process.execPath, ${JSON.stringify(argv)}, {
    input: ${JSON.stringify(PUSH)},
  });
  if (status !== 0) throw new Error("hook");
});
`;

let worker = "";
let hits = 0;
const server = createServer((_, response) => {
  hits += 1;
  response.end("{}");
});

/** 見張りを読む新しい `node --test`。報告は CI と同じ dot（このテストを流している見張りの値は渡さない） */
function run(env: Record<string, string>, argv = ["hook.mjs"], when = "it") {
  const dir = mkdtempSync(join(tmpdir(), "fetch-guard-test-"));
  writeFileSync(join(dir, "hook.mjs"), HOOK);
  writeFileSync(join(dir, "sample.test.mjs"), sample(argv, when));
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", GUARD, "--test", "--test-reporter=dot", "sample.test.mjs"],
      {
        cwd: dir,
        env: { PATH: process.env["PATH"], ...env },
      },
    );
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (c) => (out += c));
    child.on("close", (code) => resolve({ code, out }));
  });
}

describe("node:test の見張り（fetch-guard）", () => {
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    worker = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  it("子のプロセスが漏らすと、テストが通っても落とし、宛先と動いていたファイルを出す", async () => {
    // 2 つめは、FACTORY_ の値が無い CI
    for (const env of [{ FACTORY_WORKER_URL: worker, FACTORY_CLAIM_KEY: SECRET }, {}]) {
      hits = 0;
      const { code, out } = await run(env);
      assert.equal(code, 1);
      assert.match(out, /http:\/\/factory\.invalid ← .*sample\.test\.mjs → .*hook\.mjs/u);
      assert.ok(!out.includes(SECRET));
      assert.equal(hits, 0);
    }
  });

  it("テストが全部終わった後の片付けで漏らしても落とす", async () => {
    const { code } = await run({}, ["hook.mjs"], "after");
    assert.equal(code, 1);
  });

  it("FACTORY_ の値もセッションの ID も無い環境でも、本物の owner-guard の漏れで落とす", async () => {
    const { code, out } = await run({}, [OWNER_GUARD]);
    assert.equal(code, 1);
    assert.match(out, /http:\/\/factory\.invalid ← /u);
  });

  it("手元の受け口への問い合わせだけなら通る", async () => {
    hits = 0;
    const { code, out } = await run({}, ["hook.mjs", `${worker}/owner`]);
    assert.deepEqual([code, hits], [0, 1], out);
  });
});
