import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { forward, headOf, repositoryAt } from "../../.claude/hooks/prereview-bridge/bridge.mjs";

const CLAUDE = fileURLToPath(new URL("../../.claude", import.meta.url));
const HOOKS = join(CLAUDE, "hooks");
const OURS = "https://github.com/namu112358/factory-orchestrator.git";

const git = (dir: string, ...args: string[]) =>
  execFileSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" }).trim();

/** スレッドの形（clone の 1 つ上で始まる）。記録のフックは本物を置く */
function thread(origin = OURS) {
  const start = realpathSync(mkdtempSync(join(tmpdir(), "bridge-test-")));
  const repo = join(start, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "work");
  git(repo, "remote", "add", "origin", origin);
  cpSync(HOOKS, join(repo, ".claude/hooks"), { recursive: true });
  cpSync(join(CLAUDE, "settings.json"), join(repo, ".claude/settings.json"));
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  git(repo, ...who, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "x");
  return { start, repo, head: git(repo, "rev-parse", "HEAD") };
}

const reply = (verdict: string, head: string) => `合格\nprereview: verdict=${verdict} head=${head}`;
const handback = (cwd: string, message: string, agent = "prereview") => ({
  hook_event_name: "PostToolUse",
  tool_name: "SubagentHandback",
  agent_type: agent,
  tool_input: { message },
  cwd,
});

/** 流した人の値を引き継ぐと、動かしたフックが本物の Worker に聞く */
const envOf = (project: string, inThread: string) => ({
  ...process.env,
  FACTORY_WORKER_URL: "",
  FACTORY_CLAIM_KEY: "",
  FACTORY_CLAIM_FILE: "/nonexistent/claim.json",
  FACTORY_SIGNAL_URL: "",
  FACTORY_SIGNAL_KEY: "",
  CLAUDE_PROJECT_DIR: project,
  CLAUDE_CODE_PROJECTS_SESSION: inThread,
});

const send = (input: { cwd: string }, project: string, inThread = "1"): number =>
  forward(JSON.stringify(input), envOf(project, inThread));

const bash = (cwd: string, command: string) => ({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command },
  cwd,
});

const runBridge = (input: object, project: string, inThread = "1") =>
  spawnSync(process.execPath, [join(HOOKS, "prereview-bridge/bridge.mjs")], {
    encoding: "utf8",
    env: envOf(project, inThread),
    input: JSON.stringify(input),
  });

const eventsIn = (file: string) =>
  JSON.parse(readFileSync(file, "utf8")).hooks as Record<
    string,
    { matcher?: string; hooks: { timeout: number }[] }[]
  >;

function verdictAt(repo: string, head: string) {
  const file = join(repo, ".git/push-check/reviews", head);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}

describe("settings.json のフックを代わりに動かすプラグイン（prereview-bridge）", () => {
  it("clone の 1 つ上で始まったスレッドでも、合否を commit に残す", () => {
    for (const verdict of ["pass", "stop"]) {
      const { start, repo, head } = thread();
      send(handback(start, reply(verdict, head)), start);
      assert.equal(verdictAt(repo, head), verdict);
    }
  });

  it("hooks.json のとおりにプロセスとして動かしても残す", () => {
    const { start, repo, head } = thread();
    const result = runBridge(handback(start, reply("pass", head)), start);
    assert.deepEqual([result.status, result.stderr], [0, ""]);
    assert.equal(verdictAt(repo, head), "pass");
  });

  it("SubagentStop の返事も渡す", () => {
    const { start, repo, head } = thread();
    const input = {
      hook_event_name: "SubagentStop",
      agent_type: "prereview",
      last_assistant_message: reply("pass", head),
      cwd: repo,
    };
    send(input, start);
    assert.equal(verdictAt(repo, head), "pass");
  });

  it("ほかの役・形の違う返事・知らない commit では残さない", () => {
    const { start, repo, head } = thread();
    send(handback(start, reply("pass", head), "general-purpose"), start);
    send(handback(start, "合格"), start);
    send(handback(start, reply("pass", "1".repeat(40))), start);
    assert.equal(verdictAt(repo, head), null);
    assert.equal(existsSync(join(repo, ".git/push-check")), false);
    assert.equal(headOf(handback(start, "合格")), null);
  });

  it("ほかのリポジトリの、同じ名前のファイルは動かさない", () => {
    const { start, repo, head } = thread("https://github.com/o/factory-orchestrator.git");
    send(handback(start, reply("pass", head)), start);
    assert.equal(repositoryAt(repo, head), null);
    assert.equal(verdictAt(repo, head), null);
  });

  it("リポジトリのフックも動くセッションでは、渡さない", () => {
    const { repo, head } = thread();
    send(handback(repo, reply("pass", head)), repo, "");
    assert.equal(verdictAt(repo, head), null);
  });

  it("push の前の検査が断ったら、理由を添えて断る（clone の 1 つ上から cd して送るときも）", () => {
    const { start, repo } = thread();
    for (const [cwd, command] of [
      [repo, "git push"],
      [start, `cd ${repo} && git push`],
    ] as const) {
      const result = runBridge(bash(cwd, command), start);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /node_modules/u);
    }
  });

  it("送らないコマンド・ほかのリポジトリ・リポジトリのフックも動くセッションでは、断らない", () => {
    const { start, repo } = thread();
    assert.equal(send(bash(repo, "git status"), start), 0);
    assert.equal(send(bash(repo, "git push"), repo, ""), 0);
    const other = thread("https://github.com/o/r.git");
    assert.equal(send(bash(other.repo, "git push"), other.start), 0);
  });

  it("リポジトリのフックも動くセッションの worktree でも、2 回流さない", () => {
    const { start, repo } = thread();
    const tree = join(start, "tree");
    git(repo, "worktree", "add", "-q", tree);
    assert.equal(send(bash(tree, "git push"), repo, ""), 0);
    assert.equal(send(bash(tree, "git push"), start), 2);
  });

  it("隣にこのリポジトリがあっても、ほかのリポジトリの push は断らない", () => {
    const { start, repo } = thread();
    const other = join(start, "other");
    mkdirSync(other);
    git(other, "init", "-q");
    git(other, "remote", "add", "origin", "https://github.com/o/other.git");
    assert.equal(send(bash(other, "git push -u origin work"), start), 0);
    assert.equal(send(bash(start, `git -C ${other} push`), start), 0);
    assert.equal(send(bash(start, `cd ${other} && git push`), start), 0);
    assert.equal(send(bash(start, `cd ${other} && git push; cd ${repo} && git push`), start), 2);
  });

  it("送る場所を確かに読めないとき・2 つめの clone から送るときは、検査を流す", () => {
    const { start, repo } = thread();
    const other = join(start, "other");
    const second = join(start, "second");
    git(start, "init", "-q", other);
    git(other, "remote", "add", "origin", "https://github.com/o/other.git");
    git(start, "clone", "-q", repo, second);
    git(second, "remote", "set-url", "origin", OURS);
    for (const [cwd, command] of [
      [repo, `(cd ${other} && git status); git push`],
      [other, `R=${repo}; cd $R && git push`],
      [other, `bash -c 'cd ${repo} && git push'`],
      [other, `pushd ${repo} && git push`],
      [other, `git --git-dir=${repo}/.git push`],
      [other, "cd ../rep* && git push"],
      [other, `cd -- ${repo} && git push`],
      [other, `cd -P ${repo} && git push`],
      [other, `if cd ${repo}; then git push; fi`],
      [other, `command cd ${repo} && git push`],
      [other, `git -C . -C ${repo} push`],
      [other, `git -C ${repo} worktree add ../wt && cd ../wt && git push`],
      [other, "cd ../rep* && git push --no-verify"],
      [start, `cd ${second} && git push`],
      [start, `git -C ${second} push --no-verify`],
    ] as const) {
      assert.equal(send(bash(cwd, command), start), 2, command);
    }
  });

  it("settings.json に足したフックが、プラグインを上げ直さずに動く", () => {
    const { start, repo } = thread();
    const command = 'cat > "$CLAUDE_PROJECT_DIR/seen"';
    const on = [{ type: "command", command, timeout: 5 }];
    const hooks = {
      Stop: [{ hooks: on }],
      Notification: [{ matcher: "idle_prompt", hooks: on }],
    };
    writeFileSync(join(repo, ".claude/settings.json"), JSON.stringify({ hooks }));
    send({ hook_event_name: "Stop", cwd: start } as { cwd: string }, start);
    const seen = () => JSON.parse(readFileSync(join(repo, "seen"), "utf8"));
    assert.equal(seen().hook_event_name, "Stop");
    for (const type of ["idle_prompt", "auth_success"]) {
      const input = { hook_event_name: "Notification", notification_type: type, cwd: start };
      send(input as { cwd: string }, start);
      assert.equal(seen().notification_type, "idle_prompt");
    }
  });

  it("settings.json のどの出来事も受け、フックの期限より先に切れない", () => {
    const bridge = eventsIn(join(HOOKS, "prereview-bridge/hooks/hooks.json"));
    for (const [event, groups] of Object.entries(eventsIn(join(CLAUDE, "settings.json")))) {
      const [own] = bridge[event] ?? [];
      assert.ok(own, event);
      if (own.matcher !== undefined) {
        assert.ok(
          groups.every((group) => group.matcher === own.matcher),
          event,
        );
      }
      const total = groups.flatMap((group) => group.hooks).reduce((sum, h) => sum + h.timeout, 0);
      assert.ok((own.hooks[0]?.timeout ?? 0) > total, event);
    }
  });
});
