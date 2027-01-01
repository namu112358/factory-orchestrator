import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { afterDeployOf } from "../../src/flow/core/after-deploy.ts";
import { FLOW } from "../../src/flow/core/flow.ts";
import { AFTER_DEPLOY_KINDS } from "../../src/flow/core/types.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("afterDeployOf", () => {
  it("種類と文を、書いた順に返す（コロンは全角でもよい。文の中の「—」は残す）", () => {
    assert.deepEqual(
      afterDeployOf(
        "## 証拠\r\n\r\n配った後: ready — PR が Ready になる\r\n配った後：人—画面で押す — 緑になる\r\n",
      ),
      [
        { type: "check", kind: "ready", expect: "PR が Ready になる" },
        { type: "check", kind: "人", expect: "画面で押す — 緑になる" },
      ],
    );
  });

  it("一覧のどの種類も読む", () => {
    for (const kind of AFTER_DEPLOY_KINDS)
      assert.deepEqual(afterDeployOf(`配った後: ${kind} — 起きる`), [
        { type: "check", kind, expect: "起きる" },
      ]);
  });

  it("「なし」と、行が無い本文（書き忘れ・今までの PR）を分ける", () => {
    assert.equal(afterDeployOf("配った後: なし"), "なし");
    assert.equal(afterDeployOf("配った後：なし \n配った後: なし"), "なし");
    assert.equal(afterDeployOf(""), undefined);
    assert.equal(
      afterDeployOf("- 確かめられなかった — 配った後の動き: 本番が要る\n区分: 小さい — a"),
      undefined,
    );
  });

  it("「なし」とほかの行があれば、形の違う行でも、ほかの行を採る", () => {
    assert.deepEqual(afterDeployOf("配った後: なし\n配った後: label — 付く"), [
      { type: "check", kind: "label", expect: "付く" },
    ]);
    assert.deepEqual(afterDeployOf("- 配った後: label — 付く\n配った後: なし"), [
      { type: "malformed", line: "- 配った後: label — 付く" },
    ]);
  });

  it("一覧に無い種類は、名前と文を返す", () => {
    assert.deepEqual(afterDeployOf("配った後: people — 担当者が付く"), [
      { type: "unknown-kind", name: "people", expect: "担当者が付く" },
    ]);
  });

  it("形の違う行は、捨てずに返す", () => {
    for (const line of [
      "- 配った後: label — 付く",
      "1. 配った後: label — 付く",
      "- 配った後: なし",
      "**配った後:** label — 付く",
      "**配った後**: label — 付く",
      "配った後 : label — 付く",
      "配った後: label",
      "配った後: label - 付く",
      "配った後: label — ",
      "配った後: — 付く",
      "配った後:",
      "配った後: なし — 画面だけの変更",
    ])
      assert.deepEqual(afterDeployOf(line), [{ type: "malformed", line }], line);
  });

  it("コメント・コードの囲みの中と、行頭に空白のある行は読まない", () => {
    for (const body of [
      "<!--\n配った後: label — 付く\n-->",
      "```text\n配った後: label — 付く\n```",
      "~~~\n配った後: なし\n~~~",
      "  ```text\n  配った後: label — 付く\n  ```",
      "  ```\n配った後: なし\n  ```",
      "   ~~~\r\n配った後: label — 付く\r\n   ~~~",
      "```\n配った後: なし\n ```",
      " 配った後: なし",
      "\u3000- 配った後: label — 付く",
    ])
      assert.equal(afterDeployOf(body), undefined, body);
  });

  it("字下げした囲みと、箇条書きの中の囲みが終わった後の行は読む", () => {
    for (const before of [
      "  ```\n配った後: label — 例\n  ```",
      "  ````\n  ```\n配った後: label — 例\n  ````",
      "  ```\n  ```text\n配った後: label — 例\n  ```",
      "```\n  ```text\n配った後: label — 例\n```",
      "- ```text\n  例\n  ```",
      "1. ~~~\n   例\n   ~~~",
      "- ```\n  閉じていない",
      "  ```1 行の例```",
    ])
      assert.equal(afterDeployOf(`${before}\n配った後: なし`), "なし", before);
  });

  it("ひな形のままの本文は、書き忘れと同じに読む", () => {
    const template = read(".github/pull_request_template.md");
    assert.match(template, /^配った後: </mu);
    assert.equal(afterDeployOf(template), undefined);
  });
});

it("手順書の種類の表は、flow.json の ID・説明・順と同じ", () => {
  const section = read("docs/jobs/implement.md").split("\n### 配った後に確かめること\n")[1] ?? "";
  const rows = section
    .split("\n## ")[0]!
    .split("\n")
    .filter((line) => line.startsWith("  | `"))
    .map((line) => line.split("|").map((cell) => cell.trim()));
  assert.deepEqual(
    rows.map(([, id, meaning]) => ({ id: id!.replaceAll("`", ""), meaning })),
    FLOW.afterDeploy,
  );
});
