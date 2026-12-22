import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { buildSignal, run } from "../../.claude/hooks/notify.mjs";
import { promiseOf } from "../../src/flow/core/promise.ts";

const HOOK = join(import.meta.dirname, "..", "..", ".claude", "hooks", "notify.mjs");
const KEY = "test-key-not-real";
const newDir = () => mkdtempSync(join(tmpdir(), "notify-test-"));
const env = { FACTORY_SIGNAL_URL: "http://example.invalid", FACTORY_SIGNAL_KEY: KEY };

type Call = { url: string; init: { headers: Record<string, string>; body: string } };
const recorder = () => {
  const calls: Call[] = [];
  const send = (url: string, init: Call["init"]) =>
    promiseOf(() => {
      calls.push({ url, init });
      return { ok: true };
    });
  return { calls, send };
};

const post = (extra = {}) => ({
  hook_event_name: "PostToolUse",
  session_id: "s1",
  tool_name: "Bash",
  tool_input: { command: "echo SECRET-COMMAND" },
  tool_response: { stdout: "SECRET-OUTPUT" },
  transcript_path: "/x/y.jsonl",
  cwd: "/x",
  ...extra,
});

function runHook(input: unknown, hookEnv: Record<string, string>) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [HOOK], {
      env: {
        ...process.env,
        FACTORY_SIGNAL_URL: "",
        FACTORY_SIGNAL_KEY: "",
        TMPDIR: newDir(),
        ...hookEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(JSON.stringify(input));
  });
}

describe("知らせのフック（送り先が無いときは何もしない）", () => {
  it("送り先か鍵が無ければ、通信せずに終える", async () => {
    for (const e of [{}, { FACTORY_SIGNAL_URL: "http://x" }, { FACTORY_SIGNAL_KEY: KEY }]) {
      const { calls, send } = recorder();
      assert.equal(await run(post(), { env: e, send, stateDir: newDir() }), "skipped");
      assert.equal(calls.length, 0);
    }
  });

  it("プロセスとして動かしても、送り先が無ければ何も出さず 0 で終える（Stop を含む）", async () => {
    for (const hook of ["PostToolUse", "Stop", "SessionEnd", "Notification"]) {
      const r = await runHook({ hook_event_name: hook, session_id: "s1" }, {});
      assert.deepEqual(r, { code: 0, out: "", err: "" }, hook);
    }
  });
});

describe("知らせの中身", () => {
  it("入れてよい項目だけが入る（コマンド・出力・パスは入らない）", async () => {
    const { calls, send } = recorder();
    const e = { ...env, FACTORY_ISSUE: "670", FACTORY_ROUND: "2" };
    assert.equal(await run(post(), { env: e, send, stateDir: newDir(), now: () => 1_000 }), "sent");
    const [call] = calls;
    assert.equal(call.url, "http://example.invalid/signal");
    assert.equal(call.init.headers["x-factory-signal-key"], KEY);
    assert.equal(
      call.init.headers.authorization,
      undefined,
      "Authorization は使わない（プロキシが差し込むため）",
    );
    const body = JSON.parse(call.init.body);
    assert.deepEqual(body, {
      kind: "alive",
      session_id: "s1",
      hook: "PostToolUse",
      tool: "Bash",
      at: new Date(1_000).toISOString(),
      issue: 670,
      round: 2,
    });
    assert.ok(!call.init.body.includes("SECRET"));
    assert.ok(!call.init.body.includes(KEY));
  });

  it("フックの名前から種類が決まり、Issue・回が無ければ入れない", () => {
    const kinds = Object.entries({
      PostToolUse: "alive",
      Notification: "waiting",
      PermissionDenied: "denied",
      Stop: "stop",
      SessionEnd: "end",
    });
    for (const [hook, kind] of kinds) {
      const s = buildSignal({ hook_event_name: hook, session_id: "s1" }, {});
      assert.equal(s.kind, kind);
      assert.equal("issue" in s, false);
      assert.equal("round" in s, false);
    }
    assert.equal(buildSignal({ hook_event_name: "PreToolUse", session_id: "s1" }, {}), null);
    assert.equal(buildSignal({ hook_event_name: "Stop" }, {}), null);
    const bad = buildSignal({ hook_event_name: "Stop", session_id: "s" }, { FACTORY_ISSUE: "abc" });
    assert.equal("issue" in bad, false);
  });
});

describe("送り先", () => {
  const claimed = (done: string) => () => ({
    claimed: true,
    issue: 7,
    run: 2,
    token: "test-run-token-not-real",
    done_url: done,
  });

  it("環境の URL に頭が無く、取れた /claim の答えの done_url が頭付きなら、頭付きの /signal に送る", async () => {
    const { calls, send } = recorder();
    const claim = claimed("http://example.invalid/r/acme/app/done");
    const origin = () => "acme/app";
    assert.equal(await run(post(), { env, send, stateDir: newDir(), claim, origin }), "sent");
    assert.equal(calls[0].url, "http://example.invalid/r/acme/app/signal");
  });

  it("/claim の答えが無い・done_url がよその送り先なら、環境の URL に送る", async () => {
    for (const claim of [() => null, claimed("http://evil.invalid/r/acme/app/done")]) {
      const { calls, send } = recorder();
      const origin = () => "acme/app";
      assert.equal(await run(post(), { env, send, stateDir: newDir(), claim, origin }), "sent");
      assert.equal(calls[0].url, "http://example.invalid/signal");
    }
  });
});

describe("間引き", () => {
  it("alive は前に送ってから 60 秒たつまで送らない。ほかの種類は間引かない", async () => {
    const { calls, send } = recorder();
    const stateDir = newDir();
    const go = (input: unknown, t: number) => run(input, { env, send, stateDir, now: () => t });
    assert.equal(await go(post(), 0), "sent");
    assert.equal(await go(post(), 59_999), "throttled");
    assert.equal(await go(post(), 60_000), "sent");
    assert.equal(await go(post({ session_id: "s2" }), 60_001), "sent");
    assert.equal(await go({ hook_event_name: "Stop", session_id: "s1" }, 60_002), "sent");
    assert.equal(await go({ hook_event_name: "Stop", session_id: "s1" }, 60_003), "sent");
    assert.equal(calls.length, 5);
  });

  it("送れなかった alive も、次の 60 秒は間引く（遅い受け口で道具のたびに待たないため）", async () => {
    const stateDir = newDir();
    const send = () => Promise.reject(new Error("down"));
    assert.equal(await run(post(), { env, send, stateDir, now: () => 0 }), "failed");
    assert.equal(await run(post(), { env, send, stateDir, now: () => 1_000 }), "throttled");
  });
});

describe("失敗してもセッションを止めない", () => {
  it("送る関数が投げても、受け口が誤りを返しても、throw しない", async () => {
    const boom = () => Promise.reject(new Error("x"));
    assert.equal(await run(post(), { env, send: boom, stateDir: newDir() }), "failed");
    const bad = () => Promise.resolve({ ok: false, status: 500 });
    assert.equal(await run(post(), { env, send: bad, stateDir: newDir() }), "failed");
  });

  it("受け口が返事をしなくても、3 秒で諦めて 0 で終える（何も出さない）", async () => {
    const server = createServer((_req: IncomingMessage) => {});
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    const started = Date.now();
    const r = await runHook(post(), {
      FACTORY_SIGNAL_URL: `http://127.0.0.1:${port}`,
      FACTORY_SIGNAL_KEY: KEY,
    });
    const elapsed = Date.now() - started;
    server.closeAllConnections();
    server.close();
    assert.deepEqual(r, { code: 0, out: "", err: "" });
    assert.ok(elapsed >= 2_500 && elapsed < 6_000, `elapsed=${elapsed}`);
  });

  it("手元の HTTP サーバーへ、鍵はヘッダで・JSON は本文で届く", async () => {
    const got = await new Promise<{ path?: string | undefined; auth?: string; body: string }>(
      (resolve) => {
        const server = createServer((req, res) => {
          let body = "";
          req.on("data", (d) => (body += d));
          req.on("end", () => {
            res.end("ok");
            server.close();
            resolve({ path: req.url, auth: req.headers["x-factory-signal-key"] as string, body });
          });
        });
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address() as { port: number };
          void runHook(
            { hook_event_name: "Stop", session_id: "s9" },
            { FACTORY_SIGNAL_URL: `http://127.0.0.1:${port}/`, FACTORY_SIGNAL_KEY: KEY },
          );
        });
      },
    );
    assert.equal(got.path, "/signal");
    assert.equal(got.auth, KEY);
    assert.equal(JSON.parse(got.body).kind, "stop");
    assert.ok(!got.body.includes(KEY));
  });
});

describe("登録", () => {
  it("settings.json の 4 つのフックが notify.mjs を動かし、待ちは送りの諦め（3 秒）より長く短い", () => {
    const settings = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "..", ".claude", "settings.json"), "utf8"),
    );
    for (const hook of ["PostToolUse", "Notification", "Stop", "SessionEnd"]) {
      const entries = (settings.hooks[hook] ?? []).flatMap((g: { hooks: unknown[] }) => g.hooks);
      const notify = entries.filter(
        (h: { command: string }) =>
          h.command === 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/notify.mjs"',
      );
      assert.equal(notify.length, 1, hook);
      assert.equal(notify[0].type, "command", hook);
      assert.ok(notify[0].timeout > 3 && notify[0].timeout <= 10, hook);
    }
  });
});
