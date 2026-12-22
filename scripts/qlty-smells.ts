/**
 * Qlty CLI で、変えたファイルの smells を測り、土台と比べる（scripts/debt-gate.ts から使う）。
 * Qlty CLI は npm に無いので、版と hash を固定して Qlty の配り場から取り、node_modules/.cache/qlty/ に置く
 * （pnpm install で消えたら取り直す）。
 */
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { arch, platform } from "node:os";
import { join, resolve } from "node:path";

const VERSION = "0.682.1";
const RELEASES = "https://qlty-releases.s3.amazonaws.com/qlty";
/** 配り場の `<file>.sha256` と同じ値。Linux は静的に結んだ musl の版にする（glibc の版を問わない） */
const SHA256: Readonly<Record<string, string>> = {
  "x86_64-unknown-linux-musl": "f4ba9045e6f2feba6a98dca3641e661b0604f2534a6f803309597f56d1ca9931",
  "aarch64-unknown-linux-musl": "1e568e550926c5e198e1959b3ef0edaa329ba66f28151b937cddc1e68304570b",
  "x86_64-apple-darwin": "3a40c3b8ecb516e8ef61f13664ebecb3c830a4dbeaea44be4922420f607ea166",
  "aarch64-apple-darwin": "092aaf1b92d03258f503602cae4f455877903e3461ce81525242b7b11d3e170a",
};
const MACHINES: Readonly<Record<string, string>> = { x64: "x86_64", arm64: "aarch64" };
const SYSTEMS: Readonly<Record<string, string>> = {
  linux: "unknown-linux-musl",
  darwin: "apple-darwin",
};
const SOURCE = /\.[cm]?[jt]s$/u;
const CACHE = resolve(import.meta.dirname, "..", "node_modules", ".cache", "qlty", VERSION);

export const qltyTarget = (os: string, cpu: string): string | undefined => {
  const machine = MACHINES[cpu];
  const system = SYSTEMS[os];
  return machine === undefined || system === undefined ? undefined : `${machine}-${system}`;
};

export interface Smell {
  path: string;
  line: number;
  rule: string;
  message: string;
  /** 関数の smell は関数の名前、ほか（ファイル・重複・式・入れ子）は空 */
  name: string;
  /** 測った値（複雑さ・return の数・式の項の数・入れ子の深さ・重複の行数） */
  value: number;
  /** smell の場所のコード。名前の無い smell を、別のファイルへ移したものと見分ける */
  code: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const recordOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const toSmell = (issue: Record<string, unknown>): Smell => {
  const location = recordOf(issue.location);
  const message = String(issue.message ?? "");
  return {
    path: String(location.path ?? ""),
    line: Number(recordOf(location.range).startLine ?? 0),
    rule: String(issue.ruleKey ?? ""),
    message,
    name: /\): (\S+)$/u.exec(message)?.[1] ?? "",
    value: Number(issue.value ?? 0),
    code: String(issue.snippet ?? ""),
  };
};

/** `qlty smells --json` の答えを読む */
export const smellsOf = (json: unknown): Smell[] => {
  if (!Array.isArray(json)) throw new Error("qlty smells の答えが配列でない");
  return json.filter(isRecord).map(toSmell);
};

const exec = (command: string, args: readonly string[], options: SpawnSyncOptions = {}): string => {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} が ${result.status} で終わった\n${String(result.stderr)}`,
    );
  return String(result.stdout);
};

const sha256 = (file: string): string =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

const download = (target: string, exe: string): void => {
  const archive = join(CACHE, "qlty.tar.xz");
  const url = `${RELEASES}/v${VERSION}/qlty-${target}.tar.xz`;
  mkdirSync(CACHE, { recursive: true });
  exec("curl", ["--fail", "--silent", "--show-error", "--location", "--output", archive, url]);
  if (sha256(archive) !== SHA256[target])
    throw new Error(`Qlty CLI ${VERSION}（${target}）の hash が合わない: ${url}`);
  exec("tar", ["-xJf", archive, "-C", CACHE, "--strip-components=1", `qlty-${target}/qlty`]);
  rmSync(archive);
  if (!existsSync(exe)) throw new Error(`Qlty CLI を取り出せなかった: ${url}`);
};

const binary = (): string => {
  const target = qltyTarget(platform(), arch());
  if (target === undefined) throw new Error(`Qlty CLI の版が無い OS（${platform()}・${arch()}）`);
  const exe = join(CACHE, "qlty");
  if (!existsSync(exe)) download(target, exe);
  return exe;
};

/**
 * cwd の作業木で、paths（cwd からの道）の smells を測る。テスト（.qlty/qlty.toml の test_patterns）は測らない。
 * 使い方の記録を Qlty へ送らず、Qlty Cloud の設定ではなく .qlty/qlty.toml を使う
 */
export const measureSmells = (cwd: string, paths: readonly string[]): Smell[] => {
  if (paths.length === 0) return [];
  const args = ["--no-upgrade-check", "--no-cloud-config", "smells", "--json", "--quiet", ...paths];
  const out = exec(binary(), args, {
    cwd,
    env: { ...process.env, QLTY_TELEMETRY: "off" },
    maxBuffer: 64 * 1024 * 1024,
  });
  return smellsOf(JSON.parse(out));
};

/** 変えたソースのファイル。before は土台での名前（足したファイルは undefined） */
export interface Change {
  path: string;
  before: string | undefined;
}

/** `git diff --name-status -M` の行と、git がまだ追っていないファイルの一覧から作る */
export const changesOf = (nameStatus: string, untracked: string): Change[] => {
  const changes: Change[] = [];
  for (const line of nameStatus.split("\n")) {
    const [status = "", first = "", second = first] = line.split("\t");
    if (status.startsWith("R")) changes.push({ path: second, before: first });
    if (status === "M") changes.push({ path: first, before: first });
    if (status === "A") changes.push({ path: first, before: undefined });
  }
  for (const path of untracked.split("\n"))
    if (path !== "") changes.push({ path, before: undefined });
  return changes.filter((c) => SOURCE.test(c.path));
};

/**
 * 関数の smell は「規則・関数の名前」で組にし、ファイルを鍵に入れない。関数を別のファイルへ移す分割（負債を減らす直し）を、
 * 新しい smell と見ないため。名前の無い smell は「規則・ファイル」で組にする。規則だけで組にすると、あるファイルで 1 つ消して
 * 別のファイルに 1 つ足したときに差が消える
 */
const keyOf = (smell: Smell): string =>
  smell.name === "" ? `${smell.rule}\0${smell.path}\0` : `${smell.rule}\0\0${smell.name}`;

const byValue = (a: Smell, b: Smell): number => b.value - a.value;

/** 組の中を値の大きい順に土台と並べ、土台より多い分と、同じ順の土台より値が大きいものを出す */
const worse = (head: readonly Smell[], base: readonly Smell[]): Smell[] => {
  const before = base.toSorted(byValue);
  return head.toSorted(byValue).filter((smell, i) => smell.value > (before[i]?.value ?? 0));
};

const inOtherFile =
  (smell: Smell) =>
  (b: Smell): boolean =>
    b.path !== smell.path && b.rule === smell.rule;

/** 名前の無い smell を、コードを変えずに別のファイルへ移しただけか */
const movedFrom =
  (base: readonly Smell[]) =>
  (smell: Smell): boolean =>
    smell.name === "" &&
    base.filter(inOtherFile(smell)).some((b) => b.code === smell.code && b.value >= smell.value);

/**
 * 土台より増えた・悪化した smell。base の道は、頭の名前に直しておく（名前を変えたファイルを同じファイルと見るため）。
 * 行は前後の変更でずれるので、場所では比べない。前からある smell も、値（複雑さ・return の数など）が増えたら出す
 */
export const addedSmells = (head: readonly Smell[], base: readonly Smell[]): Smell[] => {
  const before = Map.groupBy(base, keyOf);
  const moved = movedFrom(base);
  return [...Map.groupBy(head, keyOf)]
    .flatMap(([key, smells]) => worse(smells, before.get(key) ?? []))
    .filter((smell) => !moved(smell));
};
