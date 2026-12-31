import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { refusal } from "../../.claude/hooks/local-ci/scripts/guard.mjs";
// @ts-expect-error: 同上
import { stepsIn } from "../../.claude/hooks/local-ci/scripts/push.mjs";
// @ts-expect-error: 同上
import { sendsCommits } from "../../.claude/hooks/owner-guard.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const PLUGIN = ".claude/hooks/local-ci";
const GUARD = join(ROOT, PLUGIN, "scripts", "guard.mjs");
const WORKER = "https://worker.example";

const readJson = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8")) as unknown;

type Step = { kind: string; dir: string | null; source?: string | null };
/** コマンドごとに、読んだ push が「場所 ref」の並びのとおりか。読めなければ ? */
function assertPushes(cases: [string, string[]][]) {
  for (const [command, expected] of cases) {
    const found = (stepsIn(command, "/w") as Step[])
      .filter(({ kind }) => kind === "push")
      .map(({ dir, source }) => `${dir ?? "?"} ${source ?? "?"}`);
    assert.deepEqual(found, expected, command);
  }
}

describe("push のコマンドの読み方（local-ci）", () => {
  it("送る場所と ref を読む", () => {
    assertPushes([
      ["git push", ["/w HEAD"]],
      ["git push -u origin work 2>&1 | tail -5", ["/w work"]],
      ["git push origin HEAD:refs/heads/x >/dev/null", ["/w HEAD"]],
      ["git push --force-with-lease origin +a:b c", ["/w a", "/w c"]],
      ["git push -o ci.skip origin", ["/w HEAD"]],
      ["cd app && git push", ["/w/app HEAD"]],
      ["(cd app && ls); git push", ["/w HEAD"]],
      ["git -C app -c a=b push", ["/w/app HEAD"]],
      ["cd ~/app; git push", [`${homedir()}/app HEAD`]],
      ['cd "/a b" && FOO=1 timeout 60 git push', ["/a b HEAD"]],
      ["bash -c 'cd app && git push origin x'", ["/w/app x"]],
      ["gh stack submit --auto", ["/w HEAD"]],
      ["git push origin side --tags", ["/w side"]],
      ['OUT="$(cd app && git push 2>&1)" && git push origin x', ["/w/app HEAD", "/w x"]],
      ["if git push; then ls; fi", ["/w HEAD"]],
      ["# don't\ngit \\\n push", ["/w HEAD"]],
      ["cat <<'EOF' > f && git push\nit's\ngit push origin z\nEOF\n", ["/w HEAD"]],
    ]);
  });

  it("commit を送らないものと、文に出てくるだけのものは読まない", () => {
    const commands = [
      "git status",
      "git push --dry-run",
      String.raw`echo "\$(git push)"`,
      "git push origin --delete x",
      "git push origin :x",
      'echo "git push"',
      "git commit -m 'git push する'",
      "git stash push",
      "echo don't; git push",
      "gh stack view",
      "cat > f <<EOF\ngit push\nEOF",
    ];
    assertPushes(commands.map((command) => [command, []]));
  });

  it("読めない場所と ref は、取り違えずに、読めないと答える", () => {
    assertPushes([
      ['cd "$D" && git push', ["? HEAD"]],
      ["git --git-dir=/x/.git push", ["? HEAD"]],
      ["pushd app; popd; git push", ["? HEAD"]],
      ['git push origin "$B"', ["/w $B"]],
      ["git push --all", ["/w ?"]],
    ]);
  });

  it("よくある書き方では、owner-guard.mjs と同じ見分けになる", () => {
    const commands = [
      "git push",
      "git -C app push origin x",
      "cd app && git push -u origin x",
      "git fetch; git push",
      "env A=1 git push",
      "x=$(git push 2>&1)",
      "gh stack push",
      "gh-stack sync",
      "bash -c 'git push'",
      "eval 'git push'",
      "/usr/bin/git push",
      "git log --grep push",
      "gh pr create --fill",
      "grep 'git push' README.md",
    ];
    for (const command of commands) {
      const found = (stepsIn(command, "/w") as Step[]).some(({ kind }) => kind === "push");
      assert.equal(found, sendsCommits(command), command);
    }
  });
});

type Asked = { env?: Record<string, string>; answer?: () => Response; id?: string };

/** 作業ツリーと、そこでの操作 */
function treeAt({ dir }: { dir: string }) {
  const git = (...args: string[]) => {
    const who = [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
    ];
    return execFileSync("/usr/bin/git", [...who, ...args], { cwd: dir, encoding: "utf8" }).trim();
  };
  return {
    dir,
    git,
    commit() {
      git("commit", "-q", "--allow-empty", "-m", "x");
      return git("rev-parse", "HEAD");
    },
    /** 今の HEAD の記録（一部だけで、落ちた検査がある）を置く */
    record() {
      const store = join(dir, ".git/local-ci");
      mkdirSync(store, { recursive: true });
      writeFileSync(
        join(store, `${git("rev-parse", "HEAD")}.jsonl`),
        '{"complete":false,"checks":[{"id":"a","verdict":"fail"}]}\n',
      );
    },
    /** 断った理由（通せば null）と、Worker に聞いた URL */
    async ask(command: string, { env, answer, id }: Asked = {}) {
      const urls: string[] = [];
      const input = { cwd: dir, tool_input: { command }, tool_use_id: id };
      const reason = (await refusal(input, {
        env: env ?? { FACTORY_WORKER_URL: `${WORKER}/r/x/y/` },
        fetch: (url: URL | string) => {
          urls.push(String(url));
          return Promise.resolve((answer ?? (() => Response.json({ mode: "observe" })))());
        },
      })) as string | null;
      return { reason, urls };
    },
  };
}

/** 宣言のある clone。commit を 1 つ持つ */
function clone({ declared = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "local-ci-guard-"));
  const tree = treeAt({ dir });
  tree.git("init", "-q", "-b", "work");
  tree.git("remote", "add", "origin", "https://github.com/o/app.git");
  if (declared) writeFileSync(join(dir, "local-ci.json"), "{}");
  tree.git("add", "-A");
  return { ...tree, head: tree.commit() };
}

describe("記録の無い push を断るフック（local-ci）", () => {
  it("observe なら、記録の無い commit の push を、流し方を添えて断る", async () => {
    const repo = clone();
    const { reason, urls } = await repo.ask("git push");
    assert.ok(reason?.includes(repo.head.slice(0, 7)), reason ?? "");
    assert.match(reason ?? "", /local-ci\/scripts\/run\.mjs/u);
    assert.deepEqual(urls, [`${WORKER}/r/o/app/local-ci`]);
  });

  it("記録があれば、落ちた・一部だけの記録でも、Worker に聞かずに通す", async () => {
    const repo = clone();
    repo.record();
    assert.deepEqual(await repo.ask("git push"), { reason: null, urls: [] });
    const tree = treeAt({ dir: `${repo.dir}-tree` });
    repo.git("worktree", "add", "-q", "-b", "side", tree.dir);
    assert.equal((await tree.ask("git push")).reason, null, "worktree でも同じ記録を見る");
    tree.commit();
    assert.notEqual((await tree.ask("git push")).reason, null);
  });

  it("名指しした ref の commit を見る", async () => {
    const repo = clone();
    repo.record();
    repo.git("switch", "-q", "-c", "next");
    const next = repo.commit();
    assert.equal((await repo.ask("git push origin work")).reason, null);
    assert.notEqual((await repo.ask("git push origin work next")).reason, null);
    repo.git("switch", "-q", "work");
    assert.ok((await repo.ask("git push origin next")).reason?.includes(next));
  });

  it("commit と push を 1 つのコマンドで流すと、記録があっても、分けるよう断る", async () => {
    const repo = clone();
    repo.record();
    const { reason } = await repo.ask("git commit -am x && git push");
    assert.match(reason ?? "", /別々のコマンドに分ける/u);
  });

  it("同じコマンドで作った commit を送る形は、ブランチと場所の書き方によらず断る", async () => {
    const repo = clone();
    mkdirSync(join(repo.dir, "sub"));
    repo.git("branch", "other");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    for (const command of [
      "git checkout -b feat && git add -A && git commit -m x && git push -u origin feat",
      'git switch -c "$B" && git commit -m x && git push origin "$B"',
      "git switch other && git commit -m x && git push origin other",
      "git switch other && git commit -m x && git switch - && git push origin other",
      "git commit -m x && git switch -c feat && git push origin feat",
      "git commit -m x && git branch -m feat && git push origin feat",
      "git commit -m x && git push --all",
      "gh stack sync",
      "gh stack rebase && gh stack push",
      "cd sub && git commit -m x && cd .. && git push",
      "git commit -m x && git -C sub push origin HEAD",
      "git checkout --detach && git commit -m x && git push origin HEAD:x",
    ])
      assert.match((await repo.ask(command)).reason ?? "", /別々のコマンドに分ける/u, command);
    for (const command of [
      "git commit -m x && git push origin other",
      "git switch other && git commit -m x && git switch work && git push",
      "git commit -m x && git reset --hard origin/main && git push",
      "git push && git commit -m x",
    ])
      assert.deepEqual(await repo.ask(command), { reason: null, urls: [] }, command);
  });

  it("commit を作らずに移る形は、移った先の commit を見る", async () => {
    const repo = clone();
    repo.git("switch", "-q", "-c", "next");
    repo.commit();
    repo.record();
    repo.git("switch", "-q", "work");
    for (const command of [
      "git checkout -- local-ci.json && git push",
      "git checkout local-ci.json && git push",
      "git switch -c x && git push -u origin x",
      "git switch next && git push origin work",
    ])
      assert.ok((await repo.ask(command)).reason?.includes(repo.head.slice(0, 7)), command);
    assert.equal((await repo.ask("git switch next && git push")).reason, null);
    repo.git("switch", "-q", "next");
    assert.notEqual((await repo.ask("git checkout - && git push")).reason, null);
    assert.equal((await repo.ask("git switch nowhere && git push")).reason, null);
  });

  it("送る ref がいくつあっても、Worker に聞くのはリポジトリごとに 1 回", async () => {
    const repo = clone();
    repo.git("branch", "other");
    const answer = () => Response.json({ mode: "off" });
    assert.equal((await repo.ask("git push origin work other", { answer })).urls.length, 1);
  });

  it("もう origin にある commit・知らない ref は、聞かずに通す", async () => {
    const repo = clone();
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    assert.deepEqual(await repo.ask("git push"), { reason: null, urls: [] });
    assert.deepEqual(await repo.ask("git push origin nothing"), { reason: null, urls: [] });
  });

  it("宣言を足す前の commit は、作業ツリーに宣言があっても、聞かずに通す", async () => {
    const repo = clone({ declared: false });
    repo.git("commit", "-q", "--allow-empty", "-m", "x");
    repo.git("branch", "old");
    writeFileSync(join(repo.dir, "local-ci.json"), "{}");
    repo.git("add", "-A");
    repo.commit();
    assert.deepEqual(await repo.ask("git push origin old"), { reason: null, urls: [] });
    assert.notEqual((await repo.ask("git push")).reason, null);
  });

  it("宣言が無い・URL が無いなら、聞かずに通す", async () => {
    assert.deepEqual(await clone({ declared: false }).ask("git push"), {
      reason: null,
      urls: [],
    });
    assert.deepEqual(await clone().ask("git push", { env: {} }), { reason: null, urls: [] });
  });

  it("off・台帳に無い・知らない値なら通す", async () => {
    const repo = clone();
    for (const answer of [
      () => Response.json({ mode: "off" }),
      () => Response.json({ mode: "on" }),
      () => new Response("", { status: 404 }),
    ])
      assert.equal((await repo.ask("git push", { answer })).reason, null);
  });

  it("2 つの入口が同じ道具の使用を見ても、断るのは先の 1 つだけ", async () => {
    const repo = clone();
    const answers = await Promise.all([1, 2].map(() => repo.ask("git push", { id: "toolu_1" })));
    assert.equal(answers.filter(({ reason }) => reason !== null).length, 1);
    assert.equal(answers.flatMap(({ urls }) => urls).length, 1);
    assert.notEqual((await repo.ask("git push", { id: "toolu_2" })).reason, null, "次の使用");
    assert.notEqual((await repo.ask("git push", { id: "../x" })).reason, null, "形の違う ID");
    assert.equal(existsSync(join(repo.dir, ".git/x.asked")), false);
  });
});

type Entry = { matcher: string; hooks: { command: string; timeout: number }[] };
/** hooks.json か settings.json の、このフックのコマンド */
function commandIn({ hooks }: { hooks: { PreToolUse: Entry[] } }) {
  const found = hooks.PreToolUse.filter(({ matcher }) => matcher === "Bash")
    .flatMap((group) => group.hooks)
    .filter(({ command }) => command.includes("/scripts/guard.mjs"));
  assert.equal(found.length, 1);
  return found[0]!;
}

describe("プラグインと settings.json の入口（local-ci）", () => {
  it("どちらも同じスクリプトを、終わらせるより長い期限で動かし、記録の無い push を断る", async () => {
    const server = createServer((request, response) => {
      response.statusCode = request.url === "/r/o/app/local-ci" ? 200 : 404;
      response.end('{"mode":"observe"}');
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const repo = clone();
    try {
      for (const path of [`${PLUGIN}/hooks/hooks.json`, ".claude/settings.json"]) {
        const { command, timeout } = commandIn(readJson(path) as never);
        assert.equal(timeout, 10, path);
        const child = spawn("/bin/sh", ["-c", command], {
          env: {
            PATH: process.env["PATH"],
            CLAUDE_PLUGIN_ROOT: join(ROOT, PLUGIN),
            CLAUDE_PROJECT_DIR: ROOT,
            FACTORY_WORKER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          },
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += String(chunk)));
        child.stdin.end(JSON.stringify({ cwd: repo.dir, tool_input: { command: "git push" } }));
        const [code] = (await once(child, "close")) as [number];
        assert.equal(code, 2, `${path}: ${stderr}`);
        assert.match(stderr, /記録が無い/u);
      }
    } finally {
      server.close();
    }
  });

  it("Worker に届かない・エラーを答える・入力が読めないときは、理由を出して通す", async () => {
    const repo = clone();
    const failing = () => new Response("", { status: 503 });
    await assert.rejects(repo.ask("git push", { answer: failing }), /503/u);
    for (const input of [
      "{",
      JSON.stringify({ cwd: repo.dir, tool_input: { command: "git push" } }),
    ]) {
      const env = { PATH: process.env["PATH"], FACTORY_WORKER_URL: "http://127.0.0.1:1" };
      const child = spawn(process.execPath, [GUARD], { env });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += String(chunk)));
      child.stdin.end(input);
      const [code] = (await once(child, "close")) as [number];
      assert.equal(code, 0);
      assert.match(stderr, /確かめられなかったので通します/u);
    }
  });

  it("配布元に載り、版はこのリポジトリの版と同じで、版の PR が一緒に上げる", () => {
    const { plugins } = readJson(".claude-plugin/marketplace.json") as {
      plugins: { name: string; source: string }[];
    };
    assert.equal(plugins.find(({ name }) => name === "local-ci")?.source, `./${PLUGIN}`);
    const path = `${PLUGIN}/.claude-plugin/plugin.json`;
    const { version } = readJson(path) as { version: string };
    assert.equal(version, (readJson(".release-please-manifest.json") as { ".": string })["."]);
    const config = readJson("release-please-config.json") as {
      packages: { ".": { "extra-files": { path: string }[] } };
    };
    assert.deepEqual(
      config.packages["."]["extra-files"].filter((file) => file.path === path),
      [{ type: "json", path, jsonpath: "$.version" }],
    );
  });
});
