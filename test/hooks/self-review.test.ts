import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { findings, saveVerdict, verdictOf } from "../../.claude/hooks/findings.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { refusal } from "../../.claude/hooks/prereview-push.mjs";

const SCRIPT = join(import.meta.dirname, "../../.claude/hooks/self-review.mjs");

const git = (dir: string, ...args: string[]) =>
  execFileSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" }).trim();

function commit(dir: string) {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  git(dir, ...who, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "x");
  return git(dir, "rev-parse", "HEAD");
}

function fakeRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "self-review-test-")));
  git(dir, "init", "-q", "-b", "work");
  return { dir, head: commit(dir) };
}

/** 書いた本人と同じに、コマンドとして流す */
function run(dir: string, args: string[], body = "") {
  const { status, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: dir,
    encoding: "utf8",
    input: body,
  });
  return { status, stderr };
}

const OK = { status: 0, stderr: "" };
const refused = (result: ReturnType<typeof run>, reason: RegExp) => {
  assert.equal(result.status, 1);
  assert.match(result.stderr, reason);
};

describe("自己レビューの記録（self-review）", () => {
  it("始まりの時刻を 1 行めに置き、レビュー役と違う名前で、見た commit に 1 件残す", () => {
    const { dir, head } = fakeRepo();
    const before = Date.now();
    assert.deepEqual(run(dir, ["start"]), OK);
    assert.deepEqual(run(dir, ["stop"], "- a.ts:1 — テストが無い\n"), OK);
    const [found, ...rest] = findings(dir, "work");
    assert.deepEqual(rest, []);
    assert.deepEqual(
      [found.kind, found.name, found.verdict, found.head],
      ["review", "self-review", "stop", head],
    );
    const [, startedAt = "", body] =
      /^self-review: start=(\S+Z)\n([^]*)$/u.exec(found.output) ?? [];
    assert.equal(new Date(startedAt).toISOString(), startedAt);
    assert.ok(before <= Date.parse(startedAt) && startedAt <= found.at);
    assert.equal(body, "- a.ts:1 — テストが無い");
  });

  it("合格でも、レビュー役の合格が無い commit の push は断られる", () => {
    const { dir, head } = fakeRepo();
    run(dir, ["start"]);
    assert.deepEqual(run(dir, ["pass"], "止める指摘は無い"), OK);
    assert.equal(verdictOf(dir, head), null);
    const line = `refs/heads/work ${head} refs/heads/work ${"0".repeat(40)}\n`;
    assert.match(refusal(dir, line, false) ?? "", /合格が無い/u);
  });

  it("レビュー役の結果が先にある commit では、短い SHA で渡しても、始まりも結果も断る", () => {
    const { dir, head } = fakeRepo();
    run(dir, ["start"]);
    saveVerdict(dir, head, "stop");
    for (const args of [["start"], ["pass"], ["stop", head.slice(0, 8)]])
      refused(run(dir, args, "x"), /レビュー役の結果がもうある/u);
    assert.deepEqual(findings(dir, "work"), []);
  });

  it("始まりの無い結果・同じ commit への 2 回めの結果は断る。足した commit は、始めからやり直す", () => {
    const { dir } = fakeRepo();
    refused(run(dir, ["pass"], "x"), /始まりが無い/u);
    run(dir, ["start"]);
    assert.deepEqual(run(dir, ["pass"], "1 回め"), OK);
    git(dir, "checkout", "-q", "-b", "other");
    refused(run(dir, ["stop"], "2 回め"), /自己レビューの結果がもうある/u);
    refused(run(dir, ["start"]), /自己レビューの結果がもうある/u);
    commit(dir);
    refused(run(dir, ["pass"], "x"), /始まりが無い/u);
    assert.equal(findings(dir, "work").length, 1);
    assert.deepEqual(findings(dir, "other"), []);
  });

  it("始まりを 2 回流しても、初めの時刻のまま", () => {
    const { dir } = fakeRepo();
    run(dir, ["start"]);
    const between = new Date().toISOString();
    assert.deepEqual(run(dir, ["start"]), OK);
    run(dir, ["pass"], "x");
    const [, startedAt = ""] = /start=(\S+)/u.exec(findings(dir, "work")[0].output) ?? [];
    assert.ok(startedAt !== "" && startedAt <= between);
  });

  it("空の本文・知らない commit・知らない言葉は、残さずに断る", () => {
    const { dir } = fakeRepo();
    run(dir, ["start"]);
    refused(run(dir, ["pass"], " \n"), /本文が空/u);
    refused(run(dir, ["start", "none"]), /commit が見つからない/u);
    refused(run(dir, ["ok"], "x"), /使い方/u);
    assert.deepEqual(findings(dir, "work"), []);
  });

  it("commit を含むブランチが無ければ、残せないので断る", () => {
    const { dir } = fakeRepo();
    git(dir, "checkout", "-q", "--detach");
    commit(dir);
    run(dir, ["start"]);
    refused(run(dir, ["pass"], "x"), /ブランチが無い/u);
  });
});
