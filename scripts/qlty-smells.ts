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
const SOURCE = /\.[cm]?[jt]sx?$/u;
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

const textOf = (value: unknown): string => {
  const found = value ?? "";
  return typeof found === "string" ? found : JSON.stringify(found);
};

const toSmell = (issue: Record<string, unknown>): Smell => {
  const location = recordOf(issue.location);
  const message = textOf(issue.message);
  return {
    path: textOf(location.path),
    line: Number(recordOf(location.range).startLine ?? 0),
    rule: textOf(issue.ruleKey),
    message,
    name: /\): (\S+)$/u.exec(message)?.[1] ?? "",
    // 式の項の数と入れ子の深さは、value にしきい値が入り、測った値は properties.actual に入る
    value: Number(recordOf(issue.properties).actual ?? issue.value ?? 0),
    code: textOf(issue.snippet),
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

type Groups = ReadonlyMap<string, readonly Smell[]>;

const byValue = (a: Smell, b: Smell): number => b.value - a.value;

/** 組の中を値の大きい順に土台と並べ、土台より多い分と、同じ順の土台より値が大きいものを出す */
const worse = (head: readonly Smell[], base: readonly Smell[]): Smell[] => {
  const before = base.toSorted(byValue);
  return head.toSorted(byValue).filter((smell, i) => smell.value > (before[i]?.value ?? 0));
};

/** 移した先では字下げが変わるので、空白の違いを見ない */
const sameCode = (a: Smell, b: Smell): boolean =>
  a.code.replaceAll(/\s+/gu, " ") === b.code.replaceAll(/\s+/gu, " ");

const sameSmell = (a: Smell, b: Smell): boolean => a.rule === b.rule && sameCode(a, b);

/** 名前の無い smell を、コードを変えずに別のファイルへ移したものか。元のファイルに残っていれば、写しなので違う */
const isMove = (to: Smell, from: Smell, head: readonly Smell[]): boolean => {
  if (to.name !== "" || from.path === to.path) return false;
  if (from.value < to.value || !sameSmell(from, to)) return false;
  return !head.some((s) => s.path === from.path && sameSmell(s, from));
};

/**
 * 移した smell を、比べる前に両側から除く。残したまま値の順に並べると、移した先に前からある smell が押し出されて、
 * 新しいものに見える
 */
const withoutMoves = (
  head: readonly Smell[],
  base: readonly Smell[],
): { head: Smell[]; base: Smell[] } => {
  const left = [...base];
  const stays = head.filter((smell) => {
    const from = left.findIndex((b) => isMove(smell, b, head));
    if (from !== -1) left.splice(from, 1);
    return from === -1;
  });
  return { head: stays, base: left };
};

const total = (smells: readonly Smell[] = []): number =>
  smells.reduce((sum, smell) => sum + smell.value, 0);

/** 規則ごとの、土台の関数の smell のうち、変更で減った・消えた値の合計 */
const paidDown = (head: Groups, base: Groups): Map<string, number> => {
  const paid = new Map<string, number>();
  for (const [key, smells] of base) {
    const [first] = smells;
    if (first === undefined || first.name === "") continue;
    const less = Math.max(0, total(smells) - total(head.get(key)));
    paid.set(first.rule, (paid.get(first.rule) ?? 0) + less);
  }
  return paid;
};

/**
 * 土台に無い名前の関数の smell から、同じ規則で減らした分に収まるものを除く。大きい関数を割る・関数の名前を変える直しは、
 * 新しい名前の smell を生むが、負債は増えない。前からある関数の悪化は、ほかで減らしていても出す
 */
const unpaid = (added: readonly Smell[], head: Groups, base: Groups): Smell[] => {
  const paid = paidDown(head, base);
  return added.toSorted(byValue).filter((smell) => {
    if (smell.name === "" || base.has(keyOf(smell))) return true;
    const left = (paid.get(smell.rule) ?? 0) - smell.value;
    if (left >= 0) paid.set(smell.rule, left);
    return left < 0;
  });
};

/**
 * 土台より増えた・悪化した smell。base の道は、頭の名前に直しておく（名前を変えたファイルを同じファイルと見るため）。
 * 行は前後の変更でずれるので、場所では比べない。前からある smell も、値（複雑さ・return の数など）が増えたら出す
 */
export const addedSmells = (head: readonly Smell[], base: readonly Smell[]): Smell[] => {
  const compared = withoutMoves(head, base);
  const after = Map.groupBy(compared.head, keyOf);
  const before = Map.groupBy(compared.base, keyOf);
  const added = [...after].flatMap(([key, smells]) => worse(smells, before.get(key) ?? []));
  return unpaid(added, after, before);
};
