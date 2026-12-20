/**
 * Qlty CLI で、変えたファイルの smells を測り、土台と比べる（scripts/debt-gate.ts から使う）。
 * Qlty CLI は npm に無いので、版と hash を固定して Qlty の配り場から取り、node_modules/.cache/qlty/ に置く
 * （npm ci で消えたら取り直す）。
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

const keyOf = (path: string, smell: Smell): string => `${path}\0${smell.rule}\0${smell.name}`;

/**
 * 土台より増えた smell。行は前後の変更でずれ、重複・入れ子・式の smell は中を少し変えるだけで字も変わるので、
 * 「ファイル・規則・関数の名前」ごとの数で比べる。増えた組は、頭のその組の smell をみな出す（どれが新しいかは決められない）
 */
export const addedSmells = (
  head: readonly Smell[],
  base: readonly Smell[],
  changes: readonly Change[],
): Smell[] => {
  const before = new Map(changes.map((c) => [c.path, c.before]));
  const counts = Map.groupBy(base, (smell) => keyOf(smell.path, smell));
  const grouped = Map.groupBy(head, (smell) => keyOf(before.get(smell.path) ?? smell.path, smell));
  return [...grouped].flatMap(([key, smells]) =>
    smells.length > (counts.get(key)?.length ?? 0) ? smells : [],
  );
};
