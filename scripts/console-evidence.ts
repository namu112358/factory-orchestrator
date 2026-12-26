/**
 * 管理画面の変更前と変更後を、同じ見本・同じ操作で撮り、1 つの HTML にまとめる（docs/jobs/implement.md の「証拠を付ける」）。
 *
 *   pnpm run console:evidence [--out /tmp/evidence.html] [--only 起動先]
 *
 * 変更前は origin/main との merge-base を別の作業木に出して組み立てる。変更後は今の作業木（commit していない変更も入る）。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readArgs } from "./args.ts";
import { encoder, launchBrowser, takeAll } from "./console-camera.ts";
import { SCENES } from "./console-scenes.ts";
import { fittingPage, type Take } from "./evidence-page.ts";
import { tempDir, writeInside } from "./paths.ts";

const ROOT = join(import.meta.dirname, "..");
const USAGE = "[--out /tmp/evidence.html] [--only 場面の名前の一部]";
/** git は PATH から探さない（scripts/debt-gate.ts と同じ理由） */
const GIT = "/usr/bin/git";

const git = (...args: string[]): string =>
  execFileSync(GIT, args, { cwd: ROOT, encoding: "utf8" }).trim();

const build = (root: string): void => {
  execFileSync(process.execPath, ["--run", "build:console"], { cwd: root, stdio: "ignore" });
};

/** pnpm も PATH から探さず、この道具を動かしている pnpm をそのまま使う（JavaScript のことも、実行ファイルのこともある） */
function install(root: string): void {
  const pnpm = process.env.npm_execpath;
  if (pnpm === undefined) throw new Error("pnpm run console:evidence で流す");
  const [file, ...first] = /\.[cm]?js$/u.test(pnpm) ? [process.execPath, pnpm] : [pnpm];
  const args = [...first, "install", "--frozen-lockfile", "--prefer-offline"];
  execFileSync(file, args, { cwd: root, stdio: "ignore" });
}

async function withBase<T>(commit: string, run: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "console-base-"));
  try {
    git("worktree", "add", "--detach", "--quiet", root, commit);
    install(root);
    build(root);
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
    git("worktree", "prune");
  }
}

const { values } = readArgs(
  {
    options: {
      out: { type: "string", default: join(tempDir(process.env), "evidence.html") },
      only: { type: "string", default: "" },
    },
  },
  USAGE,
);
const scenes = SCENES.filter((scene) => scene.name.includes(values.only));
if (scenes.length === 0) throw new Error(`「${values.only}」を含む場面がありません`);
const before = git("merge-base", "origin/main", "HEAD");
const dirty = git("status", "--porcelain") === "" ? "" : "（commit していない変更を含む）";
build(ROOT);
const browser = await launchBrowser();
try {
  const encode = await encoder(browser);
  const camera = { browser, encode };
  console.log("変更前を撮っています");
  const old = await withBase(before, (root) => takeAll(camera, scenes, { root, older: true }));
  console.log("変更後を撮っています");
  const now = await takeAll(camera, scenes, { root: ROOT, older: false });
  const none: Take = { shots: [] };
  const pairs = scenes.map(({ name }) => ({
    name,
    before: old.get(name) ?? none,
    after: now.get(name) ?? none,
  }));
  const commits = { before, after: `${git("rev-parse", "HEAD")}${dirty}` };
  const html = await fittingPage(pairs, commits, encode);
  writeInside(values.out, tempDir(process.env), html);
  console.log(`書きました: ${values.out}（${html.length} 文字）`);
  const broken = pairs.filter((pair) => pair.after.failed !== undefined);
  for (const { name, after } of broken) console.error(`変更後でできない: ${name}: ${after.failed}`);
  if (broken.length > 0) process.exitCode = 1;
} finally {
  await browser.close();
}
