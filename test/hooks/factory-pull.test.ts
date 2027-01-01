import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// @ts-expect-error: 同上
import { findPull } from "../../.claude/hooks/factory-pull/scripts/command.mjs";
// @ts-expect-error: プラグインは依存を持たない .mjs（型の宣言は無い）
import * as guard from "../../.claude/hooks/factory-pull/scripts/guard.mjs";
// @ts-expect-error: 同上
import { openPull } from "../../.claude/hooks/factory-pull/scripts/open-pull.mjs";

const { refusal } = guard;
const GUARD = fileURLToPath(
  new URL("../../.claude/hooks/factory-pull/scripts/guard.mjs", import.meta.url),
);
const HOOKS = new URL("../../.claude/hooks/factory-pull/hooks/hooks.json", import.meta.url);
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const MCP_PULL = "mcp__github__create_pull_request";
/** 記号や空白のあるコネクタの名前は `_` に替わり、区切りの前にも `_` が並ぶ */
const MCP_PULL_ODD = "mcp__GitHub__work___create_pull_request";
/** hooks.json の matcher と同じ形 */
const PULL_MATCHER = /^mcp__.*__create_pull_request$/u;
const mcp = (tool_input: object, tool_name = MCP_PULL) => ({ tool_name, tool_input });
/** 作る先。名指しは owner/name、場所はパス、読めなければ "?"、作らなければ null */
function pullAt(command: string): string | null {
  const found = findPull(command, "/work");
  return found === null ? null : (found.name ?? found.dir ?? "?");
}
const createsPull = (command: string) => pullAt(command) !== null;
const scratch = () => mkdtempSync(join(tmpdir(), "factory-pull-test-"));
const env = { FACTORY_WORKER_URL: "https://worker.example/", CLAUDE_CODE_SESSION_ID: "s-1" };

const PLUGIN_JSON = ".claude/hooks/factory-pull/.claude-plugin/plugin.json";
const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));

describe("プラグインの版", () => {
  it("このリポジトリの版と同じ", () => {
    const plugin = readJson(PLUGIN_JSON) as { version?: string };
    const manifest = readJson(".release-please-manifest.json") as { ".": string };
    assert.equal(
      plugin.version,
      manifest["."],
      "版が食い違う。実装の途中で次の版が出たなら、main を取り込んで値を合わせる",
    );
  });

  it("版の PR が一緒に上げる", () => {
    const config = readJson("release-please-config.json") as {
      packages: { ".": { "extra-files"?: unknown[] } };
    };
    assert.deepEqual(
      config.packages["."]["extra-files"]?.filter(
        (file) => (file as { path?: string }).path === PLUGIN_JSON,
      ),
      [{ type: "json", path: PLUGIN_JSON, jsonpath: "$.version" }],
    );
  });
});

describe("PR を作るコマンドの見分け", () => {
  it("PR を作るものを見つける", () => {
    for (const command of [
      "gh pr create --fill",
      "cd app && GH_TOKEN=x gh pr create \\\n  --fill",
      "gh api repos/o/r/pulls -f title=x -f head=y",
      "gh api -X POST 'repos/o/r/pulls' --input body.json",
      "gh api \\\n  --method POST /repos/o/r/pulls",
    ])
      assert.equal(createsPull(command), true, command);
  });

  it("読むだけ・PR を直すだけ・文に出てくるだけのものは見つけない", () => {
    for (const command of [
      "gh pr view 1",
      "gh api repos/o/r/pulls",
      "gh api -X GET repos/o/r/pulls -f state=open",
      "gh api -X PATCH repos/o/r/pulls/1 -f title=x",
      "gh api repos/o/r/pulls/1/comments -f body=x",
      'git commit -m "gh pr create を止める"',
      "cat > /tmp/b.md <<'EOF'\ngh pr create\nEOF\nls",
    ])
      assert.equal(createsPull(command), false, command);
    assert.equal(createsPull("cat <<EOF\nx\nEOF\ngh pr create"), true);
    assert.equal(createsPull("cat <<< foo\ngh pr create"), true);
  });
});

describe("PR を作る先", () => {
  const check = (cases: readonly (readonly [string, string | null])[]) => {
    for (const [command, at] of cases) assert.equal(pullAt(command), at, command);
  };

  it("名指しを読む", () => {
    check([
      ["cd app && gh pr create -R x/y", "x/y"],
      ["(gh pr create --repo=github.com/x/y)", "x/y"],
      ["gh pr -R x/y create", "x/y"],
      ["gh pr create -R https://github.com/x/y.git", "x/y"],
      ["GH_REPO=x/y gh pr create", "x/y"],
      ["gh pr create -dR x/y", "x/y"],
      ["gh api -X POST 'repos/x/y/pulls' --input b.json", "x/y"],
      ['gh pr create --title "a; b & c" --repo x/y', "x/y"],
      ['gh pr create --body "1\n2" --repo x/y', "x/y"],
      ['gh pr create --body "$(cat <<\'EOF\'\nit\'s "x" -R a/b\nEOF\n)" --repo x/y && ls', "x/y"],
    ]);
  });

  it("名指しが無ければ、その前に cd した先を読む", () => {
    check([
      ["gh pr create --fill", "/work"],
      ["case $x in\r\na) gh pr create ;;\nesac", "/work"],
      ["gh pr list -R x/y; gh pr create", "/work"],
      ['gh pr create --title "-R x/y の直し"', "/work"],
      ["gh api repos/{owner}/{repo}/pulls -f head=y", "/work"],
      ["cd app && git push && gh pr create", "/work/app"],
      ['cd "/other dir" && url=$(gh pr create)', "/other dir"],
      ["cd app; gh pr create; cd ..", "/work/app"],
      ["pushd app && gh pr create", "/work/app"],
      ["pushd app; popd; gh pr create", "?"],
      ["gh pr create --body 'x\ncd app\n' && cd /b", "/work"],
      ["(cd app && ls); gh pr create", "/work"],
      ["# it's\ngh pr create", "/work"],
      ['echo "$(cd app && gh pr create)"', "/work/app"],
    ]);
  });

  it("変数で渡した先は、今の場所と取り違えず、読めないと答える", () => {
    check([
      ['gh pr create -R "$R"', "?"],
      ['cd "$DIR" && gh pr create', "?"],
      ["cd $(pwd) && gh pr create", "?"],
      ["gh api repos/$R/pulls -f head=y", null],
      ["gh api repos/$O/$R/pulls -f head=y", "?"],
    ]);
  });
});

describe("案内", () => {
  /** answer: 台帳を聞いた答え */
  const asked = async (over: object = {}, answer = new Response('{"installed":true}')) => {
    const urls: string[] = [];
    const reason = await refusal(bash("gh pr create -R o/r"), {
      env,
      claimed: false,
      fetch: (url: string) => {
        urls.push(url);
        return Promise.resolve(answer);
      },
      ...over,
    });
    return { reason, urls };
  };

  it("オーケストレーターの入っているリポジトリでは、スクリプトの場所を添えて止める", async () => {
    const { reason, urls } = await asked();
    assert.match(reason, /scripts\/open-pull\.mjs/u);
    assert.deepEqual(urls, ["https://worker.example/r/o/r/installed"]);
  });

  it("入っていないリポジトリ（台帳に無い・App を外した）では止めない", async () => {
    assert.equal((await asked({}, new Response("{}", { status: 404 }))).reason, null);
    assert.equal((await asked({}, new Response('{"installed":false}'))).reason, null);
  });

  it("名指しが無ければ origin のリポジトリを聞き、作る先を読めなければ聞かずに通す", async () => {
    const at = (command: string, origin: string) =>
      refusal(bash(command), {
        env,
        claimed: false,
        originOf: () => origin,
        fetch: (url: string) =>
          Promise.resolve(Response.json({ installed: url.includes("/r/o/here/") })),
      });
    assert.match(await at("gh pr create", "git@github.com:o/here.git\n"), /o\/here の clone/u);
    assert.equal(await at("gh pr create", ""), null);
    assert.equal(await at('gh pr create -R "$R"', "git@github.com:o/here.git"), null);
  });

  it("GitHub の MCP の PR 作りも、渡された owner と repo で gh と同じに判定する", async () => {
    const at = (input: object, status = 200, installed = true) => {
      const urls: string[] = [];
      const fetch = (url: string) => {
        urls.push(url);
        return Promise.resolve(Response.json({ installed }, { status }));
      };
      return refusal(input, { env, claimed: false, fetch }).then((reason: string | null) => ({
        reason,
        urls,
      }));
    };
    const pull = mcp({ owner: "o", repo: "r", title: "題", head: "work", base: "main" });
    const { reason, urls } = await at(pull);
    assert.match(reason ?? "", /scripts\/open-pull\.mjs/u);
    assert.deepEqual(urls, ["https://worker.example/r/o/r/installed"]);
    assert.equal((await at(mcp(pull.tool_input, MCP_PULL_ODD))).reason, reason);
    assert.equal((await at(pull, 200, false)).reason, null);
    assert.equal((await at(pull, 404)).reason, null);
    assert.match((await at(pull, 503)).reason ?? "", /時間をおいて/u);
    const silent = { reason: null, urls: [] };
    for (const input of [
      mcp({ repo: "r" }),
      mcp({ owner: "o", repo: "" }),
      mcp({ owner: "o", repo: "r/../x" }),
      mcp({ owner: "o", repo: "r" }, "mcp__github__list_pull_requests"),
    ])
      assert.deepEqual(await at(input), silent, JSON.stringify(input));
  });

  it("matcher は、どの名前のコネクタでも PR を作る道具だけに当たる", () => {
    const { hooks } = JSON.parse(readFileSync(HOOKS, "utf8")) as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const matchers = hooks.PreToolUse.filter((group) =>
      group.hooks.some((hook) => hook.command.includes("guard.mjs")),
    ).map((group) => group.matcher);
    assert.deepEqual(matchers, ["Bash", PULL_MATCHER.source]);
    for (const name of [MCP_PULL, MCP_PULL_ODD, "mcp__claude_ai_GitHub__create_pull_request"])
      assert.ok(PULL_MATCHER.test(name), name);
    for (const name of ["create_pull_request_with_copilot", "pull_request_read"])
      assert.equal(PULL_MATCHER.test(`mcp__github__${name}`), false, name);
  });

  it("Worker に届かない・時間切れ・5xx・答えに真偽値の installed が無いなら、PR 作りだけを断り、流し直させる", async () => {
    const failures = [
      () => Promise.reject(new TypeError("fetch failed")),
      () => Promise.reject(new DOMException("timeout", "TimeoutError")),
      () => Promise.resolve(new Response("", { status: 500 })),
      () => Promise.resolve(Response.json({})),
      () => Promise.resolve(Response.json({ installed: "true" })),
    ];
    for (const fetch of failures) {
      const place = { env, claimed: false, fetch };
      assert.match(await refusal(bash("gh pr create -R o/r"), place), /時間をおいて.*流し直す/u);
      assert.equal(await refusal(bash("gh pr view 1 -R o/r"), place), null);
      assert.equal(await refusal(bash("git push"), place), null);
    }
  });

  it("環境の URL にリポジトリの頭まで入っていても、作る先のリポジトリを聞く", async () => {
    const url = "https://worker.example/r/x/y/";
    const { reason, urls } = await asked({ env: { FACTORY_WORKER_URL: url } });
    assert.notEqual(reason, null);
    assert.deepEqual(urls, ["https://worker.example/r/o/r/installed"]);
  });

  it("Worker の無い環境と、AI の回では、聞きもしない", async () => {
    assert.deepEqual(await asked({ env: {} }), { reason: null, urls: [] });
    assert.deepEqual(await asked({ claimed: true }), { reason: null, urls: [] });
  });
});

describe("フックとして流す", () => {
  let server: Server;
  let worker = "";
  before(async () => {
    server = createServer((request, response) => {
      response.statusCode = request.url === "/r/o/broken/installed" ? 503 : 200;
      response.end('{"installed":true}');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    worker = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const run = async (from: string | object, claim = join(scratch(), "none.json")) => {
    const input = typeof from === "string" ? bash(from) : from;
    const child = spawn(process.execPath, [GUARD], {
      env: { ...process.env, FACTORY_WORKER_URL: worker, FACTORY_CLAIM_FILE: claim },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.end(JSON.stringify(input));
    const [code] = await once(child, "exit");
    return code as number;
  };

  it("終了コード 2 で断り、入っているかを聞けなくても PR 作りだけは断る", async () => {
    assert.equal(await run("gh pr create -R o/r"), 2);
    assert.equal(await run("gh pr create -R o/broken"), 2);
    assert.equal(await run(mcp({ owner: "o", repo: "r" })), 2);
    assert.equal(await run("git status"), 0);
  });

  it("自分が置いた /claim の答えがあれば通し、シンボリックリンクなら断る", async () => {
    const claim = join(scratch(), "claim.json");
    writeFileSync(claim, "{}");
    assert.equal(await run("gh pr create -R o/r", claim), 0);
    const link = join(scratch(), "claim.json");
    symlinkSync(claim, link);
    assert.equal(await run("gh pr create -R o/r", link), 2);
  });
});

describe("PR を頼む", () => {
  /** answers: Worker の答えを順に。尽きたら最後のものを返す */
  async function ask(
    answers: [number, string][],
    over: { pushed?: boolean; clone?: boolean; env?: Record<string, string> } = {},
  ) {
    const file = join(scratch(), "body.md");
    writeFileSync(file, "本文");
    const place = over.env ?? env;
    const sent: { url: string; body: unknown }[] = [];
    const result = await openPull(["--title", "題", "--body-file", file], place, {
      git: (...args: string[]) => {
        if (over.clone === false) throw new Error("not a git repository");
        if (args[0] === "symbolic-ref") return "work";
        if (args[0] === "ls-remote") return over.pushed === false ? "" : "sha";
        return "http://proxy/git/o/r.git";
      },
      fetch: (url: string, init: { body: string }) => {
        const [status, text] = answers[Math.min(sent.length, answers.length - 1)] ?? [500, ""];
        sent.push({ url, body: JSON.parse(init.body) });
        return Promise.resolve(new Response(text, { status }));
      },
      sleep: () => Promise.resolve(),
    });
    return { code: result.code, text: result.text, sent };
  }

  it("origin のリポジトリの口に送る", async () => {
    const { code, sent } = await ask([[200, "{}"]]);
    assert.equal(code, 0);
    assert.deepEqual(sent, [
      {
        url: "https://worker.example/r/o/r/pull",
        body: { title: "題", body: "本文", head: "work", session_id: "s-1" },
      },
    ]);
  });

  it("環境の URL にリポジトリの頭まで入っていても、重ねて足さない", async () => {
    const place = { ...env, FACTORY_WORKER_URL: "https://worker.example/r/x/y" };
    const { sent } = await ask([[200, "{}"]], { env: place });
    assert.equal(sent[0]?.url, "https://worker.example/r/o/r/pull");
  });

  it("502 は流し直す", async () => {
    const { code, sent } = await ask([
      [502, "pr-create-failed"],
      [200, "{}"],
    ]);
    assert.deepEqual([code, sent.length], [0, 2]);
  });

  it("直せる失敗（1）・この環境では作れない（3）・入っていない（4）を分ける", async () => {
    for (const [status, text, code] of [
      [400, "bad-shape", 1],
      [409, "held-by-ai", 1],
      [502, "director-unavailable", 1],
      [401, "", 3],
      [404, "", 4],
      [502, "pr-create-failed", 3],
      [503, "not-live", 4],
      [503, "no-app", 3],
    ] as const)
      assert.equal((await ask([[status, text]])).code, code, `${status} ${text}`);
    assert.equal((await ask([], { env: {} })).code, 3);
  });

  it("push 忘れは、直させる", async () => {
    const { code, text } = await ask([[502, "pr-create-failed"]], { pushed: false });
    assert.equal(code, 1);
    assert.match(text, /push してから/u);
    const later = await ask(
      [
        [502, "director-unavailable"],
        [502, "director-unavailable"],
        [502, "pr-create-failed"],
      ],
      { pushed: false },
    );
    assert.equal(later.code, 1);
    // origin に push できない、台帳に無いリポジトリでは gh で作れる
    const unknown = await ask([[404, ""]], { pushed: false });
    assert.equal(unknown.code, 4);
  });

  it("clone を読めなければ、この環境では作れないと答える", async () => {
    assert.equal((await ask([[200, "{}"]], { clone: false })).code, 3);
  });

  it("作れなければ、理由と次にすることを答え、gh で作らせない", async () => {
    const unset = await ask([], { env: {} });
    assert.match(unset.text, /FACTORY_WORKER_URL.*が無い\n/u);
    for (const { text } of [
      unset,
      await ask([[401, "bad-key"]]),
      await ask([[409, "held-by-ai"]]),
      await ask([[502, "director-unavailable"]]),
      await ask([[502, "pr-create-failed"]]),
    ])
      assert.match(text, /gh や GitHub のコネクタで(?:は作らない|も作らず).*頼んだ人に伝える/u);
    assert.match((await ask([[401, "bad-key"]])).text, /^HTTP 401: bad-key\n/u);
    assert.match((await ask([[400, "bad-shape"]])).text, /^HTTP 400: bad-shape\n.*直して流し直す/u);
  });

  it("前の版の、gh を通す印を付けても見つける", () => {
    assert.equal(createsPull("cd app && FACTORY_PULL_USE_GH=1 gh pr create --fill"), true);
  });

  it("Worker が答えなければ、時間で諦めて、次にすることを答える", async () => {
    const file = join(scratch(), "body.md");
    writeFileSync(file, "本文");
    let signal: unknown;
    const result = await openPull(["--title", "題", "--body-file", file], env, {
      git: (...args: string[]) => (args[0] === "remote" ? "http://proxy/git/o/r.git" : "work"),
      fetch: (_url: string, init: { signal: unknown }) => {
        signal = init.signal;
        return Promise.reject(new DOMException("timeout", "TimeoutError"));
      },
    });
    assert.ok(signal instanceof AbortSignal);
    assert.equal(result.code, 3);
    assert.match(result.text, /届かない.*\n.*頼んだ人に伝える/u);
  });

  it("本文のファイルが無ければ、直させる", async () => {
    const none = join(scratch(), "none.md");
    const args = ["--title", "題", "--body-file", none];
    const result = await openPull(args, env, {});
    assert.equal(result.code, 1);
  });
});
