import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import {
  annotateFallowReport,
  annotationOf,
  fallowAnnotations,
} from "../../scripts/annotations.ts";

describe("GitHub Actions の注釈", () => {
  it("場所と題を付け、区切りの字を逃がす", () => {
    assert.equal(
      annotationOf({ title: "Qlty: a,b", message: "1 行め\n100%", path: "src/a.ts", line: 3 }),
      "::error file=src/a.ts,line=3,title=Qlty%3A a%2Cb::1 行め%0A100%25",
    );
  });

  it("場所が無ければ題だけ", () => {
    assert.equal(annotationOf({ title: "t", message: "m" }), "::error title=t::m");
  });
});

describe("Fallow の結果の注釈", () => {
  it("変更が足した、落とす重さのものだけを、種類と場所を付けて出す", () => {
    const found = { path: "src/a.ts", line: 10, export_name: "x", introduced: true };
    const json = {
      dead_code: {
        total_issues: 2,
        unused_exports: [found, { ...found, export_name: "old", introduced: false }],
      },
      complexity: {
        findings: [
          { path: "src/b.ts", line: 4, name: "f", introduced: true, effective_severity: "error" },
          { path: "src/c.ts", line: 5, name: "g", introduced: true, effective_severity: "warn" },
        ],
      },
    };
    assert.deepEqual(fallowAnnotations(json), [
      { title: "Fallow: unused_exports", message: "unused_exports: x", path: "src/a.ts", line: 10 },
      { title: "Fallow: complexity", message: "complexity: f", path: "src/b.ts", line: 4 },
    ]);
  });

  it("前からある複雑さの悪化と、重複の場所の全部も出す", () => {
    const worse = { path: "src/a.ts", line: 9, name: "f", introduced: false };
    const json = {
      complexity: {
        findings: [
          { ...worse, attribution: "worsened", effective_severity: "error" },
          { ...worse, attribution: "inherited", effective_severity: "error" },
        ],
      },
      duplication: {
        clone_groups: [
          {
            introduced: true,
            effective_severity: "error",
            instances: [
              { file: "src/b.ts", start_line: 2 },
              { file: "src/c.ts", start_line: 5 },
            ],
          },
        ],
        clone_regions: [{ introduced: true }],
      },
    };
    assert.deepEqual(fallowAnnotations(json), [
      { title: "Fallow: complexity", message: "complexity: f", path: "src/a.ts", line: 9 },
      { title: "Fallow: duplication", message: "duplication", path: "src/b.ts", line: 2 },
      { title: "Fallow: duplication", message: "duplication", path: "src/c.ts", line: 5 },
    ]);
  });

  it("循環と依存は、場所の一覧とパッケージの名前から出す", () => {
    const cause = { introduced: true, effective_severity: "error" };
    const json = {
      dead_code: {
        circular_dependencies: [
          {
            ...cause,
            line: 1,
            edges: [
              { path: "src/a.ts", line: 1 },
              { path: "src/b.ts", line: 2 },
            ],
          },
        ],
        unlisted_dependencies: [
          { ...cause, package_name: "pkg", imported_from: [{ path: "src/c.ts", line: 3 }] },
        ],
      },
    };
    const circular = {
      title: "Fallow: circular_dependencies",
      message: "circular_dependencies",
    };
    assert.deepEqual(fallowAnnotations(json), [
      { ...circular, path: "src/a.ts", line: 1 },
      { ...circular, path: "src/b.ts", line: 2 },
      {
        title: "Fallow: unlisted_dependencies",
        message: "unlisted_dependencies: pkg",
        path: "src/c.ts",
        line: 3,
      },
    ]);
  });

  it("場所の欄の名前が違っても、ファイルの名前だけでも、場所を出す", () => {
    const json = {
      dead_code: {
        duplicate_exports: [
          { introduced: true, export_name: "x", locations: [{ path: "src/a.ts", line: 4 }] },
        ],
        // 場所の欄に、行だけがある
        duplicate_export_aliases: [
          { introduced: true, path: "src/d.ts", line: 1, locations: [{ line: 5 }, { line: 6 }] },
        ],
        re_export_cycles: [{ introduced: true, files: ["src/b.ts", "src/c.ts"] }],
      },
    };
    assert.deepEqual(
      fallowAnnotations(json).map(({ path, line }) => [path, line]),
      [
        ["src/a.ts", 4],
        ["src/d.ts", 5],
        ["src/d.ts", 6],
        ["src/b.ts", 1],
        ["src/c.ts", 1],
      ],
    );
  });

  it("指摘が無くても、落とす門が落ちたら名前を出す", () => {
    const fail = { status: "fail", enforced: true };
    const json = {
      gate_outcomes: {
        "audit-verdict": fail,
        "guardrail-weakening": fail,
        "parse-error": { status: "fail", enforced: false },
        "stale-baseline": { status: "pass", enforced: true },
      },
    };
    assert.deepEqual(fallowAnnotations(json), [
      {
        title: "Fallow: guardrail-weakening",
        message: "guardrail-weakening（場所はログにあります）",
      },
    ]);
  });

  it("読めない形なら空", () => {
    assert.deepEqual(fallowAnnotations(null), []);
    assert.deepEqual(fallowAnnotations({ dead_code: [] }), []);
  });
});

describe("Fallow の結果のファイル", () => {
  const before = process.env.GITHUB_ACTIONS;
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "annotations-"));
  });
  afterEach(() => {
    mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = before;
  });

  const printed = (text: string, actions: string): { out: unknown[]; err: unknown[] } => {
    process.env.GITHUB_ACTIONS = actions;
    const file = join(dir, "report.json");
    writeFileSync(file, text);
    const out = mock.method(console, "log", () => {});
    const err = mock.method(console, "error", () => {});
    annotateFallowReport(file);
    return {
      out: out.mock.calls.flatMap((call) => call.arguments),
      err: err.mock.calls.flatMap((call) => call.arguments),
    };
  };
  const report = JSON.stringify({
    dead_code: { unused_files: [{ path: "src/a.ts", introduced: true }] },
  });

  it("GitHub Actions の中でだけ、注釈を出す", () => {
    assert.deepEqual(printed(report, "true").out, [
      "::error file=src/a.ts,line=1,title=Fallow%3A unused_files::unused_files",
    ]);
    mock.restoreAll();
    assert.deepEqual(printed(report, "").out, []);
  });

  it("読めないファイルでは投げず、読めないことを出す", () => {
    const { out, err } = printed("{", "true");
    assert.deepEqual(out, []);
    assert.match(String(err[0]), /読めない/u);
  });
});
