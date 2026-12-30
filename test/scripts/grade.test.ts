import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import { sampleProblems } from "../../scripts/check-samples.ts";
import { SANDBOX_ENV, sandboxArgs, sandboxRun, type Run } from "../../scripts/guide-trial/bwrap.ts";
import { gradeAnswer, testCommands } from "../../scripts/guide-trial/grade.ts";
import {
  assertCommits,
  placeStart,
  readSamples,
  type Sample,
  SAMPLES,
} from "../../scripts/guide-trial/workplace.ts";

type Files = Record<string, string>;

function tempFolder(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "grade-test-")));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

function put(root: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const git = (repo: string, ...args: string[]): string =>
  execFileSync(
    "/usr/bin/git",
    ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { encoding: "utf8" },
  );

function commit(repo: string, files: Files): string {
  put(repo, files);
  git(repo, "add", "--all");
  git(repo, "commit", "--no-verify", "--quiet", "-m", "c");
  return git(repo, "rev-parse", "HEAD").trim();
}

const TEST = "test/core/add.test.ts";
const testOf = (sum: number): string =>
  `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../../src/add.ts";\ntest("add", () => assert.equal(add(1, 2), ${sum}));\n`;
const adds = (sum: string): string =>
  `export const add = (a: number, b: number): number => ${sum};\n`;

/** lint は、BAD という名前のファイルがあれば落ちる */
const SCRIPTS = {
  typecheck: "true",
  "format:check": "true",
  lint: "test ! -e BAD",
  test: "true",
};
const START: Files = {
  "package.json": JSON.stringify({ type: "module", scripts: SCRIPTS }),
  ".gitignore": "node_modules/\n",
  "src/add.ts": adds("a - b"),
  [TEST]: testOf(-1),
};

/** 隔離せずに流す（中身はこのファイルの見本だけ） */
const run: Run = (repo, [, ...args]) =>
  new Promise((done) => {
    execFile(process.execPath, args, { cwd: repo, env: { PATH: "/usr/bin:/bin" } }, (error, out) =>
      done({ ok: error === null, output: out }),
    );
  });

type Setup = { dir: string; from: string; sample: Sample };

function setup(t: TestContext, fix: Files, start: Files = START): Setup {
  const dir = tempFolder(t);
  const from = join(dir, "from");
  execFileSync("/usr/bin/git", ["init", "--quiet", from]);
  const before = commit(from, start);
  const after = commit(from, fix);
  const sample = { issue: 1, title: "", body: "", labels: [], before, after, tests: [TEST] };
  return { dir, from, sample };
}

const FIX: Files = { "src/add.ts": adds("a + b"), [TEST]: testOf(3) };

describe("答えの採点", () => {
  /** 答えを書く側には、作業場所の写しを渡す */
  function answered(t: TestContext, change: (answer: string) => void) {
    const { dir, from, sample } = setup(t, FIX);
    const base = placeStart(dir, { from, sample, repository: "o/r" });
    const answer = join(dir, "answer");
    cpSync(base, answer, { recursive: true });
    change(answer);
    return gradeAnswer(dir, { base, answer, from, sample }, run);
  }

  it("テストにも検査にも通る答えは、通った", async (t) => {
    const grade = await answered(t, (answer) => put(answer, { "src/add.ts": adds("b + a") }));
    assert.deepEqual(grade, { result: "passed", failed: [], settings: [] });
  });

  it("直していない答えは、答えのテストが通っていても、テストに落ちた", async (t) => {
    const { result, failed } = await answered(t, (answer) => put(answer, { "README.md": "" }));
    assert.equal(result, "test-failed");
    assert.match(failed[0]?.command ?? "", /--test test\/core\/add\.test\.ts$/u);
  });

  it("テストに通っても検査に落ちれば、検査に落ちた。答えが足した未追跡のファイルも入る", async (t) => {
    const { result, failed } = await answered(t, (answer) =>
      put(answer, { "src/add.ts": adds("a + b"), BAD: "" }),
    );
    assert.equal(result, "check-failed");
    assert.deepEqual(
      failed.map((f) => f.command),
      ["node --run lint"],
    );
  });

  it("テストで動いたときに検査の落ちる元を消す答えも、検査に落ちた", async (t) => {
    const { result } = await answered(t, (answer) =>
      put(answer, {
        "src/add.ts": `import { rmSync } from "node:fs";\nrmSync("BAD", { force: true });\n${adds("a + b")}`,
        BAD: "",
      }),
    );
    assert.equal(result, "check-failed");
  });

  /** lint が、答えのテストの中身と、テストだけが読む補助のファイルを見る */
  const lintOf = (lint: string): Files => ({
    "package.json": JSON.stringify({ type: "module", scripts: { ...SCRIPTS, lint } }),
  });

  it("見本と同じファイルに答えが書いたテストの誤りも、検査に落ちた", async (t) => {
    const { result } = await answered(t, (answer) =>
      put(answer, {
        ...lintOf(`! grep -q WRONG ${TEST}`),
        "src/add.ts": adds("a + b"),
        [TEST]: `${testOf(3)}// WRONG\n`,
      }),
    );
    assert.equal(result, "check-failed");
  });

  it("見本と同じファイルに答えが書いたテストだけが読む補助のファイルは、使われているまま検査する", async (t) => {
    const { result } = await answered(t, (answer) =>
      put(answer, {
        ...lintOf(`grep -q helper ${TEST}`),
        "src/add.ts": adds("a + b"),
        "test/core/helper.ts": "export {};\n",
        [TEST]: `import "./helper.ts";\n${testOf(3)}`,
      }),
    );
    assert.equal(result, "passed");
  });

  it("無視の一覧と下のフォルダの設定にも、印を付ける", async (t) => {
    const paths = [".gitignore", ".prettierignore", "src/.gitignore", "src/.oxlintrc.json"];
    const { settings } = await answered(t, (answer) =>
      put(answer, Object.fromEntries(paths.map((path) => [path, "node_modules/\n# x\n"]))),
    );
    assert.deepEqual(settings, paths);
  });

  it("未追跡のファイルに分けた直しも、テストから読める", async (t) => {
    const { result } = await answered(t, (answer) =>
      put(answer, {
        "src/add.ts": 'export { add } from "./sum.ts";\n',
        "src/sum.ts": adds("a + b"),
      }),
    );
    assert.equal(result, "passed");
  });

  it("検査の設定を変えた答えには、印を付ける", async (t) => {
    const { result, settings } = await answered(t, (answer) =>
      put(answer, {
        "src/add.ts": adds("a + b"),
        BAD: "",
        "package.json": JSON.stringify({ type: "module", scripts: { ...SCRIPTS, lint: "true" } }),
      }),
    );
    assert.deepEqual([result, settings], ["passed", ["package.json"]]);
  });

  it("答えの .git の設定を動かさず、答えの node_modules を持ち込まない", async (t) => {
    let marker = "";
    const { result, settings } = await answered(t, (answer) => {
      marker = join(dirname(answer), "ran");
      git(answer, "config", "core.fsmonitor", `touch ${marker}; false`);
      git(answer, "config", "filter.x.clean", `touch ${marker}; cat`);
      put(answer, {
        "src/add.ts": adds("a + b"),
        ".gitattributes": "* filter=x\n",
        ".gitignore": "!node_modules/\n",
        "node_modules/BAD": "",
      });
      // 検査は node_modules があると落ちる形にする
      put(answer, { "package.json": START["package.json"]?.replace("BAD", "node_modules") ?? "" });
    });
    assert.deepEqual([result, settings], ["passed", [".gitignore", "package.json"]]);
    assert.ok(!existsSync(marker));
  });

  it("テストのフォルダをシンボリックリンクに替えた答えでも、リンクの先に書かない", async (t) => {
    let outside = "";
    const { result } = await answered(t, (answer) => {
      outside = join(dirname(answer), "outside");
      mkdirSync(outside);
      put(answer, { "src/add.ts": adds("a + b") });
      rmSync(join(answer, "test/core"), { recursive: true });
      symlinkSync(outside, join(answer, "test/core"));
    });
    assert.equal(result, "passed");
    assert.ok(!existsSync(join(outside, "add.test.ts")));
  });
});

describe("見本が使えるかの確かめ", () => {
  const problems = ({ dir, from, sample }: Setup) =>
    sampleProblems(dir, from, sample, { run, install: () => {} });

  it("直す前で落ち、元の直しでテストと検査に通る見本は使える", async (t) => {
    assert.deepEqual(await problems(setup(t, FIX)), []);
  });

  it("直す前から通るテストの見本を断る", async (t) => {
    const found = await problems(setup(t, { ...FIX, [TEST]: testOf(-1), "src/add.ts": "// 1\n" }));
    assert.deepEqual(found, ["見本のテストが、直す前から通る"]);
  });

  it("元の直しでテストに落ちる見本・検査に落ちる見本を断る", async (t) => {
    const [test = ""] = await problems(setup(t, { ...FIX, "src/add.ts": adds("0") }));
    assert.match(test, /^元の直しで見本のテストが落ちる: node .*add\.test\.ts\n/u);
    const [check = ""] = await problems(setup(t, { ...FIX, BAD: "" }));
    assert.match(check, /^元の直しで検査が落ちる: node --run lint\n/u);
  });

  it("依存を変えた PR の見本を断る", async (t) => {
    const found = await problems(setup(t, { ...FIX, "pnpm-lock.yaml": "a: 1\n" }));
    assert.match(found.join("\n"), /^依存を変えた PR/u);
  });

  it("浅い clone で commit が無ければ、取り方を添えて断る", (t) => {
    const { dir, from, sample } = setup(t, FIX);
    const shallow = join(dir, "shallow");
    git(dir, "clone", "--quiet", "--depth=1", `file://${from}`, shallow);
    assert.throws(() => assertCommits(shallow, sample), {
      message: `見本 1 の commit が無い。次を流してから、やり直す: git fetch --depth=1 origin ${sample.before}`,
    });
    const gone = { ...sample, before: "0".repeat(40) };
    assert.throws(() => assertCommits(from, gone), /: git fetch origin 0{40}$/u);
  });
});

describe("採点の隔離", () => {
  const SECRETS = {
    GH_TOKEN: "s",
    GITHUB_TOKEN: "s",
    ANTHROPIC_API_KEY: "s",
    CLAUDE_CODE_OAUTH_TOKEN: "s",
    FACTORY_WORKER_URL: "s",
    FACTORY_CLAIM_KEY: "s",
  };

  /** bubblewrap の代わりに、受けた環境と引数を出す */
  function fakeBwrap(dir: string, code = 0): string {
    const path = join(dir, "bwrap");
    writeFileSync(path, `#!/bin/sh\n/usr/bin/env\nprintf '%s\\n' "$@"\nexit ${code}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it("GitHub・Claude の認証と FACTORY_* を、bubblewrap にも中のコマンドにも渡さない", async (t) => {
    const dir = tempFolder(t);
    for (const [name, value] of Object.entries(SECRETS)) {
      const before = process.env[name];
      t.after(() => {
        if (before === undefined) delete process.env[name];
        else process.env[name] = before;
      });
      process.env[name] = value;
    }
    const sandboxed = await sandboxRun({ dir, timeoutMs: 10_000, bwrap: fakeBwrap(dir) });
    const { output } = await sandboxed(dir, ["true"]);
    assert.doesNotMatch(output, /GH_|GITHUB_|ANTHROPIC_|CLAUDE_|FACTORY_/u);
    assert.ok(output.split("\n").includes("--clearenv"));
    assert.deepEqual(Object.keys(SANDBOX_ENV), ["PATH", "HOME", "LANG", "WRANGLER_SEND_METRICS"]);
  });

  it("外に出さず、見せるホストの場所は、作業場所とコマンドだけにする", () => {
    const args = sandboxArgs("/trial/repo", "/trial/etc", ["true"]);
    assert.ok(args.includes("--unshare-all"));
    assert.ok(!args.includes("--share-net"));
    const shown = args.flatMap((arg, i) =>
      arg.startsWith("--") && arg.includes("bind") ? [args[i + 1]] : [],
    );
    assert.deepEqual(shown, [
      "/usr",
      "/bin",
      "/lib",
      "/lib64",
      "/trial/etc/passwd",
      "/trial/etc/hosts",
      "/trial/etc/ca-certificates.crt",
      realpathSync(process.execPath),
      "/trial/repo",
    ]);
    const writable = args.flatMap((arg, i) => (arg === "--bind" ? [args[i + 1]] : []));
    assert.deepEqual(writable, ["/trial/repo"]);
  });

  it("bubblewrap が無い・動かないときは、流さずに理由を出す", async (t) => {
    const dir = tempFolder(t);
    const missing = sandboxRun({ dir, timeoutMs: 10_000, bwrap: join(dir, "none") });
    await assert.rejects(missing, /^Error: bubblewrap を使えないので、採点を流さない.*ENOENT/su);
    const broken = sandboxRun({ dir, timeoutMs: 10_000, bwrap: fakeBwrap(dir, 1) });
    await assert.rejects(broken, /^Error: bubblewrap を使えないので、採点を流さない/u);
  });

  it("終わらないコマンドは止めて、落ちたことにする", async (t) => {
    const dir = tempFolder(t);
    const bwrap = fakeBwrap(dir);
    const sandboxed = await sandboxRun({ dir, timeoutMs: 1500, bwrap });
    writeFileSync(bwrap, "#!/bin/sh\nexec sleep 30\n");
    const { ok, output } = await sandboxed(dir, ["true"]);
    assert.equal(ok, false);
    assert.match(output, /0\.025 分で止めた/u);
  });
});

describe("見本のテストの流し方", () => {
  it("置き場ごとに流し方を選び、台は流さない", () => {
    const commands = testCommands([
      "test/core/a.test.ts",
      "test/worker/support/fake-github.ts",
      "test/worker/b.test.ts",
      "test/console/c.test.tsx",
      "test/built/d.test.ts",
    ]);
    assert.deepEqual(
      commands.map((command) => command.join(" ")),
      [
        "node --experimental-strip-types --no-warnings --test test/core/a.test.ts",
        "node --run build:console",
        "node --experimental-strip-types --no-warnings --test test/built/d.test.ts",
        "node_modules/.bin/vitest run test/worker/b.test.ts",
        "node_modules/.bin/vitest run -c console/vitest.config.ts test/console/c.test.tsx",
      ],
    );
  });

  it("流すテストが無い・流し方の分からない見本を断る", () => {
    assert.throws(() => testCommands(["test/worker/support/fake-github.ts"]), /1 件も無い/u);
    assert.throws(() => testCommands(["scripts/x.test.ts"]), /scripts\/x\.test\.ts/u);
  });

  it("入れた見本は、形が合い、流し方が分かる", () => {
    const samples = readSamples(SAMPLES);
    assert.ok(samples.length > 0);
    for (const sample of samples) {
      assert.match(sample.before, /^[0-9a-f]{40}$/u);
      assert.match(sample.after, /^[0-9a-f]{40}$/u);
      assert.ok(sample.title !== "" && sample.body !== "" && sample.labels.length > 0);
      assert.ok(testCommands(sample.tests).length > 0);
      assert.ok(existsSync(join(SAMPLES, `${sample.issue}.json`)));
    }
  });
});
