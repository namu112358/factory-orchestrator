import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { annotationOf, fallowAnnotations } from "../../scripts/annotations.ts";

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

  it("読めない形なら空", () => {
    assert.deepEqual(fallowAnnotations(null), []);
    assert.deepEqual(fallowAnnotations({ dead_code: [] }), []);
  });
});
