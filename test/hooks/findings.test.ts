import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as activity from "../../.claude/hooks/activity-record.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as store from "../../.claude/hooks/findings.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as prereviewPush from "../../.claude/hooks/prereview-push.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as prereview from "../../.claude/hooks/prereview-record.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as pushCheck from "../../.claude/hooks/push-check.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as pushReport from "../../.claude/hooks/push-report.mjs";
import { readEvent } from "../../src/github/core/schema.ts";

const { findings, record, redact, saveVerdict, verdictOf } = store;
const { commentBody, isDue, markerOf, MAX_COMMANDS, MAX_DETAILS, report } = pushReport;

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
const reply = (verdict: string, head: string) =>
  `差し戻し\n- src/a.ts:1 — テストが無い — 壊れる\nprereview: verdict=${verdict} head=${head}`;
const stopEvent = (text: string) => ({
  hook_event_name: "SubagentStop",
  agent_type: "factory-prereview",
  last_assistant_message: text,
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

  it("レビューの間に commit が足されても、そのブランチに残す", () => {
    const { dir } = fakeRepo("main");
    const tree = `${dir}-tree`;
    git(dir, "worktree", "add", "-q", "-b", "side", tree);
    const shown = commit(tree);
    commit(tree);
    prereview.handle(stopEvent(reply("stop", shown)), dir);
    assert.equal(findings(dir, "side").length, 1);
    assert.deepEqual(findings(dir, "main"), []);
  });

  it("レビューで見せた worktree の道を残さない", () => {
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

describe("レビュー役の返事の記録（prereview-record）", () => {
  it("役の名前が、定義・settings.json・断る文・手順書でそろっている", () => {
    const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
    const name = prereview.AGENT;
    const matchers = JSON.parse(read(".claude/settings.json"))
      .hooks.SubagentStop.filter((group: object) =>
        JSON.stringify(group).includes("prereview-record"),
      )
      .map((group: { matcher: string }) => group.matcher);
    const holds = (path: string, text: string) => assert.ok(read(path).includes(text), path);
    holds(`.claude/agents/${name}.md`, `\nname: ${name}\n`);
    holds(".claude/hooks/prereview-push.mjs", `subagent_type が ${name} の`);
    holds("docs/jobs/prereview.md", `\`${name}\``);
    assert.deepEqual(matchers, [name]);
  });

  it("合否を commit に、指摘をブランチに残す。同じ返事が 2 回届いても 1 件", () => {
    const { dir, head } = fakeRepo();
    const text = reply("stop", head);
    prereview.handle(stopEvent(text), dir);
    prereview.handle(
      {
        agent_type: "factory-prereview",
        tool_name: "SubagentHandback",
        tool_input: { message: text },
      },
      dir,
    );
    assert.equal(verdictOf(dir, head), "stop");
    assert.equal(findings(dir, "work").length, 1);
  });

  it("同じ commit・同じ文でも、名前の違うレビューは別の記録にする", () => {
    const { dir, head } = fakeRepo();
    const review = { kind: "review", verdict: "pass", head, output: "合格" };
    for (const name of ["prereview", "self-review", "self-review"])
      record(dir, "work", { ...review, name });
    const names = findings(dir, "work").map((f: { name: string }) => f.name);
    assert.deepEqual(names, ["prereview", "self-review"]);
  });

  it("ほかの役の返事・決まった行の無い返事・知らない commit は残さない", () => {
    const { dir, head } = fakeRepo();
    for (const agent_type of ["claude", "prereview"]) {
      prereview.handle({ ...stopEvent(reply("pass", head)), agent_type }, dir);
    }
    prereview.handle(stopEvent("合格"), dir);
    prereview.handle(stopEvent(`${reply("pass", head)}\n以上です`), dir);
    prereview.handle(stopEvent(reply("pass", "b".repeat(40))), dir);
    assert.equal(verdictOf(dir, head), null);
    assert.deepEqual(findings(dir, "work"), []);
  });

  it("合格の返事に区分の行があっても、合否を読む", () => {
    const { dir, head } = fakeRepo();
    const text = `合格\n区分: 小さい — 文言だけ\nprereview: verdict=pass head=${head}`;
    prereview.handle(stopEvent(text), dir);
    assert.equal(verdictOf(dir, head), "pass");
  });
});

describe("レビュー役の合否での断り（git の pre-push）", () => {
  const ZERO = "0".repeat(40);
  const refusal = (dir: string, sha: string, inRun = false): string | null =>
    prereviewPush.refusal(dir, `refs/heads/x ${sha} refs/heads/x ${ZERO}\n`, inRun);

  it("合格の無い commit は断り、合格した commit は通す。足した commit には効かない", () => {
    const { dir, head } = fakeRepo();
    assert.match(refusal(dir, head) ?? "", /合格が無い/u);
    saveVerdict(dir, head, "pass");
    assert.equal(refusal(dir, head), null);
    assert.match(refusal(dir, commit(dir)) ?? "", /合格が無い/u);
  });

  it("手元の ref に空白があっても、送る commit を見る", () => {
    const { dir, head } = fakeRepo();
    const line = `HEAD@{0 days ago} ${head} refs/heads/z ${ZERO}\n`;
    assert.match(prereviewPush.refusal(dir, line, false) ?? "", /合格が無い/u);
  });

  it("AI の回は、記録が無くても通すが、差し戻された commit は断る", () => {
    const { dir, head } = fakeRepo();
    assert.equal(refusal(dir, head, true), null);
    saveVerdict(dir, head, "stop");
    assert.match(refusal(dir, head, true) ?? "", /差し戻した/u);
  });

  it("もう origin にある commit・ブランチを消すだけの push は通す", () => {
    const { dir, head } = fakeRepo();
    assert.equal(refusal(dir, ZERO), null);
    git(dir, "update-ref", "refs/remotes/origin/work", head);
    assert.equal(refusal(dir, head), null);
  });

  it("origin/main を取り込んだだけのマージは、取り込む前の合否で見る", () => {
    const { dir, head } = fakeRepo();
    git(dir, "checkout", "-q", "-b", "main2");
    git(dir, "update-ref", "refs/remotes/origin/main", commit(dir));
    git(dir, "checkout", "-q", "work");
    const own = commit(dir);
    git(dir, ...WHO, "merge", "-q", "--no-ff", "--no-gpg-sign", "-m", "m", "main2");
    const merged = git(dir, "rev-parse", "HEAD");
    assert.match(refusal(dir, merged) ?? "", /合格が無い/u);
    saveVerdict(dir, own, "pass");
    assert.equal(refusal(dir, merged), null);
    assert.notEqual(own, head);
  });

  it("commit と push を 1 つのコマンドで流しても、実際に送る commit を見て断る", () => {
    const { dir, head } = fakeRepo();
    const remote = mkdtempSync(join(tmpdir(), "findings-remote-"));
    git(remote, "init", "-q", "--bare");
    git(dir, "remote", "set-url", "origin", remote);
    git(dir, "config", "core.hooksPath", join(import.meta.dirname, "../../.claude/git-hooks"));
    saveVerdict(dir, head, "pass");
    const run = (command: string, env: Record<string, string>) =>
      spawnSync("/bin/sh", ["-c", command], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, FACTORY_CLAIM_FILE: "/nonexistent", ...env },
      });
    const both = `git ${WHO.join(" ")} commit -q --allow-empty --no-gpg-sign -m y && git push -q origin work`;
    const refused = run(both, { CLAUDECODE: "1" });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /合格が無い/u);
    assert.equal(
      run("git push -q origin work", { CLAUDECODE: "" }).status,
      0,
      "人の push は見ない",
    );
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

  it("git の pre-push フックが入っていない・--no-verify なら断る", () => {
    const { dir } = fakeRepo();
    assert.match(decide(dir, "git push").reason, /core\.hooksPath/u);
    git(dir, "config", "core.hooksPath", pushCheck.HOOKS_PATH);
    assert.equal(decide(dir, "git push").decision, "pass");
    for (const skip of [
      "git push --no-verify",
      "git push --no-verif",
      "bash -c 'git push --no-verify'",
      "git push --no-verify; cd /tmp",
      "git -c core.hooksPath=/x push",
    ])
      assert.match(decide(dir, skip).reason, /--no-verify/u);
    const mention = 'git commit -m "docs: --no-verify を禁止" && git push';
    assert.equal(decide(dir, mention).decision, "pass");
  });

  it("pre-push の無い worktree からは送らせない（git は黙って飛ばす）", () => {
    const { dir } = fakeRepo();
    git(dir, "config", "core.hooksPath", pushCheck.HOOKS_PATH);
    const exists = (path: string) => !path.endsWith("/pre-push");
    const run = () => ({ status: 0, output: "" });
    const { reason } = pushCheck.decide(push("git push", dir), { root: dir, exists, run });
    assert.match(reason, /origin\/main を取り込んで/u);
  });

  it("記録できなくても、落ちた検査の断りは返す", () => {
    const { dir } = fakeRepo("あ".repeat(60));
    git(dir, "config", "core.hooksPath", pushCheck.HOOKS_PATH);
    assert.equal(decide(dir, "git push", 1).decision, "deny");
  });

  it("流した検査ごとの時間を、通ったときも、落ちた所まで残す", () => {
    const { dir } = fakeRepo();
    git(dir, "config", "core.hooksPath", pushCheck.HOOKS_PATH);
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
    git(dir, "config", "core.hooksPath", pushCheck.HOOKS_PATH);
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
    git(dir, "config", "core.hooksPath", pushCheck.HOOKS_PATH);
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
    const run = () => ({ status: 0, output: "" });
    const { reason } = pushCheck.decide(input, { root: link, exists: () => true, run });
    assert.match(reason, /core\.hooksPath/u);
  });

  it("ほかのリポジトリの push には、このプロジェクトのフックを求めない", () => {
    const { dir } = fakeRepo();
    assert.equal(decide(dir, `cd ${fakeRepo().dir} && git push`).decision, "pass");
  });
});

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

describe("PR のコメント（push-report）", () => {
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

  it("自己レビューの突き返しは、レビュー役の回数に足さず、別の行に出す", () => {
    const review = { ...check("x"), kind: "review", name: "prereview", at: "t" };
    const body = commentBody([review, { ...review, name: "self-review" }], markerOf("c"));
    assert.match(body, /\| レビュー（prereview） \| 1 \|\n\| レビュー（self-review） \| 1 \|/u);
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

  it("オーケストレーターは、人の資格で書いた記録を、人の答えと数えない", () => {
    const marked = (body: string) => readEvent({ comment: { body } }).comment.marked;
    assert.equal(marked(commentBody([], markerOf(randomUUID()))), true);
    assert.equal(marked("両方残してください"), false);
  });
});

describe("PR のコメントの、自己レビュー（push-report）", () => {
  it("自己レビューは、レビュー役の返事が来るまで載せず、来たら元の時刻のまま載せる", () => {
    const { dir, head } = fakeRepo();
    const github = fakeGithub();
    record(dir, "work", check("前の検査"));
    record(dir, "work", { ...check("自分で見た"), kind: "review", name: "self-review", head });
    record(dir, "work", check("後の検査"));
    assert.deepEqual(report(dir, github.api), []);
    assert.match(github.comments[1].body, /前の検査[^]*後の検査/u);
    assert.doesNotMatch(github.comments[1].body, /自分で見た|self-review/u);
    prereview.handle(stopEvent(reply("stop", head)), dir);
    assert.deepEqual(report(dir, github.api), []);
    const { at } = findings(dir, "work")[1];
    assert.ok(
      github.comments[1].body.includes(
        `レビュー（self-review）・突き返し・${head.slice(0, 7)}・${at}`,
      ),
    );
    assert.match(github.comments[1].body, /自分で見た[^]*src\/a\.ts:1/u);
  });

  it("載せずにおいた自己レビューは、返事の前に PR を作り直しても、次の PR に載る", () => {
    const { dir, head } = fakeRepo();
    record(dir, "work", check("前の PR"));
    record(dir, "work", { ...check("自分で見た"), kind: "review", name: "self-review", head });
    report(dir, fakeGithub().api);
    prereview.handle(stopEvent(reply("stop", head)), dir);
    const next = fakeGithub([{ number: 8 }]);
    report(dir, next.api);
    assert.match(next.comments[1].body, /自分で見た[^]*src\/a\.ts:1/u);
    assert.doesNotMatch(next.comments[1].body, /前の PR/u);
  });
});

describe("PR のコメントの、役とコマンドの種類（push-report）", () => {
  const ran = (dir: string, id: string, command = "pnpm test") =>
    activity.handle({ hook_event_name: "PreToolUse", tool_use_id: id, ...push(command, dir) }, dir);

  it("突き返しが無くても、新しい役とコマンドの種類があれば送り、増えなければ GitHub を読まない", () => {
    const { dir } = fakeRepo();
    const github = fakeGithub();
    ran(dir, "toolu_1");
    report(dir, github.api);
    assert.match(github.comments[1].body, /突き返しは無い[^]*\| bash \| test \| toolu_1 \|/u);
    ran(dir, "toolu_2", "git status");
    report(dir, github.api);
    assert.match(github.comments[1].body, /toolu_1 \|\n\| bash \| git \| toolu_2 \|/u);
    const before = github.calls.length;
    report(dir, github.api);
    assert.equal(github.calls.length, before);
  });

  it("同じブランチの次の PR に、前の PR の種類の行を載せない。前の版が残した位置も読む", () => {
    const { dir, head } = fakeRepo();
    record(dir, "work", check("前の版が送った"));
    report(dir, fakeGithub().api);
    const sent = join(dir, ".git/push-check/sent/work.json");
    writeFileSync(sent, JSON.stringify({ number: 7, from: 0, to: 1 }));
    ran(dir, "toolu_1");
    const github = fakeGithub();
    report(dir, github.api);
    assert.match(github.comments[1].body, /前の版が送った/u);
    assert.match(github.comments[1].body, /toolu_1/u);
    ran(dir, "toolu_2");
    const next = fakeGithub([{ number: 8 }]);
    report(dir, next.api);
    assert.match(next.comments[1].body, /toolu_2/u);
    assert.doesNotMatch(next.comments[1].body, /toolu_1|前の版/u);
    assert.equal(git(dir, "rev-parse", "HEAD"), head);
  });

  it("種類だけが増えたまま 1 日たったブランチの PR は探さない。突き返しが増えれば、種類も送る", () => {
    const { dir } = fakeRepo();
    ran(dir, "toolu_1");
    const old = new Date(Date.now() - 25 * 60 * 60_000);
    utimesSync(join(dir, ".git/push-check/activity/work.jsonl"), old, old);
    const github = fakeGithub();
    report(dir, github.api);
    assert.equal(github.calls.length, 0);
    record(dir, "work", check("x"));
    report(dir, github.api);
    assert.match(github.comments[1].body, /toolu_1/u);
  });

  it("種類の行は、役はすべて、コマンドは新しい 300 件までにし、全体を上限に収める", () => {
    const rows = (kind: string, count: number, word: string) =>
      Array.from({ length: count }, (_, i) => ({ kind, word, id: `${kind}_${i}_` }));
    const many = [...rows("agent", 400, "verify"), ...rows("bash", 1_000, "test")];
    const full = Array.from({ length: 3 }, () => ({ ...check("x".repeat(25_000)), at: "t" }));
    const body = commentBody(full, markerOf("c"), many);
    assert.equal(body.match(/^\| agent \|/gmu)?.length, 400);
    assert.equal(body.match(/^\| bash \|/gmu)?.length, MAX_COMMANDS);
    assert.ok(body.includes("bash_999_") && !body.includes("bash_699_"));
    assert.match(body, /古い 2 件の中身は省いた/u);
    const longest = many.map((a) => ({ ...a, id: a.id.padEnd(64, "x") }));
    const time = { ...check(""), kind: "time", at: "2026-12-22T06:31:23.945Z", ms: 12_340 };
    const times = Array.from({ length: 500 }, () => ({ ...time, name: "lint:workflows" }));
    const all = [{ ...check("x"), at: "t" }, ...full, ...times];
    for (const active of [longest, [...longest, ...longest, ...longest]]) {
      assert.ok(commentBody(all, markerOf(randomUUID()), active).length < 65_536);
    }
  });

  it("種類の記録が無ければ、コメントは今までと同じ", () => {
    const all = [{ ...check("x"), at: "t" }];
    assert.equal(commentBody(all, markerOf("c"), []), commentBody(all, markerOf("c")));
    assert.doesNotMatch(commentBody(all, markerOf("c")), /種別/u);
  });
});
