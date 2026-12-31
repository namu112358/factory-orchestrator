import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { failedAnswer } from "../../scripts/guide-trial/claude.ts";
import { placeTools } from "../../scripts/guide-trial/place.ts";
import { repositoryPlaces, settingsOf } from "../../scripts/guide-trial/sandbox.ts";

function tempFolder(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guide-trial-test-")));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

const settings = settingsOf({
  out: "/out",
  own: "7-before-1",
  others: ["runs.jsonl", "7-after-1", "7-before-10"],
  closed: ["/work/tree", "/main/.git"],
});

const inside = (path: string, places: readonly string[]): boolean =>
  places.some((place) => path === place || path.startsWith(`${place}/`));

/** allowRead は、denyRead で塞いだ中を開け直す */
const readableByShell = (path: string): boolean => {
  const { allowRead, denyRead } = settings.sandbox.filesystem;
  return inside(path, allowRead) || !inside(path, denyRead);
};

/** deny は allow に勝ち、どちらにも無いものは dontAsk が断る */
const readableByTools = (path: string): boolean => {
  const places = (rules: readonly string[]): string[] =>
    rules.flatMap((rule) => /^Read\(\/(.+)\/\*\*\)$/u.exec(rule)?.[1] ?? []);
  const { allow, deny } = settings.permissions;
  return inside(path, places(allow)) && !inside(path, places(deny));
};

test("自分の回のフォルダは、シェルでも道具でも読める", () => {
  for (const path of ["/out/7-before-1/tmp/claim.json", "/out/7-before-1/repo/a.ts"]) {
    assert.ok(readableByShell(path), path);
    assert.ok(readableByTools(path), path);
  }
});

test("このリポジトリ・本体の .git・ほかの回・結果の控えは、シェルでも道具でも読めない", () => {
  for (const path of [
    "/work/tree/scripts/guide-trial/refine/7.json",
    "/main/.git/HEAD",
    "/out/7-after-1/state.json",
    "/out/7-before-10/state.json",
    "/out/runs.jsonl",
  ]) {
    assert.ok(!readableByShell(path), path);
    assert.ok(!readableByTools(path), path);
  }
  // 自分の回を開け直していないことに頼らず、拒む決まりそのものがある
  for (const place of ["/work/tree", "/main/.git", "/out/7-after-1", "/out/runs.jsonl"])
    assert.ok(settings.permissions.deny.includes(`Read(/${place}/**)`), place);
});

test("回のシェルに、セッションの認証の環境変数とファイルを見せない", () => {
  const env = {
    HOME: "/h",
    PATH: "/bin",
    GH_TOKEN: "x",
    ANTHROPIC_API_KEY: "x",
    CLAUDE_CODE_OAUTH_TOKEN: "x",
    HTTPS_PROXY: "http://user:x@proxy",
    NODE_EXTRA_CA_CERTS: "/ca.crt",
    CLAUDE_SESSION_INGRESS_TOKEN_FILE: "/elsewhere/token",
    GOOGLE_APPLICATION_CREDENTIALS: "/elsewhere/google.json",
  };
  const { sandbox, permissions } = settingsOf(
    { out: "/out", own: "a", others: [], closed: [] },
    env,
  );
  const { envVars, files } = sandbox.credentials;
  const names = envVars.map(({ name }) => name);
  // Claude Code 自身に渡すもののうち、認証と送り先は全部。渡さないもの（GH_TOKEN）は、挙げるまでもない
  assert.deepEqual(names, [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "HTTPS_PROXY",
    "CLAUDE_SESSION_INGRESS_TOKEN_FILE",
  ]);
  const paths = new Set(files.map(({ path }) => path));
  for (const path of [
    "/h/.claude.json",
    "/h/.claude/.credentials.json",
    "/h/.claude/backups",
    "/h/.config/gh",
    "/elsewhere/token",
    "/elsewhere/google.json",
  ]) {
    assert.ok(paths.has(path), path);
    assert.ok(permissions.deny.includes(`Read(/${path})`), path);
  }
  assert.ok(!paths.has("/ca.crt"));
  const moved = settingsOf(
    { out: "/out", own: "a", others: [], closed: [] },
    { ...env, CLAUDE_CONFIG_DIR: "/moved" },
  );
  for (const path of ["/moved/.claude.json", "/moved/backups"])
    assert.ok(moved.permissions.deny.includes(`Read(/${path})`), path);
  assert.ok([...envVars, ...files].every(({ mode }) => mode === "deny"));
});

test("worktree で流すと、本体の .git と作業の木、ほかの worktree も塞ぐ", (t) => {
  const dir = tempFolder(t);
  const main = join(dir, "main");
  const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { stdio: "ignore" });
  git("init", main);
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  git("-C", main, ...author, "commit", "--allow-empty", "--no-verify", "-m", "a");
  for (const name of ["one", "two"])
    git("-C", main, "worktree", "add", "--detach", join(dir, name));
  assert.deepEqual(
    new Set(repositoryPlaces(join(dir, "one"))),
    new Set([join(dir, "one"), join(dir, "two"), main, join(main, ".git")]),
  );
});

test("時間切れの長さは、渡した値で理由に残す", () => {
  assert.match(failedAnswer({ killed: true }, "", 60 * 60_000).error ?? "", /^60 分で時間切れ/u);
});

test("偽の道具は、渡したスクリプトが答える", (t) => {
  const dir = tempFolder(t);
  const cli = join(dir, "cli.ts");
  writeFileSync(cli, "console.log(process.argv.slice(2).join(' '));\n");
  placeTools(dir, cli);
  const out = execFileSync(join(dir, "bin", "gh"), ["pr", "list"], { encoding: "utf8" });
  assert.equal(out, "gh pr list\n");
  assert.equal(readFileSync(join(dir, "bin", "fake-cli.ts"), "utf8"), readFileSync(cli, "utf8"));
});
