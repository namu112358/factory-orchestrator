/**
 * 手元の検査で、土台（LOCAL_CI_BASE）からの変更に関わるテストのファイルだけを流す（local-ci.json の test-worker・test-console）。
 * 使い方: node scripts/changed-tests.ts <worker | console>
 *
 * 選び漏れても、列の試しが全部流すので main には入らない。それでも、関わりを確かに読めないときは全部流す。
 * Vitest の --changed を使わないのは、読み込めない module（.md など）に届くテストをいつも選び、Worker の入り口を実行環境から
 * 呼ぶテスト（import のつながりが無い）を選ばないため。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

export type Change = { status: string; path: string };
/** リポジトリのファイル。無ければ null */
export type Read = (path: string) => string | null;
/** all は、全部流す理由 */
export type Scope = { all: string } | { files: string[] };

type Suite = { config: string; tests: RegExp; entry: boolean };

/** entry は、Worker の入り口か Durable Object を、実行環境から動かすテストがあるか */
const SUITES: Record<string, Suite> = {
  worker: { config: "vitest.config.ts", tests: /^test\/worker\/.*\.test\.ts$/u, entry: true },
  console: {
    config: "console/vitest.config.ts",
    tests: /^test\/console\/.*\.test\.tsx$/u,
    entry: false,
  },
};

/** 変わったら全部流すもの。設定・依存・マイグレーション・テストの共通の部品と、この選び方 */
const SHARED = [
  /^(?:console\/)?(?:vite|vitest)\.config\.ts$/u,
  /^wrangler[^/]*\.jsonc$/u,
  /^(?:console\/)?tsconfig[^/]*\.json$/u,
  /^(?:local-ci|package)\.json$/u,
  /^pnpm-(?:lock|workspace)\.yaml$/u,
  /^migrations\//u,
  /^test\/support\//u,
  /^test\/worker\/(?!.*\.test\.ts$)/u,
  /^test\/console\/(?!.*\.test\.tsx$)/u,
  /^scripts\/changed-tests\.ts$/u,
];

/** import のつながりに出てこなければ、テストに関わらない場所。ここに無い場所は、分からないので全部流す */
const TRACED = [
  /^(?:\.claude|\.claude-plugin|\.github|\.pullfrog|\.qlty|ast-grep|console|docs|queries|rule-packs|scripts|src|test)\//u,
  // 一番上の、文書と、検査やサービスの設定
  /^(?:\.(?:dependency-cruiser\.cjs|(?:fallowrc|oxfmtrc|oxlint-complexity|oxlintrc|release-please-manifest)\.json|gitignore|mergify\.yml|prettierignore)|[^/]+\.md|(?:knip|release-[^/]+)\.json|(?:sgconfig|socket)\.yml|sonar-project\.properties)$/u,
];

const IMPORT = /\b(?:from|import)\b[\s(]*["'](?<to>(?:\.{1,2}|@)(?:\/[^"'?]*)?)["'?]/gu;
/** 読み込む先が、動かすまで分からない形 */
const OPAQUE = /\bimport(?:\.meta\.glob\b|\s*\(\s*[^"'\s)])/u;
const ENTRY = "src/index.ts";
/** テストと台が、Worker の入り口（exports）か Durable Object を動かす語 */
const RUNS_WORKER = /\b(?:exports|SELF|DIRECTOR|runInDurableObject|runDurableObjectAlarm)\b/u;
/** src/ で、Durable Object を引く語 */
const RUNS_DIRECTOR = /\b(?:directorOf|DIRECTOR)\b/u;

/** import を解けなかった。つながりを読み切れないので、全部流す */
class Unresolved extends Error {}

type Imports = (file: string) => readonly string[];

const locate = (read: Read, from: string, to: string): string => {
  const path = to.startsWith("@/")
    ? join("console/src", to.slice(2))
    : normalize(join(dirname(from), to));
  const found = [path, `${path}.ts`, `${path}.tsx`].find((name) => read(name) !== null);
  if (found === undefined) throw new Unresolved(`${from} の import を解けない: ${to}`);
  return found;
};

const parseImports = (read: Read, file: string): readonly string[] => {
  if (!/\.[cm]?[jt]sx?$/u.test(file)) return [];
  const text = read(file) ?? "";
  if (OPAQUE.test(text)) throw new Unresolved(`${file} に、読み込む先の分からない import がある`);
  return [...text.matchAll(IMPORT)].map(({ groups }) => locate(read, file, groups?.["to"] ?? ""));
};

/** ファイルごとに、直に import するファイル。同じファイルは 1 回だけ読む */
const importsIn = (read: Read): Imports => {
  const known = new Map<string, readonly string[]>();
  return (file) => {
    const found = known.get(file) ?? parseImports(read, file);
    known.set(file, found);
    return found;
  };
};

/** start から import でたどれるファイル（start も入る）。into は、たどる先を絞る */
const reach = (
  start: string,
  imports: Imports,
  into: (file: string) => boolean = () => true,
): Set<string> => {
  const seen = new Set([start]);
  // Set は、回している間に足したものも回す
  for (const file of seen) for (const next of imports(file)) if (into(next)) seen.add(next);
  return seen;
};

/** 実行環境から Worker を動かすテスト。import のつながりには、動かす先が出てこない */
const runsWorker = (test: string, imports: Imports, read: Read) => {
  if (reach(test, imports).has(ENTRY)) return true;
  const parts = [...reach(test, imports, (file) => file.startsWith("test/"))];
  const has = (file: string, words: RegExp) => words.test(read(file) ?? "");
  return parts.some(
    (part) =>
      has(part, RUNS_WORKER) ||
      imports(part).some((file) => file.startsWith("src/") && has(file, RUNS_DIRECTOR)),
  );
};

/** 全部流す理由。選べるなら undefined */
const reasonForAll = (changes: readonly Change[] | null): string | undefined => {
  if (changes === null) return "土台からの差分を読めない";
  const moved = changes.find(({ status }) => status !== "A" && status !== "M");
  if (moved !== undefined) return `消えたか、種類が変わったファイル（${moved.path}）`;
  const paths = changes.map(({ path }) => path);
  const shared = paths.find((path) => SHARED.some((form) => form.test(path)));
  if (shared !== undefined) return `全部に効くファイルの変更（${shared}）`;
  const unknown = paths.find((path) => !TRACED.some((form) => form.test(path)));
  return unknown === undefined ? undefined : `関わりの分からないファイルの変更（${unknown}）`;
};

const relatedTests = (
  entry: boolean,
  { tests, changed, read }: { tests: readonly string[]; changed: readonly string[]; read: Read },
): string[] => {
  const imports = importsIn(read);
  const touched = (start: string) => {
    const files = reach(start, imports);
    return changed.some((path) => files.has(path));
  };
  const inWorker = entry && (changed.some((path) => path.startsWith("src/")) || touched(ENTRY));
  return tests.filter((test) => touched(test) || (inWorker && runsWorker(test, imports, read)));
};

/** changes は、差分を読めなければ null。改名は、消したものと足したものに分けて渡す */
export const select = (
  { entry }: Pick<Suite, "entry">,
  {
    tests,
    changes,
    read,
  }: { tests: readonly string[]; changes: readonly Change[] | null; read: Read },
): Scope => {
  const all = reasonForAll(changes);
  if (all !== undefined) return { all };
  const changed = (changes ?? []).map(({ path }) => path);
  try {
    return { files: relatedTests(entry, { tests, changed, read }) };
  } catch (error) {
    if (error instanceof Unresolved) return { all: error.message };
    throw error;
  }
};

/** 失敗したら null */
const git = (...args: string[]): string[] | null => {
  const { status, stdout } = spawnSync("/usr/bin/git", args, { cwd: ROOT, encoding: "utf8" });
  return status === 0 ? stdout.split("\0").filter((part) => part !== "") : null;
};

/** 土台からの変更。commit していないものも入る */
const changesFrom = (base: string): Change[] | null => {
  if (!/^[\da-f]{40}$/u.test(base)) return null;
  const parts = git("diff", "--name-status", "--no-renames", "-z", base);
  const added = git("ls-files", "--others", "--exclude-standard", "-z");
  if (parts === null || added === null) return null;
  const tracked = parts.flatMap((status, i) =>
    i % 2 === 0 ? [{ status, path: parts[i + 1] ?? "" }] : [],
  );
  return [...tracked, ...added.map((path) => ({ status: "A", path }))];
};

/** 同じファイルを、テストごとに読み直さない */
const reader = (): Read => {
  const kept = new Map<string, string | null>();
  return (path) => {
    const known = kept.get(path);
    if (known !== undefined) return known;
    const file = join(ROOT, path);
    const text = existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : null;
    kept.set(path, text);
    return text;
  };
};

/** 手元の検査の記録に、流した範囲を残す（.claude/hooks/local-ci/scripts/run.mjs が置き場を渡す） */
const report = (scope: "all" | "changed", tests: number): void => {
  const file = process.env["LOCAL_CI_SCOPE_FILE"];
  if (file) writeFileSync(file, JSON.stringify({ scope, tests }));
};

/** files が空なら、全部流す（引数の無い vitest run） */
const vitest = (config: string, files: readonly string[]): number =>
  spawnSync(
    process.execPath,
    [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "-c", config, ...files],
    { cwd: ROOT, stdio: "inherit" },
  ).status ?? 1;

const run = (suite: Suite): number => {
  const listed = git("ls-files", "--cached", "--others", "--exclude-standard", "-z", "test") ?? [];
  const tests = listed.filter((path) => suite.tests.test(path));
  const changes = changesFrom(process.env["LOCAL_CI_BASE"] ?? "");
  const scope = select(suite, { tests, changes, read: reader() });
  if ("all" in scope) {
    console.log(`テストを全部流す（${tests.length} ファイル）: ${scope.all}`);
    report("all", tests.length);
    return vitest(suite.config, []);
  }
  console.log(`変更に関わるテストだけを流す（${scope.files.length} / ${tests.length} ファイル）`);
  report("changed", scope.files.length);
  return scope.files.length === 0 ? 0 : vitest(suite.config, scope.files);
};

const main = (name: string | undefined): number => {
  const suite = SUITES[name ?? ""];
  if (suite !== undefined) return run(suite);
  console.error(`使い方: node scripts/changed-tests.ts <${Object.keys(SUITES).join(" | ")}>`);
  return 2;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = main(process.argv[2]);
}
