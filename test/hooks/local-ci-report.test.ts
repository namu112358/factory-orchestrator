import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: プラグインは依存を持たない .mjs（型の宣言は無い）
import { commentBody, markerOf } from "../../.claude/hooks/local-ci/scripts/comment.mjs";
// @ts-expect-error: 同上
import { report } from "../../.claude/hooks/local-ci/scripts/report.mjs";
import { localCiComment } from "../../src/ingest/core/local-ci.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const PLUGIN = join(ROOT, ".claude/hooks/local-ci");
const CLONE = "0b6f3c1e-8a55-4c8e-9d3a-2f1f6f0f7a11";
const HEAD = "15abe61776fb7651148cdd48a2d766b6a0902377";
const UNLISTED = "/home/me/work";

type RunInput = { at: string; head?: string };
/** run.mjs の残す 1 回（載せないものも入っている） */
const runAt = ({ at, head = HEAD }: RunInput) => ({
  at,
  head,
  base: null as string | null,
  complete: true,
  ms: 9,
  checks: [
    {
      id: "lint | @someone <b>",
      verdict: "void",
      reasons: ["tool"],
      exit: 1,
      ms: 1234,
      tools: [{ name: "node", version: "26.15.1", expected: "27", ok: false }],
      jobs: ["check ``` x"],
      output: UNLISTED,
      command: UNLISTED,
    },
  ],
});

const readBack = ({ body }: { body: string }) =>
  localCiComment("issue_comment", {
    action: "created",
    issue: { number: 1, pull_request: {} },
    comment: { body, author_association: "OWNER", user: { login: "someone" } },
  });

describe("手元の検査の記録のコメント（local-ci）", () => {
  it("本体の Worker が、書いた回を新しい順に、そのまま読み戻せる。載せない項目は入らない", () => {
    const runs = ["2026-12-31T04:00:00.000Z", "2026-12-31T05:00:00.000Z"].map((at) =>
      runAt({ at }),
    );
    const body = commentBody(runs, CLONE) as string;
    const found = readBack({ body });
    assert.equal(found?.clone, CLONE);
    assert.deepEqual(
      found.runs,
      runs.toReversed().map(({ at }) => ({
        head: HEAD,
        base: null,
        at: Date.parse(at),
        complete: true,
        checks: [
          {
            id: "lint | @someone <b>",
            verdict: "void",
            reasons: ["tool"],
            ms: 1234,
            tools: [{ name: "node", version: "26.15.1" }],
            jobs: ["check ``` x"],
          },
        ],
      })),
    );
    for (const hidden of [UNLISTED, "@someone", "<b>", "expected", "exit"])
      assert.equal(body.includes(hidden), false, hidden);
  });

  it("テストを流した範囲と件数も載せる。無い検査には出さない。今の Worker は読み飛ばす", () => {
    const run = runAt({ at: "2026-12-31T04:00:00.000Z" });
    const checks = run.checks.map((check) => ({ ...check, scope: "changed", tests: 3 }));
    const body = commentBody([{ ...run, checks }], CLONE) as string;
    assert.match(body, /"scope":"changed","tests":3/u);
    assert.doesNotMatch(commentBody([run], CLONE) as string, /"scope"|"tests"/u);
    assert.equal(readBack({ body })?.runs.length, 1);
  });

  it("長ければ、GitHub の上限に収まるよう古い回を丸ごと省き、数を書く", () => {
    const runs = Array.from({ length: 400 }, (_, minute) =>
      runAt({ at: new Date(Date.UTC(2026, 11, 31, 0, minute)).toISOString() }),
    );
    const [oldest, ...written] = runs;
    const body = commentBody([oldest], CLONE, written) as string;
    assert.ok(body.length < 65_536);
    const kept = readBack({ body })?.runs ?? [];
    assert.equal(kept[0]?.at, Date.parse(runs[399]!.at));
    assert.equal(
      kept.at(-1)?.at,
      Date.parse(runs[0]!.at),
      "まだ書いていない回は、古くても省かない",
    );
    assert.ok(body.includes(`${400 - kept.length} 回は省きました`));
  });
});

type Comment = { id: number; pull: number; body: string };
type Call = [args: string[], body?: string];
type Write = { method?: string | undefined; path: string; body: string };
type Pull = { number: number; state: string };

/** 偽の GitHub。pulls は commit ごとの PR */
class FakeGitHub {
  comments: Comment[] = [];
  pulls = new Map<string, Pull[]>();
  calls = 0;
  failsToWrite: number | null = null;

  api = async (...[args, body = ""]: Call): Promise<unknown> => {
    this.calls += 1;
    await Promise.resolve();
    const path = args.at(-1) ?? "";
    const [, , , kind, sha = ""] = path.split("/");
    if (kind === "commits") return this.pulls.get(sha) ?? [];
    if (args[0] !== "-X") return this.pageOf({ path });
    if (path.includes(`/${this.failsToWrite}/`)) throw new Error("HTTP 502");
    return this.write({ method: args[1], path, body });
  };

  private pageOf({ path }: Pick<Write, "path">) {
    const { pathname, searchParams } = new URL(path, "https://api.example");
    const [pull, page] = [pathname.split("/").at(-2), searchParams.get("page")];
    const all = this.comments.filter((comment) => comment.pull === Number(pull));
    return all.slice((Number(page) - 1) * 100, Number(page) * 100);
  }

  private write({ method, path, body }: Write) {
    const parts = path.split("/");
    const target = Number(parts.at(method === "POST" ? -2 : -1));
    if (method === "POST") this.comments.push({ id: this.comments.length + 1, pull: target, body });
    for (const comment of this.comments)
      if (method === "PATCH" && comment.id === target) comment.body = body;
    return {};
  }
}

/** commit を 1 つ push した clone */
function clone() {
  const dir = join(mkdtempSync(join(tmpdir(), "local-ci-report-")), "app");
  mkdirSync(dir);
  const git = (...args: string[]) =>
    execFileSync(
      "/usr/bin/git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "work");
  git("remote", "add", "origin", "https://github.com/o/app.git");
  const store = join(dir, ".git/local-ci");
  mkdirSync(store);
  const github = new FakeGitHub();
  const asked: string[] = [];
  return {
    dir,
    store,
    github,
    asked,
    commit({ pushed = true } = {}) {
      git("commit", "-q", "--allow-empty", "-m", "x");
      if (pushed) git("update-ref", "refs/remotes/origin/work", "HEAD");
      return git("rev-parse", "HEAD");
    },
    push: () => git("update-ref", "refs/remotes/origin/work", "HEAD"),
    record({ head, at = Date.now() }: { head: string; at?: number }) {
      const line = JSON.stringify(runAt({ at: new Date(at).toISOString(), head }));
      writeFileSync(join(store, `${head}.jsonl`), `${line}\n`, { flag: "a" });
    },
    run({
      input = {},
      mode = "observe",
      env = {},
    }: { input?: object; mode?: string; env?: object } = {}) {
      return report(
        { hook_event_name: "Stop", cwd: dir, ...input },
        {
          env: { FACTORY_WORKER_URL: "https://worker.example", ...env },
          fetch: (url: URL) => {
            asked.push(String(url));
            return Promise.resolve(Response.json({ mode }));
          },
          api: github.api,
        },
      ) as Promise<void>;
    },
    heads: ({ pull }: { pull: number }) =>
      github.comments
        .filter((comment) => comment.pull === pull)
        .map((comment) => readBack(comment)?.runs.map(({ head }) => head)),
  };
}

const [OPEN_7, OPEN_8] = [7, 8].map((number) => ({ number, state: "open" })) as [Pull, Pull];

describe("手元の検査の記録を PR に書くフック（local-ci）", () => {
  it("commit の入った開いている PR のうち、番号の小さいほうに書き、増えたら同じコメントを書き直す", async () => {
    const repo = clone();
    const first = repo.commit();
    repo.record({ head: first });
    repo.github.comments.push({ id: 1, pull: 7, body: "人のコメント" });
    repo.github.pulls.set(first, [{ number: 3, state: "closed" }, OPEN_8, OPEN_7]);
    await repo.run();
    assert.deepEqual(repo.heads({ pull: 7 }), [undefined, [first]]);
    assert.deepEqual(repo.asked, ["https://worker.example/r/o/app/local-ci"]);

    const { calls } = repo.github;
    await repo.run();
    assert.equal(repo.github.calls, calls, "増えていなければ、GitHub を読まない");

    const second = repo.commit();
    repo.record({ head: first, at: Date.now() + 1000 });
    repo.record({ head: second, at: Date.now() + 2000 });
    repo.github.pulls.set(second, [OPEN_7]);
    await repo.run();
    assert.deepEqual(repo.heads({ pull: 7 }), [undefined, [second, first, first]]);
    assert.deepEqual(repo.heads({ pull: 8 }), []);
  });

  it("別の PR の commit の記録は混ぜず、それぞれの PR に書く", async () => {
    const repo = clone();
    const [a, b] = [repo.commit(), repo.commit()];
    repo.record({ head: a });
    repo.record({ head: b });
    repo.github.pulls.set(a, [OPEN_7]).set(b, [OPEN_8]);
    await repo.run();
    assert.deepEqual([repo.heads({ pull: 7 }), repo.heads({ pull: 8 })], [[[a]], [[b]]]);
  });

  it("まだ push していない・PR の無い commit の記録は残し、後で書く。1 日を過ぎたら探さない", async () => {
    const repo = clone();
    const old = repo.commit();
    repo.record({ head: old, at: Date.now() - 25 * 60 * 60_000 });
    repo.github.pulls.set(old, [OPEN_7]);
    const head = repo.commit({ pushed: false });
    repo.record({ head });
    await repo.run();
    assert.deepEqual(repo.asked, [], "書くものが無ければ、Worker にも聞かない");
    repo.push();
    await repo.run();
    assert.deepEqual(repo.github.comments, []);
    repo.github.pulls.set(head, [OPEN_7]);
    await repo.run();
    assert.deepEqual(repo.heads({ pull: 7 }), [[head]]);
  });

  it("observe でない・URL が無い・関わらないコマンドの後は、GitHub を読まない", async () => {
    const repo = clone();
    const head = repo.commit();
    repo.record({ head });
    repo.github.pulls.set(head, [OPEN_7]);
    await repo.run({ mode: "off" });
    await repo.run({ env: { FACTORY_WORKER_URL: undefined } });
    const bash = { hook_event_name: "PostToolUse", tool_name: "Bash" };
    await repo.run({ input: { ...bash, tool_input: { command: "ls" } } });
    assert.equal(repo.github.calls, 0);
    await repo.run({ input: { ...bash, tool_input: { command: "git push" } } });
    assert.deepEqual(repo.heads({ pull: 7 }), [[head]]);
  });

  it("2 つの入口が同時に動いても、コメントは 1 つだけ。止められた回の残した鍵は、古ければ取り直す", async () => {
    const repo = clone();
    const head = repo.commit();
    repo.record({ head });
    repo.github.pulls.set(head, [OPEN_7]);
    const lock = join(repo.store, "sending");
    writeFileSync(lock, "");
    await repo.run();
    assert.deepEqual(repo.github.comments, [], "書いている間は、後から来たほうは何もしない");
    utimesSync(lock, new Date(0), new Date(0));
    await Promise.all([repo.run(), repo.run()]);
    assert.deepEqual(repo.heads({ pull: 7 }), [[head]]);
    assert.equal(existsSync(lock), false);
  });

  it("書けない PR があれば知らせ、ほかの PR には書き、次に書き直す", async () => {
    const repo = clone();
    const other = repo.commit();
    const head = repo.commit();
    repo.record({ head });
    writeFileSync(join(repo.store, `${head}.jsonl`), '{"途中', { flag: "a" });
    repo.github.pulls.set(head, [OPEN_7]);
    repo.record({ head: other });
    repo.github.pulls.set(other, [OPEN_8]);
    repo.github.failsToWrite = 7;
    await assert.rejects(repo.run(), /502/u);
    assert.deepEqual([repo.heads({ pull: 7 }), repo.heads({ pull: 8 })], [[], [[other]]]);
    repo.github.failsToWrite = null;
    const { calls } = repo.github;
    await repo.run();
    assert.deepEqual(repo.heads({ pull: 7 }), [[head]]);
    assert.equal(repo.github.calls - calls, 3, "書けた PR は、読み直さない");
  });

  it("clone の 1 つ上で始まるスレッドでも書き、印に入れる置き場の名前は変わらない", async () => {
    const repo = clone();
    const head = repo.commit();
    repo.record({ head });
    repo.github.pulls.set(head, [OPEN_7]);
    await repo.run({ input: { cwd: join(repo.dir, "..") } });
    repo.record({ head });
    await repo.run();
    assert.deepEqual(repo.heads({ pull: 7 }), [[head, head]]);
    const id = readFileSync(join(repo.store, "clone"), "utf8");
    assert.ok(repo.github.comments[0]?.body.startsWith(markerOf(id)));
  });
});

describe("1 つのコメントに収まらない記録（local-ci）", () => {
  it("まだ書いていない回が 1 つのコメントに収まらなければ、残りを次に動いたときに書き、どの回も抜けない", async () => {
    const repo = clone();
    const [first, second] = [repo.commit(), repo.commit()];
    const start = Date.now() - 1000;
    const all = Array.from({ length: 600 }, (_, turn) => start + turn);
    // 時計が戻って、同じ commit の中の時刻が前後しても抜けない
    for (const [turn, at] of [...all.slice(300), ...all.slice(0, 300)].entries())
      repo.record({ head: turn % 2 ? first : second, at });
    for (const sha of [first, second]) repo.github.pulls.set(sha, [OPEN_7]);
    const read = new Set<number>();
    for (let turn = 0; turn < 10; turn += 1) {
      await repo.run();
      const [comment] = repo.github.comments;
      assert.ok(comment!.body.length < 65_536);
      for (const { at } of readBack(comment!)?.runs ?? []) read.add(at);
    }
    assert.deepEqual(
      [...read].toSorted((a, b) => a - b),
      all,
    );
    const { calls } = repo.github;
    await repo.run();
    assert.equal(repo.github.calls, calls, "書き終えたら、GitHub を読まない");
  });

  it("1 回だけで長すぎる回は載せず、書いたことにして、前後の回を止めない", async () => {
    const repo = clone();
    const head = repo.commit();
    repo.github.pulls.set(head, [OPEN_7]);
    const start = Date.now() - 1000;
    repo.record({ head, at: start });
    await repo.run();
    const long = runAt({ at: new Date(start + 1).toISOString(), head });
    const checks = long.checks.map((check) => ({ ...check, jobs: ["x".repeat(61_000)] }));
    writeFileSync(join(repo.store, `${head}.jsonl`), `${JSON.stringify({ ...long, checks })}\n`, {
      flag: "a",
    });
    repo.record({ head, at: start + 2 });
    await repo.run();
    const [comment] = repo.github.comments;
    assert.deepEqual(
      readBack(comment!)?.runs.map(({ at }) => at),
      [start + 2, start],
    );
    assert.match(comment!.body, /長いので、1 回は省きました/u);
    const { calls } = repo.github;
    await repo.run();
    assert.equal(repo.github.calls, calls, "載せられない回を、書き直し続けない");
  });
});

describe("記録を書くフックの入口（local-ci）", () => {
  it("プラグインと settings.json の、push の後とターンの終わりから動き、失敗しても作業を止めない", async () => {
    const repo = clone();
    repo.record({ head: repo.commit() });
    for (const [file, root] of [
      [join(PLUGIN, "hooks/hooks.json"), PLUGIN],
      [join(ROOT, ".claude/settings.json"), ROOT],
    ] as const) {
      const { hooks } = JSON.parse(readFileSync(file, "utf8")) as {
        hooks: Record<string, { hooks: { command: string; timeout: number }[] }[]>;
      };
      for (const event of ["PostToolUse", "Stop"]) {
        const found = (hooks[event] ?? [])
          .flatMap((group) => group.hooks)
          .filter(({ command }) => command.includes("/scripts/report.mjs"));
        assert.equal(found.length, 1, `${file} ${event}`);
        assert.equal(found[0]?.timeout, 60);
        const child = spawn("/bin/sh", ["-c", found[0]?.command ?? ""], {
          env: {
            PATH: process.env["PATH"],
            CLAUDE_PLUGIN_ROOT: root,
            CLAUDE_PROJECT_DIR: ROOT,
            FACTORY_WORKER_URL: "http://127.0.0.1:1",
          },
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += String(chunk)));
        const given = { tool_name: "Bash", tool_input: { command: "git push" } };
        child.stdin.end(JSON.stringify({ hook_event_name: event, cwd: repo.dir, ...given }));
        const [code] = (await once(child, "close")) as [number];
        assert.equal(code, 0, stderr);
        assert.match(stderr, /記録を PR に書けなかった/u);
      }
    }
    assert.equal(readdirSync(repo.store).includes("sending"), false);
  });
});
