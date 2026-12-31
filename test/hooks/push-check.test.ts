import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { sendsCommits } from "../../.claude/hooks/owner-guard.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as pushCheck from "../../.claude/hooks/push-check.mjs";

const { CHECKS, decide, NO_DEPS, runScript, TAIL_CHARS } = pushCheck;
const HOOKS = join(import.meta.dirname, "..", "..", ".claude", "hooks");
/** settings.json が呼ぶ起動役 */
const HOOK = join(HOOKS, "push-check.sh");

const bash = (command: string) => ({
  hook_event_name: "PreToolUse",
  session_id: "hook-session-1",
  tool_name: "Bash",
  tool_input: { command, description: "x" },
  tool_use_id: "toolu_test",
});

type Run = { status: number | null; output: string };

/** 偽のスクリプトの実行。results に無いスクリプトは通る */
const fakeRun = (results: Record<string, Run> = {}) => {
  const calls: { script: string; root: string }[] = [];
  const run = (script: string, root: string) => {
    calls.push({ script, root });
    return results[script] ?? { status: 0, output: "" };
  };
  return { calls, run };
};

/** package.json の scripts と node_modules を置いた、仮のプロジェクト */
function fakeProject(scripts: Record<string, string>, withDeps = true) {
  const dir = mkdtempSync(join(tmpdir(), "push-check-test-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
  if (withDeps) mkdirSync(join(dir, "node_modules"));
  return dir;
}

function runHook(input: unknown, root: string, { hook = HOOK, env = {} } = {}) {
  return new Promise<{ code: number | null; err: string }>((resolve) => {
    const child = spawn("/bin/sh", [hook], {
      env: { ...process.env, CLAUDE_PROJECT_DIR: root, ...env },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, err }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

describe("commit を送るコマンドの見分け（sendsCommits）", () => {
  it("git push と、gh stack の push・submit・sync は、commit を送るもの", () => {
    for (const c of [
      "git push",
      "git push -u origin claude/x",
      "cd x && git push",
      "git -C ../repo push origin HEAD",
      "env GIT_TRACE=1 git push",
      "bash -c 'git push origin a'",
      'bash -lc "git push"',
      'sh -ec "git push"',
      'bash -l -c "git push"',
      'bash -c -e "git push"',
      'bash -eo pipefail -c "git push"',
      'bash +x -c "git push"',
      'bash --rcfile x -c "git push"',
      "gh stack push",
      "gh stack submit --auto",
      "gh -R o/r stack sync",
      "gh-stack push",
    ]) {
      assert.equal(sendsCommits(c), true, c);
    }
  });

  it("送らないコマンド・PR だけを作る・変えるコマンド・語が文字列の中にあるだけのものは、含まない", () => {
    for (const c of [
      "git status",
      "git commit -m 'git push する'",
      'echo "git push"',
      'bash --rcfile "git push"',
      'bash --norc "git push"',
      'bash -lc "pnpm test"',
      "gh pr create --draft",
      "gh api -X POST repos/o/r/pulls",
      "gh stack view",
      "gh stack link 1 2",
      "gh-stack merge",
      "",
    ]) {
      assert.equal(sendsCommits(c), false, c);
    }
  });
});

describe("push の前の検査の判定（decide）", () => {
  it("Bash でない道具・commit を送らないコマンドでは、何も流さずに通す", () => {
    const { calls, run } = fakeRun();
    const opts = { root: "/repo", run, exists: () => true };
    assert.deepEqual(decide({ ...bash("git push"), tool_name: "Edit" }, opts), {
      decision: "pass",
    });
    assert.deepEqual(decide(bash("git status && gh pr view"), opts), { decision: "pass" });
    assert.deepEqual(decide(null, opts), { decision: "pass" });
    assert.equal(calls.length, 0);
  });

  it("送るときは、typecheck・format:check・lint・速いテスト・ワークフローの検査の順に、プロジェクトの根で流し、全部通れば通す", () => {
    const { calls, run } = fakeRun();
    const seen: string[] = [];
    const exists = (path: string) => {
      seen.push(path);
      return true;
    };
    assert.deepEqual(decide(bash("git push -u origin a"), { root: "/repo", run, exists }), {
      decision: "pass",
    });
    assert.deepEqual(CHECKS, [
      "typecheck",
      "format:check",
      "lint",
      "test:scripts",
      "lint:workflows",
    ]);
    assert.deepEqual(
      calls,
      CHECKS.map((script: string) => ({ script, root: "/repo" })),
    );
    assert.deepEqual(seen, [join("/repo", "node_modules")]);
  });

  it("落ちた検査で止め、名前と出力を理由にして断る（後の検査は流さない）", () => {
    const { calls, run } = fakeRun({ "format:check": { status: 1, output: "src/a.ts\n" } });
    const result = decide(bash("git push"), { root: "/repo", run, exists: () => true });
    assert.equal(result.decision, "deny");
    assert.match(result.reason, /pnpm run format:check/u);
    assert.match(result.reason, /src\/a\.ts/u);
    assert.deepEqual(
      calls.map((c) => c.script),
      ["typecheck", "format:check"],
    );
  });

  it("流せなかった（終わりの番号が無い）ときも断る", () => {
    const { run } = fakeRun({ typecheck: { status: null, output: "spawn failed" } });
    const result = decide(bash("git push"), { root: "/repo", run, exists: () => true });
    assert.equal(result.decision, "deny");
    assert.match(result.reason, /pnpm run typecheck/u);
  });

  it("長い出力は、末尾だけを理由に載せる", () => {
    const output = `${"a".repeat(TAIL_CHARS)}最後の行`;
    const { run } = fakeRun({ lint: { status: 1, output } });
    const result = decide(bash("git push"), { root: "/repo", run, exists: () => true });
    assert.match(result.reason, /…a+最後の行$/u);
    assert.ok(!result.reason.includes("a".repeat(TAIL_CHARS)));
  });

  it("node_modules が無ければ、流さずに pnpm install を求めて断る", () => {
    const { calls, run } = fakeRun();
    assert.deepEqual(decide(bash("git push"), { root: "/repo", run, exists: () => false }), {
      decision: "deny",
      reason: NO_DEPS,
    });
    assert.equal(calls.length, 0);
  });
});

describe("スクリプトの実行（runScript）", () => {
  it("package.json のスクリプトを流し、終わりの番号（落ちたら 0 でない）と、標準出力・標準エラーを返す", () => {
    const dir = fakeProject({ ok: "echo fine", ng: "echo out; echo broke >&2; exit 3" });
    assert.deepEqual(runScript("ok", dir), { status: 0, output: "fine\n" });
    const ng = runScript("ng", dir);
    assert.notEqual(ng.status, 0);
    assert.match(ng.output, /out/u);
    assert.match(ng.output, /broke/u);
  });
});

describe("フックとして動かす", () => {
  const scripts = {
    typecheck: "exit 0",
    "format:check": "exit 0",
    "test:scripts": "exit 0",
    "lint:workflows": "exit 0",
  };

  it("検査が落ちたら、終了コード 2 と、標準エラーの理由で断る", async () => {
    const dir = fakeProject({ ...scripts, lint: "echo lint broke >&2; exit 1" });
    const r = await runHook(bash("cd x && git push origin a"), dir);
    assert.equal(r.code, 2);
    assert.match(r.err, /pnpm run lint/u);
    assert.match(r.err, /lint broke/u);
  });

  it("検査が通れば、何も出さずに通す", async () => {
    const dir = fakeProject({ ...scripts, lint: "exit 0" });
    assert.deepEqual(await runHook(bash("git push"), dir), { code: 0, err: "" });
  });

  it("commit を送らないコマンドでは、検査を流さずに通す", async () => {
    const dir = fakeProject({ ...scripts, lint: "exit 1" });
    assert.deepEqual(await runHook(bash("git status"), dir), { code: 0, err: "" });
  });

  it("node_modules が無ければ断る", async () => {
    const dir = fakeProject({ ...scripts, lint: "exit 0" }, false);
    const r = await runHook(bash("git push"), dir);
    assert.equal(r.code, 2);
    assert.equal(r.err.trim(), NO_DEPS);
  });

  it("入力の JSON が読めなければ、通す", async () => {
    const dir = fakeProject({ ...scripts, lint: "exit 1" });
    assert.deepEqual(await runHook("not json", dir), { code: 0, err: "" });
  });
});

/** 中身を替えた push-check.mjs の横に、本物の起動役を置く */
function brokenHook(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "push-check-broken-"));
  const hook = join(dir, "push-check.sh");
  copyFileSync(HOOK, hook);
  writeFileSync(join(dir, "push-check.mjs"), source);
  return { dir, hook };
}

/** 起動役の使う道具だけがあり、node の無い PATH */
function noNodePath() {
  const dir = mkdtempSync(join(tmpdir(), "push-check-path-"));
  for (const name of ["cat", "dirname", "grep"]) {
    const file = [`/bin/${name}`, `/usr/bin/${name}`].find((path) => existsSync(path));
    symlinkSync(file ?? assert.fail(`${name} が無い`), join(dir, name));
  }
  return dir;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    // 親のいなくなった子は、片付けられるまで Z で残ることがある
    return !/^State:\s+Z/mu.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
};

describe("検査が終わらなかったとき", () => {
  it("時間切れなら、途中の検査の名前と次にすることを出して断り、検査の子のプロセスも止める", async () => {
    const dir = fakeProject({ typecheck: "sleep 60 & echo $! > pid; wait" });
    const env = { PUSH_CHECK_LIMIT_MS: "1500" };
    const r = await runHook(bash("git push"), dir, { env });
    assert.equal(r.code, 2);
    assert.match(r.err, /時間切れ.*pnpm run typecheck/u);
    assert.match(r.err, /手で流して/u);
    assert.equal(alive(Number(readFileSync(join(dir, "pid"), "utf8"))), false);
  });

  it("時間は検査の全部で数え、合図を無視する検査でも、検査ごとの秒数を出して断る", async () => {
    const dir = fakeProject({
      typecheck: "sleep 1",
      "format:check": "trap '' TERM; while :; do sleep 0.05; done",
    });
    const r = await runHook(bash("git push"), dir, { env: { PUSH_CHECK_LIMIT_MS: "2000" } });
    assert.equal(r.code, 2);
    assert.match(r.err, /時間切れ.*pnpm run format:check/u);
    assert.match(r.err, /typecheck 1\.\d 秒・format:check \d\.\d 秒/u);
  });

  it("判定の途中の例外は、送るコマンドなら断る", async () => {
    const dir = fakeProject({});
    const input = { ...bash("git push"), cwd: 1 };
    const r = await runHook(input, dir);
    assert.equal(r.code, 2);
    assert.match(r.err, /検査を流せなかった/u);
    assert.deepEqual(await runHook({ ...input, tool_input: { command: "ls" } }, dir), {
      code: 0,
      err: "",
    });
  });

  it("読み込みの失敗・強制終了・node が無いときは、送るコマンドだけを断る", async () => {
    const importFails = brokenHook('import "./no-such-file.mjs";');
    const killed = brokenHook('process.kill(process.pid, "SIGKILL");');
    const noNode = { hook: killed.hook, env: { PATH: noNodePath() } };
    for (const options of [{ hook: importFails.hook }, { hook: killed.hook }, noNode]) {
      for (const command of [
        "git push",
        String.raw`git commit -m "a \"b\"" && git -C ../x push origin HEAD`,
        "cd x\ngh stack submit --auto",
        "gh-stack sync",
      ]) {
        const r = await runHook(bash(command), importFails.dir, options);
        assert.equal(r.code, 2, command);
        assert.match(r.err, /終わらずに落ちた/u);
      }
      for (const command of ["ls", "git status", "gh pr view 1", 'echo "push"']) {
        const input = bash(command);
        const said = { ...input, tool_input: { command, description: "git push の前に見る" } };
        assert.equal((await runHook(said, importFails.dir, options)).code, 0, command);
      }
    }
  });

  it("起動役は、入力をそのまま渡し、0 と 2 の答えと出力をそのまま返す", async () => {
    const source = (code: number) =>
      `let raw = ""; for await (const c of process.stdin) raw += c; process.stderr.write(raw); process.exit(${code});`;
    const input = bash(String.raw`printf '%s\n' "$HOME" && git push # 日本語`);
    for (const code of [0, 2]) {
      const { dir, hook } = brokenHook(source(code));
      assert.deepEqual(await runHook(input, dir, { hook }), { code, err: JSON.stringify(input) });
    }
  });
});
