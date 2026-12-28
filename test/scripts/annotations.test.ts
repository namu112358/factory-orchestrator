import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { annotationOf } from "../../scripts/annotations.ts";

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
