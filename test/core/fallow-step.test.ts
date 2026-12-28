import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

describe("CI の Fallow の段", () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  const script =
    /\n {6}- id: fallow\n[^]*?\n {8}run: \|\n([^]*?)\n {6}- /u.exec(
      read(".github/workflows/ci.yml"),
    )?.[1] ?? "";

  /** Fallow の代わりに、report を --json-file に書いて status で終わる pnpm を置いて、段を流す */
  const run = (status: number, report: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "fallow-step-"));
    try {
      writeFileSync(join(dir, "report.json"), JSON.stringify(report));
      const fake = `#!/bin/bash\ncp "${dir}/report.json" "\${@: -1}"\nexit ${status}\n`;
      writeFileSync(join(dir, "pnpm"), fake, { mode: 0o755 });
      const result = spawnSync("/bin/bash", ["-e", "-c", script], {
        env: { PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir },
        encoding: "utf8",
      });
      return { status: result.status, lines: result.stdout.split("\n").filter(Boolean) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const finding = (rule: string, severity: string, details: object, line?: number) => ({
    rule,
    severity,
    location: { path: "src/a.ts", ...(line !== undefined && { line }) },
    actions: [{ type: "add-to-config", description: "検査から外す" }],
    details,
  });
  const gates = (guardrail: string) => ({
    "audit-verdict": { status: "fail", enforced: true },
    "guardrail-weakening": { status: guardrail, enforced: true },
  });

  it("手元と同じ検査を、CI の土台で流す", () => {
    // Fallow は --base に渡した commit そのものと比べる。main の頭を渡すと、main に先に入った変更まで差に出る
    const local = 'fallow audit --base "$(/usr/bin/git merge-base HEAD origin/main)"';
    assert.equal(scripts["debt:fallow"], local);
    assert.match(scripts.lint, /node --run debt:fallow(?: |$)/u);
    const ci = local.replace(/"\$\(.*\)"/u, "HEAD^1");
    assert.ok(script.includes(`pnpm exec ${ci} --json-file `), script);
  });

  it("変更が足したもの・悪化させたものだけを注釈にし、前からあるものと警告は出さない", () => {
    const report = {
      dead_code: {
        findings: [
          finding("unused-export", "error", { introduced: true, export_name: "x" }, 3),
          finding("unused-file", "error", { introduced: true }),
          finding("unused-class-member", "error", { introduced: false }, 5),
        ],
      },
      health: {
        findings: [
          finding("high-crap-score", "warn", { introduced: true }, 7),
          finding(
            "high-cognitive-complexity",
            "error",
            { introduced: false, attribution: "worsened" },
            9,
          ),
        ],
      },
      gate_outcomes: gates("pass"),
    };
    assert.deepEqual(run(1, report), {
      status: 1,
      lines: [
        "::error file=src/a.ts,line=3,title=Fallow%3A unused-export::unused-export: x",
        "::error file=src/a.ts,line=1,title=Fallow%3A unused-file::unused-file",
        "::error file=src/a.ts,line=9,title=Fallow%3A high-cognitive-complexity::high-cognitive-complexity",
      ],
    });
  });

  it("関わる場所が 2 つ以上あるときは全部に出し、重複は足した側だけに出す", () => {
    const [a, b] = [
      { path: "src/a.ts", line: 3 },
      { path: "src/b,1.ts", line: 2 },
    ];
    const copy = (file: string, start_line: number, added: boolean) => ({
      file,
      start_line,
      added,
    });
    const at = (rule: string, details: object) =>
      finding(rule, "error", { introduced: true, ...details }, 3);
    const report = {
      findings: [
        at("code-duplication", {
          instances: [copy("src/a.ts", 17, false), copy("src/c.ts", 5, true)],
        }),
        at("circular-dependency", { files: ["src/a.ts", "src/b,1.ts"], edges: [a, b] }),
        at("re-export-cycle", { files: ["src/a.ts", "src/c.ts"], edges: [] }),
        at("duplicate-export", { export_name: "same", locations: [a, b] }),
        at("unlisted-dependency", { package_name: "left-pad", imported_from: [b] }),
        at("unlisted-binary", { binary_name: "tool", used_in: [a, b] }),
        // 場所の一覧に、行だけがある
        at("duplicate-export-alias", { local_name: "f", locations: [{ line: 5 }, { line: 6 }] }),
        // diff_risk の指摘は、details と location を持たない
        {
          rule: "test-only-branch",
          severity: "error",
          path: "src/d.ts",
          line: 8,
          message: "m",
          introduced: true,
        },
      ],
      gate_outcomes: {},
    };
    assert.deepEqual(run(1, report).lines, [
      "::error file=src/c.ts,line=5,title=Fallow%3A code-duplication::code-duplication",
      "::error file=src/a.ts,line=3,title=Fallow%3A circular-dependency::circular-dependency",
      "::error file=src/b%2C1.ts,line=2,title=Fallow%3A circular-dependency::circular-dependency",
      "::error file=src/a.ts,line=1,title=Fallow%3A re-export-cycle::re-export-cycle",
      "::error file=src/c.ts,line=1,title=Fallow%3A re-export-cycle::re-export-cycle",
      "::error file=src/a.ts,line=3,title=Fallow%3A duplicate-export::duplicate-export: same",
      "::error file=src/b%2C1.ts,line=2,title=Fallow%3A duplicate-export::duplicate-export: same",
      "::error file=src/b%2C1.ts,line=2,title=Fallow%3A unlisted-dependency::unlisted-dependency: left-pad",
      "::error file=src/a.ts,line=3,title=Fallow%3A unlisted-binary::unlisted-binary: tool",
      "::error file=src/b%2C1.ts,line=2,title=Fallow%3A unlisted-binary::unlisted-binary: tool",
      "::error file=src/a.ts,line=5,title=Fallow%3A duplicate-export-alias::duplicate-export-alias: f",
      "::error file=src/a.ts,line=6,title=Fallow%3A duplicate-export-alias::duplicate-export-alias: f",
      "::error file=src/d.ts,line=8,title=Fallow%3A test-only-branch::test-only-branch: m",
    ]);
  });

  it("前からあるものだけなら、注釈を出さずに通る", () => {
    const old = finding("unused-class-member", "error", { introduced: false }, 5);
    const report = { dead_code: { findings: [old] }, gate_outcomes: {} };
    assert.deepEqual(run(0, report), { status: 0, lines: [] });
  });

  it("守りを弱めたことだけで落ちたときも、理由を出す", () => {
    const { status, lines } = run(1, { gate_outcomes: gates("fail") });
    assert.equal(status, 1);
    assert.deepEqual(lines, [
      "::error title=Fallow%3A guardrail-weakening::guardrail-weakening（場所はログにあります）",
    ]);
  });
});
