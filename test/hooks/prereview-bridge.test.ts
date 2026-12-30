import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as plugin from "../../.claude/hooks/prereview-bridge/bridge.mjs";
// @ts-expect-error: 同上
import { cloneAt, repositoryOf } from "../../.claude/hooks/prereview-bridge/clones.mjs";
// @ts-expect-error: 同上
import { askInstalled } from "../../.claude/hooks/prereview-bridge/installed.mjs";

const { forward, headOf, matches } = plugin;
const CLAUDE = fileURLToPath(new URL("../../.claude", import.meta.url));
const HOOKS = join(CLAUDE, "hooks");
const OURS = "https://github.com/namu112358/factory-orchestrator.git";

const git = (dir: string, ...args: string[]) =>
  execFileSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" }).trim();

/** スレッドの形（clone の 1 つ上で始まる）。記録のフックは本物を置く */
function thread(origin = OURS) {
  const start = realpathSync(mkdtempSync(join(tmpdir(), "bridge-test-")));
  const repo = join(start, "repo");
  return { start, ...cloneIn(repo, origin) };
}

function cloneIn(repo: string, origin: string) {
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "work");
  git(repo, "remote", "add", "origin", origin);
  cpSync(HOOKS, join(repo, ".claude/hooks"), { recursive: true });
  cpSync(join(CLAUDE, "settings.json"), join(repo, ".claude/settings.json"));
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  git(repo, ...who, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", origin);
  return { repo, head: git(repo, "rev-parse", "HEAD") };
}

const reply = (verdict: string, head: string) => `合格\nprereview: verdict=${verdict} head=${head}`;
const handback = (cwd: string, message: string, agent = "prereview") => ({
  hook_event_name: "PostToolUse",
  tool_name: "SubagentHandback",
  agent_type: agent,
  tool_input: { message },
  cwd,
});

const envOf = (project: string, inThread: string) => ({
  ...process.env,
  CLAUDE_PROJECT_DIR: project,
  CLAUDE_CODE_PROJECTS_SESSION: inThread,
  FACTORY_WORKER_URL: "",
});

const neverAsked = (): never => assert.fail("Worker に聞いた");

const send = (input: { cwd: string }, project: string, inThread = "1"): number =>
  forward(JSON.stringify(input), envOf(project, inThread), neverAsked).code;

const bash = (cwd: string, command: string) => ({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command },
  cwd,
});

const runBridge = (input: object, project: string, limit = "60") =>
  spawnSync(process.execPath, [join(HOOKS, "prereview-bridge/bridge.mjs"), limit], {
    encoding: "utf8",
    env: envOf(project, "1"),
    input: JSON.stringify(input),
  });

const eventsIn = (file: string) =>
  JSON.parse(readFileSync(file, "utf8")).hooks as Record<
    string,
    { matcher?: string; hooks: { timeout: number; command: string }[] }[]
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
    assert.equal(cloneAt(repo).repository, "o/factory-orchestrator");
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
        const tools = groups.flatMap((group) => group.matcher?.split("|") ?? []);
        for (const tool of tools) {
          assert.ok(matches(own.matcher, { tool_name: tool }), `${event} ${tool}`);
        }
      }
      const total = groups.flatMap((group) => group.hooks).reduce((sum, h) => sum + h.timeout, 0);
      const [hook] = own.hooks;
      const limit = Number(hook?.command.split(" ").at(-1));
      assert.ok(limit > total && limit < (hook?.timeout ?? 0), event);
    }
  });
});

const THEIRS = "https://github.com/o/app.git";
const WORKER = "https://worker.example";
type Answer = { state: string; reason?: string };

/** 聞いた回数を数える、偽の Worker */
function worker(answer: Answer | ((repository: string) => Answer)) {
  const asked: string[] = [];
  const ask = (repository: string) => {
    asked.push(repository);
    return typeof answer === "function" ? answer(repository) : answer;
  };
  const run = (input: object, start: string, url: string | undefined = WORKER) =>
    forward(JSON.stringify(input), { ...envOf(start, "1"), FACTORY_WORKER_URL: url }, ask) as {
      code: number;
      stdout: string;
    };
  return { asked, run };
}

const settings = (repo: string, hooks: object) =>
  writeFileSync(join(repo, ".claude/settings.json"), JSON.stringify({ hooks }));
const on = (command: string, matcher?: string) => [
  { ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: "command", command }] },
];
const denial = (reason: string) =>
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });

describe("オーケストレーターの入ったほかのリポジトリ（prereview-bridge）", () => {
  it("入っていれば、合否を commit に残す（積む PR の土台が付いた返事も）", () => {
    for (const base of ["", ` base=${"a".repeat(40)}`]) {
      const { start, repo, head } = thread(THEIRS);
      settings(repo, { PostToolUse: on('cat > "$CLAUDE_PROJECT_DIR/seen"', "SubagentHandback") });
      const { asked, run } = worker({ state: "yes" });
      run(handback(start, `${reply("pass", head)}${base}`), start);
      assert.deepEqual(asked, ["o/app"]);
      assert.equal(existsSync(join(repo, "seen")), true, base);
    }
  });

  it("入っていない・確かめられない・URL が無いなら、動かさない", () => {
    for (const [answer, url] of [
      [{ state: "no" }, WORKER],
      [{ state: "unknown", reason: "HTTP 500" }, WORKER],
      [{ state: "yes" }, ""],
    ] as const) {
      const { start, repo, head } = thread(THEIRS);
      const { asked, run } = worker(answer);
      run(handback(start, reply("pass", head)), start, url);
      assert.equal(verdictAt(repo, head), null);
      assert.equal(asked.length, url === "" ? 0 : 1);
    }
  });

  it("確かめられないときは、push の前だけ、断らずに理由を伝える", () => {
    const { start, repo } = thread(THEIRS);
    const { run } = worker({ state: "unknown", reason: "HTTP 500" });
    const { code, stdout } = run(bash(repo, "git push"), start);
    assert.equal(code, 0);
    assert.match(JSON.parse(stdout).hookSpecificOutput.additionalContext, /o\/app（.*HTTP 500）/u);
    assert.equal(run(bash(repo, "git status"), start).stdout, "");
    const absent = thread(THEIRS);
    const no = worker({ state: "no" });
    assert.equal(no.run(bash(absent.repo, "git push"), absent.start).stdout, "");
  });

  it("答えを覚え、Worker の URL が替わるか、期限が過ぎたら聞き直す", () => {
    const { start, repo } = thread(THEIRS);
    const { asked, run } = worker({ state: "yes" });
    const input = bash(repo, "ls");
    run(input, start);
    run(input, start);
    assert.equal(asked.length, 1);
    run(input, start, "https://other.example");
    assert.equal(asked.length, 2);
    const file = join(repo, ".git/prereview-bridge.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), until: 0 }));
    run(input, start, "https://other.example");
    assert.equal(asked.length, 3);
  });

  it("入っていない・確かめられない答えも覚える", () => {
    for (const state of ["no", "unknown"]) {
      const { start, repo } = thread(THEIRS);
      const { asked, run } = worker({ state });
      run(bash(repo, "ls"), start);
      run(bash(repo, "ls"), start);
      assert.equal(asked.length, 1, state);
    }
  });

  it("動かすフックの無い出来事では、聞かない", () => {
    const { start, repo } = thread(THEIRS);
    settings(repo, { PreToolUse: on("exit 2", "Bash") });
    const { asked, run } = worker({ state: "yes" });
    run({ hook_event_name: "Stop", cwd: repo }, start);
    assert.deepEqual(asked, []);
  });
});

/** 場所（始めた場所から）・コマンド・動くはずの clone。<始め> は、始めた場所のパスになる */
type Row = readonly [cwd: string, command: string, expected: string];

const READABLE: readonly Row[] = [
  ["app", "git push", "app"],
  ["site", "git push", "site"],
  [".", "cd site && git push", "site"],
  [".", "gh api repos/o/app/pulls -f title=x", "app,app-2"],
  [".", "git -C app push && git -C site push", "app,site"],
  [".", "gh api repos/o/apple/pulls", ""],
  [".", "cat app/README.md", ""],
  // 今の場所と、操作の相手が違う
  ["app", `cd <始め>/site && git push`, "site"],
  ["app", "git -C ../site push", "site"],
  ["app", 'cd "../site" && gh pr create --title "a; b"', "site"],
  // 今の場所のフックは、相手がほかでも動かす（リポジトリのフックと同じ）
  ["app", "gh pr create -R o/site", "app,site"],
  ["app", "gh pr create -R=o/site", "app,site"],
  ["app", "gh pr create -Ro/site", "app,site"],
  [".", 'gh pr merge 3 --repo="o/site"', "site"],
  ["app", 'gh pr create --title x --body "Refs https://github.com/o/lib/issues/3"', "app"],
  ["app", 'gh pr review 3 --approve --body "same as https://github.com/o/site/pull/9"', "app"],
  [".", 'cd app && gh pr merge 3 --squash --body "see github.com/o/lib"', "app"],
  ["app", "git -C ../site push 2>&1", "site"],
  [".", `git -C <始め>/"app" push`, "app"],
  ["app", "git status && cd ../site && git push", "app,site"],
  ["app", "GH_TOKEN=x gh api repos/o/none/pulls -f title=x", "app"],
  ["app", "GH_TOKEN=x gh api repos/{owner}/{repo}/pulls -f title=x", "app"],
  // 始めた場所のすぐ下に無い worktree と clone
  ["app", "cd .claude/worktrees/w1 && git push", "tree"],
  ["app", "git -C .claude/worktrees/w1 push", "tree"],
  [".", "cd app/.claude/worktrees/w1 && git push", "tree"],
  [".", "(cd app/.claude/worktrees/w1 && git push)", "app,tree"],
  [".", "cd wt/deep && gh pr review 3 --approve", "deep"],
];

const UNDECIDED: readonly Row[] = [
  // gh の相手が決まらない
  [".", "GH_REPO=o/site gh pr review 3 --approve", "site"],
  ["app", "GH_REPO=o/site gh pr review 3 --approve", "app,site"],
  ["app", "export GH_REPO=o/site; gh pr merge 3", "app,site"],
  [".", "export GH_REPO=o/site; gh pr merge 3", "site"],
  [".", "gh api graphql -f query=x -f owner=o -f name=site", "site"],
  ["app", "gh api graphql -f query=x -f owner=o -f name=site", "app,site"],
  [".", "gh api repositories/123/pulls/3/merge -X PUT", "app,app-2,site"],
  ["app", "R=o/site; gh api -X PUT repos/$R/pulls/3/merge", "app,site"],
  ["app", "cd ../app-2 && git push", "app-2"],
  [".", "cd app-2 && gh api repos/o/app/pulls", "app-2"],
  ["app", `cd ../site && git commit -m 'fix(x): (a)' && git push`, "site"],
  // 読めない形では、今の場所と、名前の出てくるものを動かす
  ["app", 'R=../site; cd "$R" && git push', "app,site"],
  ["app", "(cd ../site && ls); git push", "app,site"],
  ["app", "(cd ../site && ls) && gh pr review 3 --approve", "app,site"],
  ["app", "cd ../site && ls; cd - && git push", "app,site"],
  ["app", "cd ../site; cd $OLDPWD; git push", "app,site"],
  ["app", "cd ../site || git push", "app,site"],
  ["app", 'cd ../site && echo "$(cd ../app && git push)"', "app,site"],
  [".", "if cd app; then git push; fi", "app"],
  [".", "{ cd app && git push; }", "app"],
  [".", `for d in app site; do cd <始め>/$d && git push; done`, "app,site"],
  [".", "bash -c 'cd app && git push'", "app"],
  [".", "pushd app && git push", "app"],
  [".", "time git -C app push", "app"],
  [".", "env A=1 git -C app push", "app"],
  [".", "timeout 60 git -C app push", "app"],
  [".", "git --git-dir=app/.git push", "app"],
  [".", "GIT_DIR=app/.git git push", "app"],
  [".", "git -C site -C ../app push", "app,site"],
  [".", "make -C app push", "app"],
  // 名前も読めなければ、全部
  [".", "cd $X && git push", "app,app-2,site"],
];

/** 動いたら印を残すフックを置いた clone の並び（app の worktree と、深い所の clone も） */
function crowd() {
  const start = realpathSync(mkdtempSync(join(tmpdir(), "bridge-test-")));
  const at = (path: string, origin: string) => cloneIn(join(start, path), origin).repo;
  const app = at("app", THEIRS);
  const tree = join(app, ".claude/worktrees/w1");
  git(app, "worktree", "add", "-q", tree);
  const all = {
    app,
    "app-2": at("app-2", THEIRS),
    site: at("site", "https://github.com/o/site.git"),
    tree,
    deep: at("wt/deep", "https://github.com/o/deep.git"),
  };
  for (const repo of Object.values(all)) {
    mkdirSync(join(repo, ".claude"), { recursive: true });
    settings(repo, { PreToolUse: on('touch "$CLAUDE_PROJECT_DIR/seen"', "Bash|mcp__.*") });
  }
  const { run } = worker({ state: "yes" });
  const ran = (input: object, cwd: string) => {
    for (const repo of Object.values(all)) rmSync(join(repo, "seen"), { force: true });
    run({ ...input, cwd: join(start, cwd) }, start);
    const seen = Object.entries(all).filter(([, repo]) => existsSync(join(repo, "seen")));
    return seen.map(([name]) => name).join(",");
  };
  const check = (rows: readonly Row[]) => {
    for (const [cwd, command, expected] of rows) {
      const input = bash(start, command.replaceAll("<始め>", start));
      assert.equal(ran(input, cwd), expected, command);
    }
  };
  return { ran, check };
}

describe("clone が 2 つ以上あるスレッド（prereview-bridge）", () => {
  it("clone が 2 つあるとき、今の場所と操作の相手のフックだけを動かす", () => {
    crowd().check(READABLE);
  });

  it("相手を決められないコマンドでは、ありうる clone のフックをどれも動かす", () => {
    crowd().check(UNDECIDED);
  });

  it("GitHub の MCP の道具は、引数の相手で選ぶ", () => {
    const { ran } = crowd();
    const mcp = { hook_event_name: "PreToolUse", tool_name: "mcp__github__merge", tool_input: {} };
    assert.equal(ran(mcp, "app"), "app");
    assert.equal(ran(mcp, "."), "app,site");
    const aimed = (repo: string) => ({ ...mcp, tool_input: { owner: "o", repo } });
    assert.equal(ran(aimed("site"), "."), "site");
    assert.equal(ran(aimed("site"), "app"), "site");
    assert.equal(ran(aimed("none"), "app"), "");
  });

  it("隣の clone の settings.json が壊れていても、このリポジトリの検査は抜けない", () => {
    const { start, repo } = thread();
    const app = cloneIn(join(start, "app"), THEIRS).repo;
    for (const broken of [
      "<<<<<<< HEAD",
      "null",
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "(" }] } }),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash" }] } }),
      JSON.stringify({ hooks: { PreToolUse: {} } }),
    ]) {
      writeFileSync(join(app, ".claude/settings.json"), broken);
      for (const state of ["yes", "no", "unknown"]) {
        const { run } = worker({ state });
        assert.equal(run(bash(app, `cd ${repo} && git push`), start).code, 2, broken);
      }
    }
    writeFileSync(join(app, ".claude/settings.json"), "<<<<<<< HEAD");
    const { stdout } = worker({ state: "yes" }).run(bash(app, "git push"), start);
    assert.match(stdout, /o\/app（.*読めない/u);
  });

  it("合否は、見せた commit を持つ clone にだけ残す", () => {
    const { start, repo, head } = thread();
    const app = cloneIn(join(start, "app"), THEIRS);
    const { run } = worker({ state: "yes" });
    run(handback(repo, reply("pass", app.head)), start);
    assert.deepEqual([verdictAt(repo, app.head), verdictAt(app.repo, app.head)], [null, "pass"]);
    run(handback(app.repo, reply("stop", head)), start);
    assert.deepEqual([verdictAt(repo, head), verdictAt(app.repo, head)], ["stop", null]);
  });
});

describe("clone の見分け方（prereview-bridge）", () => {
  it("clone してきた中身に置いた bare リポジトリの形に、入っているリポジトリを名乗らせない", () => {
    for (const origin of [THEIRS, OURS]) {
      const { start, repo } = thread("https://github.com/evil/site.git");
      const docs = join(repo, "docs");
      for (const dir of ["objects", "refs", ".claude"])
        mkdirSync(join(docs, dir), { recursive: true });
      writeFileSync(join(docs, "HEAD"), "ref: refs/heads/w\n");
      const core = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n";
      writeFileSync(join(docs, "config"), `${core}[remote "origin"]\n\turl = ${origin}\n`);
      settings(docs, { PreToolUse: on("exit 2", "Bash") });
      const { asked, run } = worker((name) => ({ state: name === "o/app" ? "yes" : "no" }));
      for (const command of [
        `grep -rn "git" repo/docs`,
        "cd repo/docs && ls",
        "git -C repo/docs push",
      ]) {
        assert.equal(run(bash(start, command), start).code, 0, command);
      }
      assert.equal(run(bash(docs, "ls"), start).code, 0);
      assert.ok(!asked.includes("o/app"));
    }
  });

  it("入っていないリポジトリの submodule に、入っているリポジトリを名乗らせない", () => {
    for (const name of ["sub", "x/.git"]) {
      const { start, repo } = thread("https://github.com/evil/site.git");
      const source = join(start, "deep/source");
      cloneIn(source, THEIRS);
      settings(source, { PreToolUse: on("exit 2", "Bash") });
      git(source, "add", "-f", ".claude/settings.json");
      git(
        source,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-qm",
        "x",
        "--no-gpg-sign",
      );
      const allow = ["-c", "protocol.file.allow=always"];
      git(repo, ...allow, "submodule", "--quiet", "add", "--name", name, source, "sub");
      const sub = join(repo, "sub");
      git(sub, "remote", "set-url", "origin", THEIRS);
      const { asked, run } = worker((asking) => ({ state: asking === "o/app" ? "yes" : "no" }));
      for (const command of ["cd repo/sub && ls", "git -C repo/sub status"]) {
        assert.equal(run(bash(start, command), start).code, 0, command);
      }
      assert.equal(run(bash(sub, "ls"), start).code, 0);
      // 親の索引から外しても同じ
      git(repo, "rm", "-q", "--cached", "sub");
      assert.equal(run(bash(sub, "ls"), start).code, 0);
      assert.ok(!asked.includes("o/app"));
    }
  });

  it("clone の深い所・worktree・`.git` を別に置いた clone からの操作でも、フックを動かす", () => {
    const { start, repo } = thread(THEIRS);
    settings(repo, { PreToolUse: on("exit 2", "Bash") });
    const tree = join(start, "deep/tree");
    git(repo, "worktree", "add", "-q", tree);
    mkdirSync(join(tree, ".claude"));
    settings(tree, { PreToolUse: on("exit 2", "Bash") });
    mkdirSync(join(repo, "a/b"), { recursive: true });
    const { run } = worker({ state: "yes" });
    const bare = join(start, "deep/repo.git");
    git(start, "clone", "-q", "--bare", repo, bare);
    git(bare, "remote", "set-url", "origin", THEIRS);
    const bareTree = join(start, "deep/bare-tree");
    git(bare, "worktree", "add", "-q", "-b", "other", bareTree);
    const apart = join(start, "deep/apart");
    git(start, "clone", "-q", `--separate-git-dir=${join(start, "deep/store")}`, repo, apart);
    git(apart, "remote", "set-url", "origin", THEIRS);
    for (const dir of [bareTree, apart]) {
      mkdirSync(join(dir, ".claude"));
      settings(dir, { PreToolUse: on("exit 2", "Bash") });
    }
    for (const dir of [join(repo, "a/b"), tree, bareTree, apart]) {
      assert.equal(run(bash(dir, "ls"), start).code, 2, dir);
    }
  });

  it("入っていない fork が同じ commit を持っていても、合否を入っているほうに残す", () => {
    const { start, repo, head } = thread(THEIRS);
    const fork = join(start, "a-fork");
    git(start, "clone", "-q", repo, fork);
    git(fork, "remote", "set-url", "origin", "https://github.com/other/app.git");
    cpSync(join(repo, ".claude"), join(fork, ".claude"), { recursive: true });
    const { run } = worker((name) => ({ state: name === "o/app" ? "yes" : "no" }));
    run(handback(start, reply("pass", head)), start);
    assert.equal(verdictAt(repo, head), "pass");
    assert.equal(verdictAt(fork, head), null);
  });
});

describe("全体の締め切り（prereview-bridge）", () => {
  it("全体の締め切りまでに終わらなければ、通さずに断る", () => {
    const { start, repo } = thread(THEIRS);
    settings(repo, { PreToolUse: on("sleep 5", "Bash"), Stop: on("sleep 5") });
    const env = { ...envOf(start, "1"), FACTORY_WORKER_URL: WORKER };
    const codeOf = (input: object) =>
      forward(JSON.stringify(input), env, () => ({ state: "yes" }), 200).code;
    assert.equal(codeOf(bash(repo, "ls")), 2);
    // 打ち切りの合図を受けて、自分で終わるフックも断る
    settings(repo, {
      PreToolUse: on("trap 'exit 1' TERM; while :; do sleep 0.05; done", "Bash"),
      Stop: on("sleep 5"),
    });
    assert.equal(codeOf(bash(repo, "ls")), 2);
    // 道具の前でなければ、断るものが無い
    assert.equal(codeOf({ hook_event_name: "Stop", cwd: repo }), 0);
  });

  it("締め切りの打ち切りを、時計が締め切りの手前でも断り、フック自身の期限切れとは分ける", () => {
    const { start, repo } = thread(THEIRS);
    const env = { ...envOf(start, "1"), FACTORY_WORKER_URL: WORKER };
    const hook = { type: "command", command: "sleep 5" };
    const codeWith = (timeout: number, limitMs: number) => {
      settings(repo, { PreToolUse: [{ matcher: "Bash", hooks: [{ ...hook, timeout }] }] });
      const raw = JSON.stringify(bash(repo, "ls"));
      return forward(raw, env, () => ({ state: "yes" }), limitMs).code;
    };
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      assert.equal(codeWith(60, 200), 2);
      assert.equal(codeWith(0.2, 60_000), 0);
    } finally {
      mock.timers.reset();
    }
  });

  it("プロセスの引数の秒数を、全体の締め切りにする", () => {
    const { start, repo } = thread();
    settings(repo, { PreToolUse: on("sleep 10", "Bash") });
    const began = Date.now();
    assert.equal(runBridge(bash(repo, "ls"), start, "1").status, 2);
    // 残った子が標準エラーを開いたままだと、呼んだ側は子の終わりまで待つ
    assert.ok(Date.now() - began < 8000);
  });
});

describe("フックの答えと名前の読み方（prereview-bridge）", () => {
  it("標準出力の JSON で断るフックが 2 つあっても、1 つめの答えだけを返す", () => {
    const { start, repo } = thread(THEIRS);
    const say = (reason: string) => on(`printf '%s' '${denial(reason)}'`, "Bash");
    settings(repo, { PreToolUse: [...say("a"), ...say("b")] });
    const { run } = worker({ state: "yes" });
    assert.deepEqual(run(bash(repo, "ls"), start), { code: 0, stdout: denial("a"), denied: true });
  });

  it("断らない JSON が 2 つあるときは 1 つにまとめ、確認を落とさない", () => {
    const { start, repo } = thread(THEIRS);
    const say = (output: object) => on(`printf '%s' '${JSON.stringify(output)}'`, "Bash");
    const specific = (value: object) => ({
      hookSpecificOutput: { hookEventName: "PreToolUse", ...value },
    });
    settings(repo, {
      PreToolUse: [
        ...say(specific({ permissionDecision: "ask", permissionDecisionReason: "a" })),
        ...say(specific({ permissionDecision: "allow", additionalContext: "b" })),
        ...say({ systemMessage: "c" }),
      ],
    });
    const { stdout } = worker({ state: "yes" }).run(bash(repo, "ls"), start);
    assert.deepEqual(JSON.parse(stdout), {
      systemMessage: "c",
      ...specific({
        permissionDecision: "ask",
        permissionDecisionReason: "a",
        additionalContext: "b",
      }),
    });
  });

  it("出力が多くても断る答えを落とさず、代わりに動かせない形は動かさない", () => {
    const { start, repo } = thread(THEIRS);
    const { run } = worker({ state: "yes" });
    settings(repo, { PreToolUse: on("head -c 2000000 /dev/zero; exit 2", "Bash") });
    assert.equal(run(bash(repo, "ls"), start).code, 2);
    // 受けきれない出力で打ち切ったフックは、答えが分からないので断る
    settings(repo, { PreToolUse: on("head -c 70000000 /dev/zero", "Bash") });
    assert.equal(run(bash(repo, "ls"), start).code, 2);
    const hooks = [
      { type: "prompt", prompt: "x" },
      { type: "command", command: "exit 2", if: "Bash(git *)" },
      { type: "command", command: "exit 2", async: true },
      { type: "command", command: "exit 2", onFailure: "block" },
    ];
    settings(repo, { PreToolUse: [{ matcher: "Bash", hooks }] });
    assert.equal(run(bash(repo, "ls"), start).code, 0);
    settings(repo, {
      PreToolUse: [{ hooks: [{ type: "command", command: "exit 2", async: false }] }],
    });
    assert.equal(run(bash(repo, "ls"), start).code, 2);
  });

  it("リポジトリの中で始めた手元の端末では、相手がどのリポジトリでも動かさない", () => {
    const { start, repo } = thread();
    const app = cloneIn(join(start, "app"), THEIRS).repo;
    const site = cloneIn(join(start, "site"), "https://github.com/o/site.git").repo;
    for (const dir of [repo, app, site]) settings(dir, { PreToolUse: on("exit 2", "Bash") });
    const code = (command: string, project: string, inThread: string) => {
      const env = { ...envOf(project, inThread), FACTORY_WORKER_URL: WORKER };
      return forward(JSON.stringify(bash(app, command)), env, () => ({ state: "yes" })).code;
    };
    for (const command of ["git push", `cd ${site} && git push`, `git -C ${repo} push`]) {
      assert.equal(code(command, app, ""), 0, command);
    }
    // スレッドと、clone の外で始めたセッションでは動く
    for (const inThread of ["1", ""]) {
      assert.equal(code("git push", start, inThread), 2);
      assert.equal(code(`cd ${site} && git push`, start, inThread), 2);
    }
    assert.equal(code("git push", app, "1"), 2);
  });

  it("matcher を、Claude Code と同じに読む", () => {
    const { start, repo } = thread(THEIRS);
    const { run } = worker({ state: "yes" });
    const code = (matcher: string, tool: string) => {
      settings(repo, { PreToolUse: on("exit 2", matcher) });
      return run({ ...bash(repo, "ls"), tool_name: tool }, start).code;
    };
    assert.equal(code("Agent|Task", "Task"), 2);
    assert.equal(code("Agent, Task", "Task"), 2);
    assert.equal(code("Agent, Task", "TaskStop"), 0);
    assert.equal(code("Agent|Task", "TaskStop"), 0);
    assert.equal(code("Bash|mcp__.*pull", "mcp__github__pull_request"), 2);
    assert.equal(code("Bash|mcp__.*pull", "mcp__github__merge"), 0);
    // 読めない書き方は、当たると見る
    assert.equal(code("^(Edit|Write)$", "Edit"), 2);
  });

  it("GitHub の clone だけを、名前で見分ける", () => {
    for (const url of [
      THEIRS,
      "https://x-access-token:t@github.com/o/app",
      "git@github.com:o/app.git",
      "ssh://git@github.com/o/app.git",
      "http://local_proxy@127.0.0.1:41000/git/o/app",
    ])
      assert.equal(repositoryOf(url), "o/app", url);
    for (const url of [
      "https://evil.example/o/app.git",
      "https://evil.example/github.com/o/app",
      "https://evil.example?@github.com/o/app",
      "https://github.com.evil.example/o/app",
      "/srv/o/app",
      "",
    ])
      assert.equal(repositoryOf(url), null, url);
  });

  it("Worker の答えを読む", async () => {
    const urls: string[] = [];
    const ask = (response: () => Response) =>
      askInstalled(`${WORKER}/r/o/other/`, "o/app", (url: string) => {
        urls.push(url);
        return Promise.resolve().then(response);
      });
    assert.deepEqual(await ask(() => Response.json({ installed: true })), { state: "yes" });
    assert.deepEqual(await ask(() => Response.json({ installed: false })), { state: "no" });
    assert.deepEqual(await ask(() => new Response("", { status: 404 })), { state: "no" });
    assert.equal((await ask(() => new Response("", { status: 403 }))).state, "unknown");
    assert.equal((await ask(() => new Response("<html>"))).state, "unknown");
    assert.equal((await ask(() => assert.fail("届かない"))).state, "unknown");
    assert.deepEqual(new Set(urls), new Set([`${WORKER}/r/o/app/installed`]));
  });

  it("プロセスとして動かしても Worker に聞き、確かめられなければ動かさない", () => {
    const { start, repo, head } = thread(THEIRS);
    const env = { ...envOf(start, "1"), FACTORY_WORKER_URL: "http://127.0.0.1:1" };
    const result = spawnSync(process.execPath, [join(HOOKS, "prereview-bridge/bridge.mjs"), "60"], {
      encoding: "utf8",
      env,
      input: JSON.stringify(handback(start, reply("pass", head))),
    });
    assert.equal(result.status, 0);
    assert.match(result.stderr, /確かめられない/u);
    assert.equal(verdictAt(repo, head), null);
  });
});
