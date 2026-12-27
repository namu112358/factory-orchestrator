import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// @ts-expect-error: プラグインは依存を持たない .mjs（型の宣言は無い）
import * as fallback from "../../.claude/hooks/factory-pull/scripts/fallback.mjs";
// @ts-expect-error: 同上
import { createsPull, refusal } from "../../.claude/hooks/factory-pull/scripts/guard.mjs";
// @ts-expect-error: 同上
import { openPull } from "../../.claude/hooks/factory-pull/scripts/open-pull.mjs";

const { allowGh, forbidGh, ghAllowed } = fallback;
const GUARD = fileURLToPath(
  new URL("../../.claude/hooks/factory-pull/scripts/guard.mjs", import.meta.url),
);
const OPEN_PULL = fileURLToPath(
  new URL("../../.claude/hooks/factory-pull/scripts/open-pull.mjs", import.meta.url),
);
const HOOKS = fileURLToPath(
  new URL("../../.claude/hooks/factory-pull/hooks/hooks.json", import.meta.url),
);
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const scratch = () => mkdtempSync(join(tmpdir(), "factory-pull-test-"));
const env = { FACTORY_WORKER_URL: "https://worker.example/", CLAUDE_CODE_SESSION_ID: "s-1" };

describe("PR を作るコマンドの見分け", () => {
  it("PR を作るものを見つける", () => {
    for (const command of [
      "gh pr create --fill",
      "cd app && GH_TOKEN=x gh pr create \\\n  --fill",
      "gh api repos/o/r/pulls -f title=x -f head=y",
      "gh api -X POST 'repos/o/r/pulls' --input body.json",
      "gh api \\\n  --method POST /repos/o/r/pulls",
    ])
      assert.equal(createsPull(bash(command)), true, command);
    assert.equal(createsPull({ tool_name: "mcp__github__create_pull_request" }), true);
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
      assert.equal(createsPull(bash(command)), false, command);
    assert.equal(createsPull(bash("cat <<EOF\nx\nEOF\ngh pr create")), true);
    assert.equal(createsPull(bash("cat <<< foo\ngh pr create")), true);
    const { matcher } = JSON.parse(readFileSync(HOOKS, "utf8")).hooks.PreToolUse[0];
    for (const [name, found] of [
      ["mcp__github__create_pull_request", true],
      ["mcp__github__create_pull_request_review", false],
      ["mcp__github__create_pull_request_with_copilot", false],
    ] as const) {
      assert.equal(new RegExp(matcher, "u").test(name), found, name);
      assert.equal(createsPull({ tool_name: name }), found, name);
    }
  });
});

describe("案内", () => {
  const asked = (over: object = {}) =>
    refusal(bash("gh pr create"), {
      env: { ...env, FACTORY_PULL_STATE_DIR: scratch() },
      now: Date.now(),
      claimed: false,
      ...over,
    });

  it("Worker のある環境では、スクリプトの場所を添えて止める", () => {
    assert.match(asked(), /scripts\/open-pull\.mjs/u);
  });

  it("Worker の無い環境と、AI の回では止めない", () => {
    assert.equal(asked({ env: {} }), null);
    assert.equal(asked({ claimed: true }), null);
  });

  it("bot の名前で作れなかった後は通し、時間がたてばまた止める", () => {
    const place = { ...env, FACTORY_PULL_STATE_DIR: scratch() };
    allowGh(place);
    assert.equal(asked({ env: place }), null);
    const old = (Date.now() - 11 * 60_000) / 1000;
    utimesSync(join(place.FACTORY_PULL_STATE_DIR, "s-1"), old, old);
    assert.equal(ghAllowed(place, Date.now()), false);
  });

  it("スクリプトとフックの TMPDIR が違っても、gh を通す", () => {
    const place = { ...process.env, ...env, CLAUDE_CODE_SESSION_ID: `test-${process.pid}` };
    const run = (script: string, over: object, args: string[] = []) =>
      spawnSync(process.execPath, [script, ...args], {
        input: JSON.stringify(bash("gh pr create")),
        encoding: "utf8",
        env: { ...place, FACTORY_CLAIM_FILE: join(scratch(), "none.json"), ...over },
      }).status;
    const other = scratch();
    const file = join(other, "body.md");
    writeFileSync(file, "本文");
    try {
      assert.equal(run(GUARD, {}), 2);
      const args = ["--title", "題", "--body-file", file];
      assert.equal(run(OPEN_PULL, { TMPDIR: other, FACTORY_WORKER_URL: "" }, args), 3);
      assert.equal(run(GUARD, {}), 0);
    } finally {
      forbidGh(place);
    }
  });

  it("コマンドとして流すと、終了コード 2 で断る", () => {
    const run = (command: string) =>
      spawnSync(process.execPath, [GUARD], {
        input: JSON.stringify(bash(command)),
        encoding: "utf8",
        env: {
          ...process.env,
          ...env,
          FACTORY_PULL_STATE_DIR: scratch(),
          FACTORY_CLAIM_FILE: join(scratch(), "none.json"),
        },
      }).status;
    assert.equal(run("gh pr create"), 2);
    assert.equal(run("git status"), 0);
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
    const place = { FACTORY_PULL_STATE_DIR: scratch(), ...(over.env ?? env) };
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
    return { code: result.code, text: result.text, sent, place };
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

  it("502 は流し直す", async () => {
    const { code, sent } = await ask([
      [502, "pr-create-failed"],
      [200, "{}"],
    ]);
    assert.deepEqual([code, sent.length], [0, 2]);
  });

  it("gh で作ってよい失敗（3）と、作ってはいけない失敗（1）を分ける", async () => {
    for (const [status, text, code] of [
      [400, "bad-shape", 1],
      [409, "held-by-ai", 1],
      [502, "director-unavailable", 1],
      [401, "", 3],
      [404, "", 3],
      [502, "pr-create-failed", 3],
      [503, "not-live", 3],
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
    assert.deepEqual([unknown.code, ghAllowed(unknown.place, Date.now())], [3, true]);
  });

  it("clone を読めなければ、gh で作れるようにする", async () => {
    const { code, place } = await ask([[200, "{}"]], { clone: false });
    assert.deepEqual([code, ghAllowed(place, Date.now())], [3, true]);
  });

  it("gh で作ってよい印は、次に 3 以外で終われば消える", async () => {
    const { place } = await ask([[404, ""]]);
    assert.equal(ghAllowed(place, Date.now()), true);
    await ask([[409, "held-by-ai"]], { env: place });
    assert.equal(ghAllowed(place, Date.now()), false);
  });

  it("Worker が答えなければ、時間で諦めて gh で作れるようにする", async () => {
    const file = join(scratch(), "body.md");
    writeFileSync(file, "本文");
    const place = { ...env, FACTORY_PULL_STATE_DIR: scratch() };
    let signal: unknown;
    const result = await openPull(["--title", "題", "--body-file", file], place, {
      git: (...args: string[]) => (args[0] === "remote" ? "http://proxy/git/o/r.git" : "work"),
      fetch: (_url: string, init: { signal: unknown }) => {
        signal = init.signal;
        return Promise.reject(new DOMException("timeout", "TimeoutError"));
      },
    });
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual([result.code, ghAllowed(place, Date.now())], [3, true]);
  });

  it("本文のファイルが無ければ、直させる", async () => {
    const none = join(scratch(), "none.md");
    const args = ["--title", "題", "--body-file", none];
    const result = await openPull(args, { FACTORY_PULL_STATE_DIR: scratch() }, {});
    assert.equal(result.code, 1);
  });
});
