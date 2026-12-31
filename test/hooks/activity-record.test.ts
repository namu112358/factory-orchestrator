import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as activity from "../../.claude/hooks/activity-record.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as pushReport from "../../.claude/hooks/push-report.mjs";

const { activities, activityOf, commandWord, handle } = activity;
const HOOK = join(import.meta.dirname, "../../.claude/hooks/activity-record.mjs");
const AGENTS = join(import.meta.dirname, "../../.claude/agents");

const git = (dir: string, ...args: string[]) =>
  execFileSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" }).trim();
const WHO = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

function fakeRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "activity-test-")));
  git(dir, "init", "-q", "-b", "work");
  git(dir, ...WHO, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "x");
  return dir;
}

const bash = (command: unknown, id = "toolu_1", cwd?: string) => ({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_use_id: id,
  tool_input: { command },
  cwd,
});
const ended = (agent_type: string | undefined, agent_id = "a1b2") => ({
  hook_event_name: "SubagentStop",
  agent_type,
  agent_id,
  last_assistant_message: "返事の本文",
});
const logOf = (dir: string) => join(dir, ".git/push-check/activity/work.jsonl");
const run = (dir: string, input: string) =>
  spawnSync(process.execPath, [HOOK], {
    encoding: "utf8",
    input,
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });

describe("サブエージェントの役の見分け", () => {
  it("4 つの役と、その他を見分ける。種類の名前が無いものは残さない", () => {
    const wordOf = (type: string | undefined) => activityOf(ended(type))?.word;
    assert.equal(wordOf("factory-prereview"), "review");
    assert.equal(wordOf("factory-verify"), "verify");
    assert.equal(wordOf("factory-classify"), "classify");
    assert.equal(wordOf("factory-code"), "code");
    for (const type of ["general-purpose", "Explore", "constructor", "review"]) {
      assert.equal(wordOf(type), "other", type);
    }
    assert.equal(activityOf(ended("")), null);
    assert.equal(activityOf(ended(undefined)), null);
  });

  it("定義のある役は、どれもその他にならない", () => {
    for (const file of readdirSync(AGENTS)) {
      assert.notEqual(activityOf(ended(file.replace(/\.md$/u, "")))?.word, "other", file);
    }
  });
});

describe("コマンドの種類の見分け（commandWord）", () => {
  const CASES: Record<string, string[]> = {
    test: [
      "pnpm test",
      "pnpm run test:hooks",
      "pnpm run --silent test",
      "pnpm --dir console test",
      "npm test",
      "pnpm run test:coverage",
      "pnpm exec vitest run test/worker/a.test.ts -t 'x'",
      "pnpm exec -- vitest run",
      "npx --yes vitest",
      "node_modules/.bin/vitest run",
      'node --experimental-strip-types --import ./a.mjs --test "test/core/*.test.ts"',
      "WRANGLER_SEND_METRICS=false node --run test:worker",
      "node --run=test:core",
      "node .claude/hooks/local-ci/scripts/run.mjs",
      "pnpm exec ast-grep test --skip-snapshot-tests",
      "cd /repo && timeout 600 pnpm test 2>&1 | tail -20",
      "bash -c 'pnpm test'",
      'bash -lc "pnpm test"',
    ],
    check: [
      "pnpm run typecheck",
      "pnpm run lint:oxlint",
      "pnpm run format:check",
      "node --run debt:qlty",
      "pnpm exec tsc --noEmit",
      "pnpm oxlint src",
      "node_modules/.bin/fallow audit",
      "ast-grep scan",
    ],
    deps: ["pnpm install", "pnpm i --frozen-lockfile", "npm ci", "pnpm add -D x", "pip install x"],
    git: ["git status", "git -C /repo log", "cd /repo && git push -u origin x"],
    other: [
      "ls",
      "test -f package.json",
      "[ -d test ]",
      'echo "pnpm test"',
      "grep -rn 'git push' docs",
      "gh api repos/o/r/pulls",
      "pnpm run build:console",
      "pnpm",
      "node scripts/x.ts",
      "constructor",
      "",
      "'閉じていない",
    ],
  };

  for (const [word, commands] of Object.entries(CASES)) {
    it(`${word} に分ける`, () => {
      for (const command of commands) assert.equal(commandWord(command), word, command);
    });
  }

  it("つないだ行は、書いた順でなく、test・check・deps・git の順で先に当たった 1 語にする", () => {
    assert.equal(commandWord("git pull && pnpm install && pnpm run lint && pnpm test"), "test");
    assert.equal(commandWord("git pull; pnpm install\npnpm run typecheck"), "check");
    assert.equal(commandWord("git fetch origin main || pnpm install"), "deps");
    assert.equal(commandWord("ls && git status"), "git");
  });

  it("動かない文（ヒアドキュメントの中身・注釈の行）は数えず、その後のコマンドは数える", () => {
    const heredoc = "cat > a.md <<'EOF'\npnpm test\nEOF\n";
    assert.equal(commandWord(heredoc), "other");
    assert.equal(commandWord(`${heredoc}git add a.md`), "git");
    assert.equal(commandWord(`git commit -m "$(cat <<'EOF'\npnpm test\nEOF\n)"`), "git");
    assert.equal(commandWord("# don't: pnpm test\npnpm run lint"), "check");
    assert.equal(commandWord("pnpm test <<< EOF\ngit status"), "test");
  });

  it("ヒアドキュメントでない << の後の行も数える。- の入った終わりの印も読む", () => {
    assert.equal(commandWord("echo $((1<<2))\npnpm test"), "test");
    assert.equal(commandWord("git commit -m 'a << b'\npnpm test"), "test");
    assert.equal(commandWord("grep '<<EOF' a\npnpm run lint"), "check");
    assert.equal(commandWord("cat <<'END-X' > a\npnpm test\nEND-X\ngit status"), "git");
  });

  it("行の終わりの注釈は数えず、注釈の中の引用符で、後ろの行を見落とさない", () => {
    assert.equal(commandWord("ls # don't\npnpm test"), "test");
    assert.equal(commandWord('ls # "\npnpm run lint'), "check");
    assert.equal(commandWord("git status # 後で; pnpm test"), "git");
    assert.equal(commandWord("(ls; # don't\npnpm test)"), "test");
    assert.equal(commandWord("x=$(ls # don't\n)\npnpm test"), "test");
  });

  it("`…` の中の注釈は、閉じる ` で終わる", () => {
    assert.equal(commandWord("echo `date # x` && pnpm test"), "test");
    assert.equal(commandWord('echo "`date # x`" && pnpm test'), "test");
    assert.equal(commandWord("echo `# don't` && pnpm test"), "test");
    assert.equal(commandWord("V=`git rev-parse HEAD # head`; pnpm test"), "test");
    assert.equal(commandWord("ls # `x` don't\npnpm test"), "test");
  });

  it("注釈でない # の後は数える", () => {
    assert.equal(commandWord("echo a#b ${#x} $# && pnpm test"), "test");
    assert.equal(commandWord("echo 'a # b' && pnpm test"), "test");
    assert.equal(commandWord(String.raw`echo "a \" # b" && pnpm test`), "test");
    assert.equal(commandWord('git commit -m "$(printf "a # b")" && pnpm test'), "test");
    assert.equal(commandWord('git commit -m "a\n#12"\npnpm test'), "test");
    assert.equal(commandWord("echo `ls` \\# && pnpm test"), "test");
  });

  it("文字列でないコマンドは other", () => {
    for (const command of [undefined, null, 1, {}]) assert.equal(commandWord(command), "other");
  });
});

describe("手元の記録（activity-record）", () => {
  it("秘密の値・パス・返事を渡しても、ファイルとコメントに、種別・ID・語のほかは残らない", () => {
    const dir = fakeRepo();
    const command = "API_TOKEN=s3cret-value pnpm test /home/me/private.ts";
    handle({ ...bash(command, "toolu_1", dir), transcript_path: "/home/me/t.jsonl" }, dir);
    handle({ ...ended("factory-verify"), cwd: dir }, dir);
    const expected = [
      { kind: "bash", id: "toolu_1", word: "test" },
      { kind: "agent", id: "a1b2", word: "verify" },
    ];
    const lines = readFileSync(logOf(dir), "utf8").trimEnd().split("\n");
    assert.deepEqual(
      lines.map((line) => JSON.parse(line)),
      expected,
    );
    const body = pushReport.commentBody([], pushReport.markerOf("c"), activities(dir, "work"));
    assert.deepEqual(body.match(/^\| (?:bash|agent) .*$/gmu)?.toSorted(), [
      "| agent | verify | a1b2 |",
      "| bash | test | toolu_1 |",
    ]);
    assert.doesNotMatch(body, /s3cret|private|\/home|返事/u);
  });

  it("形の合わない ID・ほかの出来事・ほかの道具は残さない", () => {
    const wrong = ["", "/home/me", "a b", "a|b", "a\nb", "a".repeat(65), 1, undefined];
    for (const id of wrong) {
      assert.equal(activityOf({ ...bash("git status"), tool_use_id: id }), null, String(id));
      assert.equal(activityOf({ ...ended("factory-prereview"), agent_id: id }), null, String(id));
    }
    assert.equal(activityOf({ ...bash("git status"), hook_event_name: "PostToolUse" }), null);
    assert.equal(activityOf({ ...bash("git status"), tool_name: "Read" }), null);
    assert.equal(activityOf(null), null);
  });

  it("壊れた行・一覧に無い語の行は読み飛ばし、同じ ID は 1 件にする", () => {
    const dir = fakeRepo();
    handle(ended("factory-prereview"), dir);
    const added = [
      '{"kind":"bash","id"',
      "null",
      '{"kind":"bash","id":"toolu_9","word":"pnpm test"}',
      '{"kind":"toString","id":"toolu_9","word":"test"}',
      '{"kind":"bash","id":"toolu_2","word":"git","command":"git push"}',
    ];
    appendFileSync(logOf(dir), `${added.join("\n")}\n`);
    handle(ended("factory-prereview"), dir);
    assert.deepEqual(activities(dir, "work"), [
      { kind: "agent", id: "a1b2", word: "review" },
      { kind: "bash", id: "toolu_2", word: "git" },
    ]);
  });

  it("worktree で動かしたものは、その worktree のブランチに残す。ほかの場所なら、プロジェクトのブランチ", () => {
    const dir = fakeRepo();
    git(dir, "worktree", "add", "-q", "-b", "side", `${dir}-tree`);
    handle(bash("git status", "toolu_1", `${dir}-tree`), dir);
    handle(bash("git status", "toolu_2", tmpdir()), dir);
    const ids = (branch: string) => activities(dir, branch).map((a: { id: string }) => a.id);
    assert.deepEqual(ids("side"), ["toolu_1"]);
    assert.deepEqual(ids("work"), ["toolu_2"]);
  });
});

describe("フックとして動かす（activity-record）", () => {
  it("残して、何も出さずに exit 0 で終わる", () => {
    const dir = fakeRepo();
    const { status, stdout, stderr } = run(dir, JSON.stringify(bash("pnpm test", "toolu_1", dir)));
    assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: "", stderr: "" });
    assert.equal(activities(dir, "work").length, 1);
  });

  it("壊れた入力・git でない場所・書けない置き場でも exit 0 で終わり、入力を出さない", () => {
    const dir = fakeRepo();
    for (const input of ["", "s3cret{", "null", "[]", '{"hook_event_name":"PreToolUse"}']) {
      const { status, stdout, stderr } = run(dir, input);
      assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: "", stderr: "" }, input);
    }
    assert.ok(!existsSync(logOf(dir)));
    const input = JSON.stringify(bash("echo s3cret", "toolu_1", dir));
    assert.equal(run(mkdtempSync(join(tmpdir(), "activity-none-")), input).status, 0);
    // 置き場のフォルダの所にファイルがあると、root でも書けない
    mkdirSync(join(dir, ".git/push-check"));
    writeFileSync(join(dir, ".git/push-check/activity"), "");
    const { status, stdout, stderr } = run(dir, input);
    assert.deepEqual({ status, stdout }, { status: 0, stdout: "" });
    assert.equal(stderr, "activity-record: 記録できなかった\n");
  });
});
