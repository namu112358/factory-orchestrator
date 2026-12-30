/**
 * 実装の見本の形と、見本の作業場所。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { GIT, git, placeRepository } from "./place.ts";

export const SAMPLES = join(import.meta.dirname, "implement");
/** 回に見せるリポジトリの名前 */
export const REPOSITORY = "example-owner/example-repo";

/** 過去の Issue と、それを直した PR */
export type Sample = {
  issue: number;
  title: string;
  body: string;
  labels: string[];
  /** 直す前の commit */
  before: string;
  /** 直した後の commit（squash でマージした 1 つ） */
  after: string;
  /**
   * PR が足した・変えたテストのパス（テストが読む台も入れる）。中身は after から取り出す。前からある口を通して確かめるテストだけにする
   * （PR が新しく付けた名前や、Issue に無い決めごとを確かめるテストは、正しい別解も落とす）
   */
  tests: string[];
};

export const readSamples = (dir: string): Sample[] =>
  readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Sample);

const hasCommit = (from: string, commit: string): boolean => {
  try {
    execFileSync(GIT, ["-C", from, "cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** 浅い clone では、見本の commit が無いことがある */
export function assertCommits(from: string, { issue, before, after }: Sample): void {
  const missing = [before, after].filter((commit) => !hasCommit(from, commit));
  if (missing.length === 0) return;
  // 全部を持つ clone に --depth を付けると、浅い clone に変わる
  const shallow = git(from, "rev-parse", "--is-shallow-repository").trim() === "true";
  const fetch = `git fetch ${shallow ? "--depth=1 " : ""}origin ${missing.join(" ")}`;
  throw new Error(`見本 ${issue} の commit が無い。次を流してから、やり直す: ${fetch}`);
}

type Place = { from: string; sample: Sample; repository: string };

/** 直す前の中身だけの git（dir の repo）。`origin/main` は、負債の検査が土台にする */
export function placeStart(dir: string, { from, sample, repository }: Place): string {
  placeRepository(dir, { from, commit: sample.before, repository });
  const repo = join(dir, "repo");
  git(repo, "update-ref", "refs/remotes/origin/main", "start");
  return repo;
}

/** 測る中身は何でもよい。見本の commit が使う版の Qlty CLI を、その commit のスクリプトに取らせる */
const FETCH_QLTY =
  'import { measureSmells } from "./scripts/qlty-smells.ts"; measureSmells(".", ["scripts/qlty-smells.ts"]);';

/**
 * 外に出られない中で流すものを、先に入れる。流すのは main にあった commit のコードだけなので、隔離の外でよい。
 * ハードリンクにしない（採点中の書き込みが、pnpm の store を通ってほかの作業場所に及ぶ）
 */
export function installTools(repo: string): void {
  const run = (command: string, ...args: string[]) =>
    execFileSync(command, args, { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
  run("pnpm", "install", "--frozen-lockfile", "--package-import-method=copy");
  run(
    process.execPath,
    "--experimental-strip-types",
    "--no-warnings",
    "--input-type=module",
    "--eval",
    FETCH_QLTY,
  );
  if (!existsSync(join(repo, "node_modules", ".cache", "qlty")))
    throw new Error("Qlty CLI を、見本の作業場所に置けなかった");
}
