/**
 * Release の本文の組み直し。見本は release-please の本文の形（種類の節・太字の scope・PR とコミットのリンク・互換を壊す変更・scope の無い行）。
 * PR のリンクは release-please の形（`/issues/<番号>`）で入れ、`/pull/<番号>` で出るのを見る。
 * 閉じた Issue（行の末尾の `, closes [#<番号>](…)`。1 つ・2 つ）は Issue の列に出る。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { readReleaseConfig } from "../../scripts/release-config.ts";
import { rewriteNotes } from "../../scripts/release-notes.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/release-notes/${name}`, import.meta.url), "utf8");
const { sections, scopes } = readReleaseConfig();
const rewrite = (body: string) => rewriteNotes(body, sections, scopes);

describe("rewriteNotes", () => {
  it("版の見出し → 互換を壊す変更（注意書きの枠）→ 機能（一覧の順。絵文字付き）→ その他 の順に、種類（型）と変更の表にする", () => {
    assert.equal(rewrite(fixture("release-please.md")), fixture("expected.md"));
  });

  it("表の中は changelog-sections の順に並べる（本文の節の順によらない）", () => {
    const body = [
      "## 0.1.1 (2026-12-18)",
      "",
      "### 直したこと",
      "",
      "* **slack:** 直した ([#2](https://x/2))",
      "",
      "### 足したこと",
      "",
      "* **slack:** 足した ([#1](https://x/1))",
    ].join("\n");
    assert.equal(
      rewrite(body),
      [
        "## 0.1.1 (2026-12-18)",
        "",
        "### 💬 Slack",
        "",
        "| 種類 | 変更 | PR | Issue |",
        "| -- | -- | -- | -- |",
        "| `feat` | 足した | [#1](https://x/1) |  |",
        "| `fix` | 直した | [#2](https://x/2) |  |",
        "",
      ].join("\n"),
    );
  });

  it("設定に無い節の行も捨てず、節の名前を種類にして設定の種類の後ろに並べる", () => {
    const body = [
      "## 0.1.1 (2026-12-18)",
      "",
      "### 知らない節",
      "",
      "* **slack:** 何か",
      "",
      "### 足したこと",
      "",
      "* **slack:** 足した",
    ].join("\n");
    assert.match(
      rewrite(body),
      /\| `feat` \| 足した \|  \|  \|\n\| 知らない節 \| 何か \|  \|  \|\n$/u,
    );
  });

  it("節の無い本文は、そのまま返す", () => {
    assert.equal(rewrite("## 0.1.1 (2026-12-18)\n\n本文\n"), "## 0.1.1 (2026-12-18)\n\n本文\n");
  });
});

describe("道具として流す", () => {
  const run = (body: string | undefined) =>
    spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        fileURLToPath(new URL("../../scripts/release-notes.ts", import.meta.url)),
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          ...(body === undefined ? {} : { RELEASE_BODY: body }),
        },
        encoding: "utf8",
      },
    );

  it("RELEASE_BODY を組み直して標準出力に出す。空なら 1 で止まる", () => {
    const r = run(fixture("release-please.md"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, fixture("expected.md"));
    assert.equal(run("").status, 1);
    assert.equal(run(undefined).status, 1);
  });
});
