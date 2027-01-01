import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  decide,
  DENY_REASON,
  isOutward,
  originRepository,
  ownerBody,
  splitCommands,
  // @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
} from "../../.claude/hooks/owner-guard.mjs";
import { promiseOf } from "../../src/flow/core/promise.ts";

const HOOK = join(import.meta.dirname, "..", "..", ".claude", "hooks", "owner-guard.mjs");
const KEY = "test-claim-key-not-real";
const RUN_TOKEN = "test-run-token-not-real";
/** 試験は、手元の /tmp/claim.json を読まない */
const NO_CLAIM_FILE = join(tmpdir(), "owner-guard-no-claim", "claim.json");
const noClaim = () => null;

const bash = (command: string, extra: Record<string, unknown> = {}) => ({
  hook_event_name: "PreToolUse",
  session_id: "hook-session-1",
  tool_name: "Bash",
  tool_input: { command, description: "x" },
  tool_use_id: "toolu_test",
  ...extra,
});

/** 偽の Worker。session_id ごとに答えを決める。slow: 答えるまで待つミリ秒 */
type Seen = {
  path: string;
  key: string | undefined;
  token: string | undefined;
  auth: string | undefined;
  body: unknown;
};
function fakeFactory(
  answers: Record<string, string>,
  opts: { slow?: number; status?: number } = {},
) {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw) as { session_id: string; env_session_id?: string };
      seen.push({
        path: req.url ?? "",
        key: req.headers["x-factory-claim-key"] as string | undefined,
        token: req.headers["x-factory-done-token"] as string | undefined,
        auth: req.headers.authorization,
        body,
      });
      const ids = [body.session_id, body.env_session_id].filter(Boolean) as string[];
      const found = ids.map((id) => answers[id]).find(Boolean) ?? "unknown";
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(opts.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ owner: found }));
      }, opts.slow ?? 0);
    });
  });
  return {
    seen,
    start: () =>
      new Promise<string>((resolve) =>
        server.listen(0, "127.0.0.1", () =>
          resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
        ),
      ),
    stop: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function runHook(input: unknown, hookEnv: Record<string, string>, script = HOOK) {
  return new Promise<{ code: number | null; out: string; err: string; ms: number }>((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env,
        FACTORY_WORKER_URL: "",
        FACTORY_CLAIM_KEY: "",
        CLAUDE_CODE_SESSION_ID: "",
        FACTORY_CLAIM_FILE: NO_CLAIM_FILE,
        ...hookEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err, ms: Date.now() - started }));
    child.stdin.end(JSON.stringify(input));
  });
}

describe("外へ送るコマンドの見分け（isOutward）", () => {
  it("シェルの -c を、ほかの選択肢とまとめても・間に選択肢があっても、中のコマンドを見る", () => {
    for (const shell of [
      "bash -lc",
      "sh -ec",
      "bash -l -c",
      "bash -ce",
      "bash -c -e",
      "bash -c +x",
      "bash -c --",
      "/bin/bash -lc",
      "env X=1 bash -lc",
      // 値を取る選択肢の値を、コマンドの文字列と取り違えない
      "bash -eo pipefail -c",
      "bash -co pipefail",
      "bash -oc pipefail",
      "bash -c -o pipefail",
      "bash -c +o pipefail",
      "bash -cO extglob",
      "bash -coo pipefail nounset",
      "bash +x -c",
      "bash --rcfile x -c",
      "bash --init-file x -c",
      "bash -c --rcfile x",
      // bash は、長い選択肢を - 1 つでも受ける
      "bash -norc -c",
      "bash -rcfile x -c",
      // -c に見える語が、前の選択肢の値や名前
      "bash --rcfile -coo -c",
      "bash --init-file -coo -c",
      "zsh -ocorrect -c",
    ]) {
      for (const inner of ["git push", "gh pr edit 3"]) {
        const command = `${shell} "${inner}"`;
        assert.equal(isOutward(command), true, command);
      }
    }
  });

  it("シェルの長い選択肢を -c と取り違えない・送らない中身は外へ送らない", () => {
    for (const c of [
      'bash --rcfile "git push"',
      'bash --norc "git push"',
      'bash -l "git push"',
      'bash -C "git push"',
      'bash -lc "pnpm test"',
      'bash -lc "echo x" "git push"',
      "bash -lc",
      "bash -co pipefail",
    ]) {
      assert.equal(isOutward(c), false, c);
    }
  });

  it("git push・PR を作る・変える gh・書き込みの gh api は、外へ送るもの", () => {
    for (const c of [
      "git push",
      "git push -u origin issue-65-owner-guard",
      "/usr/bin/git push origin HEAD",
      "git -C ../repo -c push.default=current push",
      "cd x && git push",
      "npm test; git push origin a",
      "GIT_TRACE=1 git push",
      "env GIT_TRACE=1 timeout 30 git push",
      "(cd x; git push)",
      'echo "$(git push 2>&1)"',
      "echo `git push`",
      "bash -c 'git push origin a'",
      'sh -c "cd x && git push"',
      "eval git push",
      "gh pr create --draft --title t --body b",
      "gh pr edit 3 --body b",
      "gh pr ready 3",
      "gh pr merge 3",
      "gh pr comment 3 --body b",
      "gh -R o/r pr create",
      "gh api repos/o/r/pulls -f title=t -f head=a -f base=b",
      "gh api repos/o/r/pulls -Ftitle=t",
      "gh api -X PATCH repos/o/r/pulls/3 -f body=b",
      "gh api --method=POST repos/o/r/issues/3/comments --input body.json",
      "gh api -XPUT repos/o/r/pulls/3/ccr/auto_merge",
      "gh api graphql -f query='mutation { x }'",
      // gh stack（gh-stack）は中で push・PR の作成・マージ・Stack の変更をする
      "gh stack push",
      "gh stack submit --auto",
      "gh stack sync --prune",
      "gh stack link 632 635",
      "gh stack merge 42 --yes",
      "gh stack unstack",
      "gh -R o/r stack unstack 7",
      "gh-stack push",
      "~/.local/share/gh/extensions/gh-stack/gh-stack submit --auto",
      // シェルの予約語の後ろ・値を取る包む語の選択肢の後ろ
      "if npm test; then git push origin HEAD; fi",
      "for id in 1 2; do gh api -X POST repos/o/r/pulls/3/comments/1/replies -f body=x; done",
      "while true; do git push && break; done",
      "{ git push; }",
      "! git push",
      "env -u X git push",
      "timeout -s KILL 30 git push",
      "nice -n 10 git push",
      // ヒアドキュメントの中身も、行ごとのコマンドとして見る（多めに見つけるほうに倒す）
      "bash <<'X'\ngit push\nX",
      "cat <<'X'\ngit push\nX",
    ]) {
      assert.equal(isOutward(c), true, c);
    }
  });

  it("語を引数や文字列の中に含むだけのコマンド・読むだけのコマンドは、外へ送らない（Worker に聞かない）", () => {
    for (const c of [
      "ls",
      "",
      "git status",
      "git log --grep=push",
      "git commit -m 'then git push'",
      'git commit -m "git push する前に gh pr create"',
      'echo "git push"',
      "echo git push",
      "grep -rn 'gh pr create' docs",
      'rg "git push" .claude',
      "gh pr view 3",
      "gh pr list",
      "gh pr checks 3",
      "gh api repos/o/r/pulls/3",
      "gh api -X GET search/issues -f q=x",
      "gh stack view --json",
      "gh stack unstack --local",
      "gh stack rebase --upstack",
      "gh stack init auth api",
      "gh stack checkout 7",
      "gh-stack view",
      "gh-stack unstack --local",
      "npm run push",
      "git-push",
      "gitpush",
    ]) {
      assert.equal(isOutward(c), false, c);
    }
  });
});

describe("コマンドの分け方（splitCommands）", () => {
  const splits = (cases: [string, string[][]][]) => {
    for (const [text, commands] of cases) assert.deepEqual(splitCommands(text), commands, text);
  };

  it("'…' の中の置き換えは区切らない", () => {
    splits([
      ["echo '$(x y)'", [["echo", "$(x y)"]]],
      ["echo '`x y`'", [["echo", "`x y`"]]],
    ]);
  });

  it('"…" の中でも、置き換えは区切る。閉じたら、外の引用符に戻る', () => {
    splits([
      ['echo "a $(x y) b"', [["echo", "a "], ["x", "y"], [" b"]]],
      ['echo "a `x y` b"', [["echo", "a "], ["x", "y"], [" b"]]],
      [
        `echo "x$(echo 'y)' )z" w`,
        [
          ["echo", "x"],
          ["echo", "y)"],
          ["z", "w"],
        ],
      ],
    ]);
  });

  it("置き換えの中の置き換えも、1 つのコマンドにする", () => {
    splits([["echo $(echo `x y`)", [["echo"], ["echo"], ["x", "y"]]]]);
  });

  it(String.raw`逃がした字は語に入れ、行をまたぐ \ は消してつなぐ`, () => {
    splits([
      [String.raw`echo a\ b`, [["echo", "a b"]]],
      [String.raw`echo "a\"b"`, [["echo", 'a"b']]],
      ["x y\\\nz", [["x", "yz"]]],
      ["x y\\", [["x", "y\\"]]],
    ]);
  });

  it("空の引用符も、1 つの語として残す", () => {
    splits([["echo ''", [["echo", ""]]]]);
  });

  it("閉じ忘れや余りの括弧があっても、落ちずに中のコマンドを返す", () => {
    splits([
      ["x y)", [["x", "y"]]],
      [
        'echo "$(x y',
        [
          ["echo", ""],
          ["x", "y"],
        ],
      ],
    ]);
  });
});

describe("Worker に聞く ID（ownerBody）", () => {
  it("フックの入力の session_id と、環境変数 CLAUDE_CODE_SESSION_ID を送る。同じなら 1 つ", () => {
    assert.deepEqual(ownerBody({ session_id: "a" }, {}), { session_id: "a" });
    assert.deepEqual(ownerBody({ session_id: "a" }, { CLAUDE_CODE_SESSION_ID: "a" }), {
      session_id: "a",
    });
    assert.deepEqual(ownerBody({ session_id: "a" }, { CLAUDE_CODE_SESSION_ID: "b" }), {
      session_id: "a",
      env_session_id: "b",
    });
    assert.deepEqual(ownerBody({}, { CLAUDE_CODE_SESSION_ID: "b" }), { session_id: "b" });
    assert.equal(ownerBody({ session_id: "a b" }, {}), null);
  });
});

const answering = (owner: string) => {
  const calls: { url: string; init: { headers: Record<string, string>; body: string } }[] = [];
  const send = (url: string, init: (typeof calls)[number]["init"]) =>
    promiseOf(() => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: () => Promise.resolve({ owner }) };
    });
  return { calls, send };
};

describe("Worker に聞く先（/claim の答えの done_url の隣）", () => {
  const env = { FACTORY_WORKER_URL: "http://factory.invalid/", FACTORY_CLAIM_KEY: KEY };

  it("環境の URL に頭が無く、done_url が頭付きなら、頭付きの /owner に聞く（stale なら断る）", async () => {
    const claimed = () => ({
      claimed: true,
      issue: 7,
      run: 2,
      token: RUN_TOKEN,
      done_url: "http://factory.invalid/r/Acme/app.js/done",
    });
    const { calls, send } = answering("stale");
    const origin = () => "acme/app.js";
    const r = await decide(bash("git push"), { env, send, claim: claimed, origin });
    assert.deepEqual(r, { decision: "deny", asked: true });
    assert.equal(calls[0].url, "http://factory.invalid/r/acme/app.js/owner");
  });

  it("done_url が環境の URL の下の受け口でなければ、そこへ何も送らず、環境の URL に聞く", async () => {
    for (const done of [
      "http://evil.invalid/r/acme/app/done",
      "http://factory.invalid.evil.example/r/acme/app/done",
      "http://factory.invalid/r/acme/app/x/done",
      "http://factory.invalid/r/acme/done",
      "http://factory.invalid/other/acme/app/done",
      "http://factory.invalid/r/acme/app/done?x=1",
      "http://factory.invalid/r/acme/..%2Fapp/done",
      "http://factory.invalid/r/acme/other/done",
      42,
    ]) {
      const { calls, send } = answering("current");
      const claim = () => ({ claimed: true, issue: 7, run: 2, token: RUN_TOKEN, done_url: done });
      await decide(bash("git push"), { env, send, claim, origin: () => "acme/app" });
      assert.deepEqual(
        calls.map((c) => c.url),
        ["http://factory.invalid/owner"],
        String(done),
      );
    }
  });

  it("origin を読めない・形が合わないなら、環境の URL に聞く", async () => {
    for (const origin of [() => null, () => "acme/app/../x", () => "acme"]) {
      const { calls, send } = answering("current");
      const claim = () => ({
        claimed: true,
        issue: 7,
        run: 2,
        token: RUN_TOKEN,
        done_url: "http://factory.invalid/r/acme/app/done",
      });
      await decide(bash("git push"), { env, send, claim, origin });
      assert.equal(calls[0].url, "http://factory.invalid/owner");
    }
  });

  it("取れていない /claim の答えの done_url は使わない", async () => {
    const { calls, send } = answering("current");
    const claim = () => ({ claimed: false, done_url: "http://factory.invalid/r/acme/app/done" });
    await decide(bash("git push"), { env, send, claim, origin: () => "acme/app" });
    assert.equal(calls[0].url, "http://factory.invalid/owner");
  });

  it("環境の URL が頭付きの今の形なら、done_url があっても同じ受け口に聞く", async () => {
    const scoped = { ...env, FACTORY_WORKER_URL: "http://factory.invalid/r/acme/app" };
    const { calls, send } = answering("current");
    const claim = () => ({
      claimed: true,
      issue: 7,
      run: 2,
      token: RUN_TOKEN,
      done_url: "http://factory.invalid/r/acme/app/done",
    });
    await decide(bash("git push"), { env: scoped, send, claim, origin: () => "acme/app" });
    assert.equal(calls[0].url, "http://factory.invalid/r/acme/app/owner");
  });
});

describe("フックの判定（偽の Worker を関数で渡す）", () => {
  const env = { FACTORY_WORKER_URL: "http://factory.invalid/", FACTORY_CLAIM_KEY: KEY };
  it("stale なら断る。current・unknown なら通す。鍵は口のヘッダで送る", async () => {
    for (const [owner, decision] of [
      ["stale", "deny"],
      ["current", "pass"],
      ["unknown", "pass"],
    ]) {
      const { calls, send } = answering(owner);
      const r = await decide(bash("git push"), { env, send, claim: noClaim });
      assert.deepEqual(r, { decision, asked: true }, owner);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "http://factory.invalid/owner");
      assert.equal(calls[0].init.headers["x-factory-claim-key"], KEY);
      assert.equal(calls[0].init.headers.authorization, undefined);
      assert.deepEqual(JSON.parse(calls[0].init.body), { session_id: "hook-session-1" });
    }
  });

  it("外へ送らないコマンド・Bash でない道具は、Worker に聞かずに通す", async () => {
    for (const input of [
      bash("ls -la"),
      bash('echo "git push"'),
      { ...bash("git push"), tool_name: "Read" },
      null,
    ]) {
      const { calls, send } = answering("stale");
      assert.deepEqual(await decide(input, { env, send, claim: noClaim }), {
        decision: "pass",
        asked: false,
      });
      assert.equal(calls.length, 0);
    }
  });

  it("環境変数が片方でも無ければ、Worker に聞かずに通す", async () => {
    for (const e of [{}, { FACTORY_WORKER_URL: "http://x" }, { FACTORY_CLAIM_KEY: KEY }]) {
      const { calls, send } = answering("stale");
      assert.deepEqual(await decide(bash("git push"), { env: e, send, claim: noClaim }), {
        decision: "pass",
        asked: false,
      });
      assert.equal(calls.length, 0);
    }
  });

  it("取れた /claim の答えがあれば、回ごとの札と Issue・回で聞く（合言葉があれば、前の版の Worker のために一緒に送る）", async () => {
    const claimed = () => ({ claimed: true, issue: 7, run: 2, token: RUN_TOKEN });
    for (const [e, key] of [
      [env, KEY],
      [{ FACTORY_WORKER_URL: env.FACTORY_WORKER_URL }, undefined],
    ] as const) {
      const { calls, send } = answering("stale");
      const r = await decide(bash("git push"), { env: e, send, claim: claimed });
      assert.deepEqual(r, { decision: "deny", asked: true });
      assert.equal(calls[0].init.headers["x-factory-done-token"], RUN_TOKEN);
      assert.equal(calls[0].init.headers["x-factory-claim-key"], key);
      assert.deepEqual(JSON.parse(calls[0].init.body), {
        session_id: "hook-session-1",
        issue: 7,
        run: 2,
      });
    }
  });

  it("取れていない・形の合わない /claim の答えは使わず、合言葉で聞く", async () => {
    for (const c of [
      { claimed: false, action: "exit" },
      { claimed: true, issue: 7, run: 2 },
      { claimed: true, issue: 0, run: 2, token: RUN_TOKEN },
      "x",
    ]) {
      const { calls, send } = answering("current");
      await decide(bash("git push"), { env, send, claim: () => c });
      assert.equal(calls[0].init.headers["x-factory-claim-key"], KEY);
      assert.equal(calls[0].init.headers["x-factory-done-token"], undefined);
    }
  });

  it("Worker が落ちている・4xx/5xx・答えの形が違うときは通し、その旨を note に残す（鍵は出さない）", async () => {
    const sends = [
      () => Promise.reject(new TypeError("fetch failed")),
      () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }),
      () =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ owner: "maybe" }) }),
    ];
    for (const send of sends) {
      const r = await decide(bash("git push"), { env, send, claim: noClaim });
      assert.equal(r.decision, "pass");
      assert.equal(r.asked, true);
      assert.match(r.note, /通します/u);
      assert.doesNotMatch(r.note, new RegExp(KEY, "u"));
    }
  });
});

describe("レビューを頼むコメント（古い回でも通す 1 つだけの書き込み）", () => {
  const env = { FACTORY_WORKER_URL: "http://factory.invalid/", FACTORY_CLAIM_KEY: KEY };
  const mention = "@pullfrog review";
  const asking = (tools: unknown) => ({
    claimed: true,
    issue: 7,
    run: 2,
    token: RUN_TOKEN,
    tools,
  });
  const comment = (text = mention, pr = "12") =>
    `gh api -X POST "repos/{owner}/{repo}/issues/${pr}/comments" -f body="${text}"`;
  const decisionOf = async (command: string, claim: unknown = asking({ review: { mention } })) => {
    const { send } = answering("stale");
    return (await decide(bash(command), { env, send, claim: () => claim })).decision;
  };

  it("古い回でも、レビューを頼む文だけの PR へのコメント 1 つは通す", async () => {
    assert.equal(await decisionOf(comment()), "pass");
    assert.equal(await decisionOf(`${comment()}\n`), "pass");
  });

  it("古い回では、文か形が少しでも違うコメントと、ほかの書き込みを断る", async () => {
    for (const command of [
      comment("@pullfrog review "),
      comment("@pullfrog review please"),
      comment("@Pullfrog review"),
      comment("@pullfrog  review"),
      comment(""),
      comment("@pullfrog review$(git push)"),
      comment("@pullfrog review\n"),
      // 回の Issue・番号でないもの
      comment(mention, "7"),
      comment(mention, "012"),
      comment(mention, "12/../13"),
      comment(mention, "$PR"),
      // ほかのコマンドをつなげたもの
      `${comment()} && git push`,
      `${comment()}; git push`,
      `${comment()}\ngit push`,
      `${comment()} | gh api -X POST repos/o/r/issues --input -`,
      `git push && ${comment()}`,
      `X=1 ${comment()}`,
      `bash -c '${comment()}'`,
      // ほかの引数・ほかの先・ほかの操作
      `${comment()} -f title=x`,
      comment().replace("-f body", "-F body"),
      comment().replace("POST", "PATCH"),
      comment().replace("{owner}/{repo}", "o/r"),
      comment().replace("/comments", "/labels"),
      comment().replace("issues/12/comments", "issues/comments/12"),
      `gh pr comment 12 --body "${mention}"`,
      "git push",
      "gh pr edit 12 --body x",
    ]) {
      assert.equal(await decisionOf(command), "deny", command);
    }
  });

  it("頼む文が /claim の答えに無い・コメントの文の形でないなら、古い回のコメントを断る", async () => {
    for (const tools of [
      undefined,
      { review: null },
      { review: { mention: null } },
      { review: { mention: "" } },
      { review: { mention: 1 } },
      { review: { mention: "pullfrog review" } },
    ]) {
      assert.equal(await decisionOf(comment(), asking(tools ?? {})), "deny");
    }
    const shell = "@pullfrog $(git push)";
    assert.equal(await decisionOf(comment(shell), asking({ review: { mention: shell } })), "deny");
    assert.equal(
      await decisionOf(comment(), { ...asking({ review: { mention } }), claimed: false }),
      "deny",
    );
  });
});

describe("フックをプロセスとして動かす（偽の Worker を HTTP で立てる）", () => {
  const factory = fakeFactory({ "old-session": "stale", "live-session": "current" });
  let url = "";
  before(async () => {
    url = await factory.start();
  });
  after(() => factory.stop());

  it("stale: 終了コード 2、標準出力に PreToolUse の deny の JSON、標準エラーに理由。鍵は出さない", async () => {
    for (const command of ["git push -u origin a", "gh pr create --draft --title t --body b"]) {
      const r = await runHook(bash(command, { session_id: "old-session" }), {
        FACTORY_WORKER_URL: url,
        FACTORY_CLAIM_KEY: KEY,
      });
      assert.equal(r.code, 2, command);
      assert.deepEqual(JSON.parse(r.out), {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: DENY_REASON,
        },
      });
      assert.equal(r.err.trim(), DENY_REASON);
      assert.doesNotMatch(r.out + r.err, new RegExp(KEY, "u"));
    }
    const last = factory.seen.at(-1);
    assert.equal(last?.path, "/owner");
    assert.equal(last?.key, KEY);
  });

  it("環境変数の ID（CLAUDE_CODE_SESSION_ID）のほうが stale でも断る", async () => {
    const r = await runHook(bash("git push", { session_id: "other" }), {
      FACTORY_WORKER_URL: url,
      FACTORY_CLAIM_KEY: KEY,
      CLAUDE_CODE_SESSION_ID: "old-session",
    });
    assert.equal(r.code, 2);
    assert.deepEqual(factory.seen.at(-1)?.body, {
      session_id: "other",
      env_session_id: "old-session",
    });
  });

  it("current・unknown は、何も出さずに 0 で通す", async () => {
    for (const sessionId of ["live-session", "never-claimed"]) {
      const r = await runHook(bash("git push", { session_id: sessionId }), {
        FACTORY_WORKER_URL: url,
        FACTORY_CLAIM_KEY: KEY,
      });
      assert.deepEqual({ code: r.code, out: r.out, err: r.err }, { code: 0, out: "", err: "" });
    }
  });

  it("/claim の答えのファイルがあれば、回ごとの札で聞く（合言葉が無くても断れる）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "owner-guard-claim-"));
    const file = join(dir, "claim.json");
    writeFileSync(file, JSON.stringify({ claimed: true, issue: 7, run: 2, token: RUN_TOKEN }));
    const r = await runHook(bash("git push", { session_id: "old-session" }), {
      FACTORY_WORKER_URL: url,
      FACTORY_CLAIM_FILE: file,
    });
    assert.equal(r.code, 2);
    assert.doesNotMatch(r.out + r.err, new RegExp(RUN_TOKEN, "u"));
    const last = factory.seen.at(-1);
    assert.equal(last?.token, RUN_TOKEN);
    assert.equal(last?.key, undefined);
    assert.deepEqual(last?.body, { session_id: "old-session", issue: 7, run: 2 });
  });

  it("/claim の答えのファイルがシンボリックリンクなら読まず、合言葉で聞く", async () => {
    const dir = mkdtempSync(join(tmpdir(), "owner-guard-claim-link-"));
    const real = join(dir, "real.json");
    writeFileSync(real, JSON.stringify({ claimed: true, issue: 7, run: 2, token: RUN_TOKEN }));
    const link = join(dir, "claim.json");
    symlinkSync(real, link);
    const r = await runHook(bash("git push", { session_id: "old-session" }), {
      FACTORY_WORKER_URL: url,
      FACTORY_CLAIM_KEY: KEY,
      FACTORY_CLAIM_FILE: link,
    });
    assert.equal(r.code, 2);
    const last = factory.seen.at(-1);
    assert.equal(last?.token, undefined);
    assert.equal(last?.key, KEY);
  });

  it("シンボリックリンクを通して動かしても、判定が効く（stale を断る）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "owner-guard-link-"));
    const link = join(dir, "owner guard.mjs");
    symlinkSync(HOOK, link);
    const r = await runHook(
      bash("git push", { session_id: "old-session" }),
      { FACTORY_WORKER_URL: url, FACTORY_CLAIM_KEY: KEY },
      link,
    );
    assert.equal(r.code, 2);
  });

  it("ls などは、Worker に聞かずに 0 で通す（stale のセッションでも）", async () => {
    const seenBefore = factory.seen.length;
    const r = await runHook(bash("ls -la", { session_id: "old-session" }), {
      FACTORY_WORKER_URL: url,
      FACTORY_CLAIM_KEY: KEY,
    });
    assert.deepEqual({ code: r.code, out: r.out, err: r.err }, { code: 0, out: "", err: "" });
    assert.equal(factory.seen.length, seenBefore);
  });

  it("環境変数が無ければ、何も出さずに 0 で通す（このリポジトリを開発するセッション）", async () => {
    const seenBefore = factory.seen.length;
    const r = await runHook(bash("git push", { session_id: "old-session" }), {});
    assert.deepEqual({ code: r.code, out: r.out, err: r.err }, { code: 0, out: "", err: "" });
    assert.equal(factory.seen.length, seenBefore);
  });

  it("Worker が落ちている・4xx を返すときは、標準エラーに 1 行出して 0 で通す", async () => {
    const down = await runHook(bash("git push", { session_id: "old-session" }), {
      FACTORY_WORKER_URL: "http://127.0.0.1:9",
      FACTORY_CLAIM_KEY: KEY,
    });
    assert.equal(down.code, 0);
    assert.equal(down.out, "");
    assert.equal(down.err.trim().split("\n").length, 1);
    assert.match(down.err, /owner-guard: .*通します/u);

    const refusing = fakeFactory({ "old-session": "stale" }, { status: 401 });
    const refusingUrl = await refusing.start();
    try {
      const r = await runHook(bash("git push", { session_id: "old-session" }), {
        FACTORY_WORKER_URL: refusingUrl,
        FACTORY_CLAIM_KEY: KEY,
      });
      assert.equal(r.code, 0);
      assert.match(r.err, /401/u);
      assert.doesNotMatch(r.err, new RegExp(KEY, "u"));
    } finally {
      await refusing.stop();
    }
  });

  it("答えが遅い（2 秒を超える）ときは、待ちきらずに 0 で通す", async () => {
    const slow = fakeFactory({ "old-session": "stale" }, { slow: 5_000 });
    const slowUrl = await slow.start();
    try {
      const r = await runHook(bash("git push", { session_id: "old-session" }), {
        FACTORY_WORKER_URL: slowUrl,
        FACTORY_CLAIM_KEY: KEY,
      });
      assert.equal(r.code, 0);
      assert.equal(r.out, "");
      assert.match(r.err, /遅い/u);
      assert.ok(r.ms < 4_500, `${r.ms} ms`);
    } finally {
      await slow.stop();
    }
  });
});

describe("作業中のリポジトリ（origin）", () => {
  const repo = (url: string) => {
    const dir = mkdtempSync(join(tmpdir(), "owner-guard-origin-"));
    mkdirSync(join(dir, ".git"));
    writeFileSync(
      join(dir, ".git", "config"),
      `[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/other/fork.git\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n`,
    );
    return dir;
  };

  it("設定のファイルの origin の URL から、owner/name を読む（https・ssh・.git の有無・中継の URL）", () => {
    for (const url of [
      "https://github.com/acme/app.js.git",
      "https://github.com/acme/app.js",
      "git@github.com:acme/app.js.git",
      "http://local_proxy@127.0.0.1:8080/git/acme/app.js",
    ]) {
      assert.equal(originRepository(repo(url)), "acme/app.js", url);
    }
  });

  it("作業ツリー（.git がファイル）でも、元のリポジトリの設定を読む", () => {
    const main = repo("https://github.com/acme/app.git");
    const gitDir = join(main, ".git", "worktrees", "wt");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "commondir"), "../..\n");
    const tree = mkdtempSync(join(tmpdir(), "owner-guard-worktree-"));
    writeFileSync(join(tree, ".git"), `gitdir: ${gitDir}\n`);
    assert.equal(originRepository(tree), "acme/app");
  });

  it("リポジトリでない・origin が無いなら null", () => {
    assert.equal(originRepository(mkdtempSync(join(tmpdir(), "owner-guard-none-"))), null);
    const dir = mkdtempSync(join(tmpdir(), "owner-guard-no-origin-"));
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "config"), "[core]\n\tbare = false\n");
    assert.equal(originRepository(dir), null);
  });
});
