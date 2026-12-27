import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as store from "../../.claude/hooks/findings.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as pushCheck from "../../.claude/hooks/push-check.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as pushReport from "../../.claude/hooks/push-report.mjs";

const { findings, record, redact } = store;
const { commentBody, isDue, markerOf, MAX_DETAILS, report } = pushReport;

const git = (dir: string, ...args: string[]) =>
  execFileSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" }).trim();

const WHO = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

/** origin が GitHub を指す、commit が 1 つの仮のリポジトリ */
function fakeRepo(branch = "work") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "findings-test-")));
  git(dir, "init", "-q", "-b", branch);
  git(dir, "remote", "add", "origin", "https://github.com/o/r.git");
  return { dir, head: commit(dir) };
}

function commit(dir: string) {
  git(dir, ...WHO, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", randomUUID());
  return git(dir, "rev-parse", "HEAD");
}

const check = (output: string) => ({
  kind: "check",
  name: "lint",
  verdict: "stop",
  head: "a".repeat(40),
  output,
});
const push = (command: string, cwd: string) => ({
  tool_name: "Bash",
  tool_input: { command },
  cwd,
});

describe("突き返しの記録（findings）", () => {
  it("ブランチごとに、古い順に残す", () => {
    const { dir } = fakeRepo();
    record(dir, "a/b", check("1 回め"));
    record(dir, "a/b", check("2 回め"));
    const outputs = findings(dir, "a/b").map((f: { output: string }) => f.output);
    assert.deepEqual(outputs, ["1 回め", "2 回め"]);
    assert.deepEqual(findings(dir, "other"), []);
  });

  it("メールアドレスと、TOKEN などの付かない名前の秘密の値も伏せる", () => {
    const env = {
      USER_EMAIL: "someone@example.com",
      SLACK_WEBHOOK: "hook-value",
      DB_DSN: "dsn-value",
    };
    assert.equal(redact("someone@example.com hook-value dsn-value", "/repo", env), "*** *** ***");
    for (const name of ["AUTHORIZATION", "ACCOUNT_UUID", "SESSION_OWNER", "GITHUB_PAT", "DB_PASS"])
      assert.equal(redact("hidden-value", "/repo", { [name]: "hidden-value" }), "***", name);
    for (const name of ["GIT_AUTHOR_NAME", "NODE_VERSION"])
      assert.equal(redact("shown-value", "/repo", { [name]: "shown-value" }), "shown-value", name);
  });

  it("ポートと利用者名の付いた URL は、ホスト名・利用者名・パスワードだけの表記も伏せる", () => {
    const env = { HTTPS_PROXY: "http://proxy-user:proxy-pass@proxy.example.dev:8443" };
    const text = "proxy.example.dev:9 proxy-user proxy-pass";
    assert.equal(redact(text, "/repo", env), "***:9 *** ***");
  });

  it("検査を流した worktree の道を残さない", () => {
    const { dir } = fakeRepo();
    git(dir, "worktree", "add", "-q", "-b", "side", `${dir}-tree`);
    record(dir, "work", check(`${dir}-tree/src/a.ts と ${dir}/src/b.ts`));
    assert.equal(findings(dir, "work")[0].output, "./src/a.ts と ./src/b.ts");
  });

  it("ほかの秘密の値の頭と同じ値があっても、残りを見せない", () => {
    const env = { A_TOKEN: "tokenabcdefgh", B_TOKEN: "tokenabcdefgh1234" };
    assert.equal(redact("x tokenabcdefgh1234", "/repo", env), "x ***");
  });

  it("URL のホスト名だけの表記と、AI の回の合言葉も伏せる", () => {
    const claim = join(mkdtempSync(join(tmpdir(), "findings-claim-")), "claim.json");
    writeFileSync(claim, JSON.stringify({ token: "claim-token-value" }));
    const env = { FACTORY_WORKER_URL: "https://worker.example.dev/x", FACTORY_CLAIM_FILE: claim };
    assert.equal(redact("worker.example.dev claim-token-value", "/repo", env), "*** ***");
  });

  it("秘密の値と手元のパスを伏せる", () => {
    const env = { API_TOKEN: "s3cret-value", SHORT_KEY: "abc", PLAIN: "visible-value" };
    const text = "/repo/src/a.ts s3cret-value abc visible-value \u001B[31mred\u001B[0m";
    assert.equal(redact(text, "/repo", env), "./src/a.ts *** abc visible-value red");
  });
});

describe("push-check が見る場所", () => {
  const roots: string[] = [];
  const decide = (dir: string, command: string, status = 0) =>
    pushCheck.decide(push(command, dir), {
      root: dir,
      exists: () => true,
      run: (_: string, root: string) => {
        roots.push(root);
        return { status, output: "壊れた" };
      },
    });

  it("レビュー役の合格も git のフックも無くても、検査が通れば送らせる", () => {
    const { dir } = fakeRepo();
    assert.equal(decide(dir, "git push").decision, "pass");
  });

  it("記録できなくても、落ちた検査の断りは返す", () => {
    const { dir } = fakeRepo("あ".repeat(60));
    assert.equal(decide(dir, "git push", 1).decision, "deny");
  });

  it("流した検査ごとの時間を、通ったときも、落ちた所まで残す", () => {
    const { dir } = fakeRepo();
    const times = () =>
      findings(dir, "work")
        .filter((f: { kind: string }) => f.kind === "time")
        .map((f: { name: string; verdict: string; ms: number }) => {
          assert.ok(Number.isInteger(f.ms) && f.ms >= 0);
          return [f.name, f.verdict];
        });
    decide(dir, "git push", 1);
    assert.deepEqual(times(), [["typecheck", "stop"]]);
    decide(dir, "git push");
    assert.deepEqual(
      times().slice(1),
      pushCheck.CHECKS.map((name: string) => [name, "pass"]),
    );
  });

  it("時間の記録の時刻は、まとめて残した時刻でなく、その検査が終わった時刻にする", () => {
    const { dir } = fakeRepo();
    const run = () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      return { status: 0, output: "" };
    };
    pushCheck.decide(push("git push", dir), { root: dir, exists: () => true, run });
    const ends = findings(dir, "work").map((f: { at: string }) => Date.parse(f.at));
    assert.equal(ends.length, pushCheck.CHECKS.length);
    assert.ok(ends[1] - ends[0] >= 190 && ends[2] - ends[1] >= 190, String(ends));
  });

  it("worktree から送るときは、その worktree で検査を流し、そのブランチに記録する", () => {
    const { dir } = fakeRepo();
    const tree = `${dir}-tree`;
    git(dir, "worktree", "add", "-q", "-b", "side", tree);
    for (const command of [`cd ${tree} && git push`, `git -C ${tree} push`]) {
      roots.length = 0;
      assert.equal(decide(dir, command, 1).decision, "deny");
      assert.deepEqual(roots, [tree]);
    }
    roots.length = 0;
    decide(dir, `cd ${tree} && git push && cd ${dir}`);
    decide(dir, `cd ${tree} && git pull && cd - && git push`);
    assert.deepEqual([roots[0], roots.at(-1)], [tree, dir]);
    const [found] = findings(dir, "side");
    assert.deepEqual([found.kind, found.name, found.output], ["check", "typecheck", "壊れた"]);
    const stops = findings(dir, "work").filter((f: { kind: string }) => f.kind === "check");
    assert.deepEqual(stops, []);
  });

  it("プロジェクトをシンボリックリンク越しに開いても、worktree を同じリポジトリと見る", () => {
    const { dir } = fakeRepo();
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    git(dir, "worktree", "add", "-q", "-b", "side", `${dir}-tree`);
    const input = push(`cd ${dir}-tree && git push`, link);
    const run = () => ({ status: 1, output: "壊れた" });
    pushCheck.decide(input, { root: link, exists: () => true, run });
    assert.equal(findings(dir, "side")[0].kind, "check");
  });

  it("ほかの clone から送るときの突き返しは、このプロジェクトの記録に入れない", () => {
    const [{ dir }, other] = [fakeRepo(), fakeRepo()];
    decide(dir, `cd ${other.dir} && git push`, 1);
    assert.deepEqual([findings(dir, "work"), findings(other.dir, "work")], [[], []]);
  });
});

describe("PR のコメント（push-report）", () => {
  type Call = { args: string[]; body: { body: string } | undefined };
  /** 偽の GitHub。PR が 1 つと、そのコメント */
  function fakeGithub(pulls: unknown = [{ number: 7 }]) {
    const calls: Call[] = [];
    const comments: { id: number; body: string }[] = [{ id: 1, body: "人のコメント" }];
    const api = (args: string[], body?: { body: string }) => {
      calls.push({ args, body });
      if (body === undefined) {
        const page = Number(/&page=(\d+)/u.exec(args[0])?.[1] ?? 1);
        return args[0].includes("/pulls?") ? pulls : comments.slice((page - 1) * 100, page * 100);
      }
      if (args[1] === "POST") comments.push({ id: comments.length + 1, body: body.body });
      const patched = comments.find((c) => args[2].endsWith(`/comments/${c.id}`));
      if (args[1] === "PATCH" && patched) patched.body = body.body;
      return {};
    };
    const writes = () => calls.filter((c) => c.body !== undefined).map((c) => c.args);
    return { api, calls, comments, writes };
  }

  it("初めは書き、増えたら同じコメントを書き直し、増えなければ GitHub を読まない", () => {
    const { dir } = fakeRepo();
    const github = fakeGithub();
    record(dir, "work", check("1 回め"));
    assert.deepEqual(report(dir, github.api), []);
    record(dir, "work", check("2 回め"));
    assert.deepEqual(report(dir, github.api), []);
    assert.deepEqual(github.writes(), [
      ["-X", "POST", "repos/o/r/issues/7/comments"],
      ["-X", "PATCH", "repos/o/r/issues/comments/2"],
    ]);
    assert.match(github.comments[1].body, /1 回め[^]*2 回め/u);
    const before = github.calls.length;
    report(dir, github.api);
    assert.equal(github.calls.length, before);
  });

  it("App が PR を作る AI の回は、push のときに PR が無くても、ターンの終わりに残す", () => {
    const { dir } = fakeRepo();
    const pulls: { number: number }[] = [];
    const github = fakeGithub(pulls);
    const hook = (input: object) => (isDue(input) ? report(dir, github.api) : undefined);
    const bash = (command: string) => ({ hook_event_name: "PostToolUse", ...push(command, dir) });
    record(dir, "work", check("x"));
    hook(bash("git push -u origin work"));
    pulls.push({ number: 7 });
    hook(bash("curl -X POST https://worker.example/done -d @body.json"));
    assert.equal(github.writes().length, 0);
    hook({ hook_event_name: "Stop" });
    assert.equal(github.writes().length, 1);
  });

  it("別の clone が書いたコメントを書き直さない", () => {
    const github = fakeGithub();
    const [first, second] = [fakeRepo(), fakeRepo()];
    record(first.dir, "work", check("前のセッション"));
    report(first.dir, github.api);
    record(second.dir, "work", check("次のセッション"));
    report(second.dir, github.api);
    assert.equal(github.comments.length, 3);
    assert.match(github.comments[1].body, /前のセッション/u);
    assert.match(github.comments[2].body, /次のセッション/u);
  });

  it("コメントが 100 件を超えていても、前に書いたものを見つける", () => {
    const github = fakeGithub();
    for (let id = 2; id <= 120; id++) github.comments.push({ id, body: "x" });
    const { dir } = fakeRepo();
    for (const output of ["1 回め", "2 回め"]) {
      record(dir, "work", check(output));
      report(dir, github.api);
    }
    assert.equal(github.comments.length, 121);
  });

  it("同じブランチで次の PR を作ったら、前の PR の記録を載せない", () => {
    const { dir } = fakeRepo();
    record(dir, "work", check("前の PR"));
    report(dir, fakeGithub().api);
    record(dir, "work", check("次の PR"));
    const next = fakeGithub([{ number: 8 }]);
    report(dir, next.api);
    assert.match(next.comments[1].body, /次の PR/u);
    assert.doesNotMatch(next.comments[1].body, /前の PR/u);
  });

  it("PR が無ければ残しておき、PR ができたら書く。読めなければ書かない", () => {
    const { dir } = fakeRepo();
    record(dir, "work", check("x"));
    assert.deepEqual(report(dir, fakeGithub([]).api), []);
    assert.deepEqual(
      report(dir, () => null),
      ["work"],
    );
    const github = fakeGithub();
    report(dir, github.api);
    assert.equal(github.writes().length, 1);
  });

  it("段ごとの突き返しの回数を数える（合格は数えない）", () => {
    const review = { ...check("x"), kind: "review", name: "prereview", at: "t" };
    const body = commentBody(
      [{ ...check("x"), at: "t" }, review, review, { ...review, verdict: "pass" }],
      markerOf("c"),
    );
    assert.ok(body.startsWith(markerOf("c")));
    assert.match(body, /\| 検査（lint） \| 1 \|/u);
    assert.match(body, /\| レビュー（prereview） \| 2 \|/u);
  });

  it("時間は回数に数えず、中身が上限まであっても GitHub の上限に収まるだけ載せる", () => {
    const time = {
      kind: "time",
      name: "format:check",
      verdict: "pass",
      head: "a".repeat(40),
      at: "2026-12-22T06:31:23.945Z",
      output: "",
      ms: 12_340,
    };
    const body = commentBody([time], markerOf("c"));
    assert.match(body, /突き返しは無い/u);
    assert.match(body, /\| format:check \| 合格 \| 12\.3 \| aaaaaaa \|/u);
    const full = { ...check("x".repeat(MAX_DETAILS - 200)), at: "t" };
    const long = commentBody([full, ...Array.from({ length: 500 }, () => time)], markerOf("c"));
    assert.ok(long.length < 65_536);
    assert.ok(long.includes("x".repeat(1_000)));
  });

  it("囲みの外に出る文・bot 向けの @ を崩し、長ければ古いものから中身を省く", () => {
    const body = commentBody(
      [{ ...check("```\n@mergifyio queue <!-- x"), at: "t" }],
      markerOf("c"),
    );
    assert.match(body, /````text\n```\n＠mergifyio queue <!- - x\n````/u);
    const many = Array.from({ length: 50 }, (_, i) => ({
      ...check(`${i}番${"x".repeat(MAX_DETAILS / 20)}`),
      at: "t",
    }));
    const long = commentBody(many, markerOf("c"));
    assert.ok(long.length < 65_536);
    assert.match(long, /検査（lint） \| 50 \|/u);
    assert.ok(long.includes("49番") && !long.includes("\n0番"));
  });
});
