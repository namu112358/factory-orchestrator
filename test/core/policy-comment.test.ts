import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type PolicyApproval,
  policyComment,
  writtenBefore,
  writtenId,
} from "../../src/dispatch/core/policy-comment.ts";

const ID = "7b0f1f0a-6c1d-4a53-9d0a-0a4b5c6d7e8f";
const approval = (text: string): PolicyApproval => ({
  id: ID,
  issue: 7,
  text,
  approved_by: "lead",
  approved_at: Date.UTC(2026, 11, 1),
  expires_at: Date.UTC(2026, 11, 30, 15, 5),
});

describe("承認した方針のコメント", () => {
  it("ID・承認した人・日本時間の期限と、承認した文を、書き換えずに載せる", () => {
    const text = "### 変えてよいこと\n\n<!-- 隠れた文 --> @someone に広げる";
    const body = policyComment(approval(text));
    assert.ok(body.startsWith(`<!-- routines-metrics:policy-approval id=${ID} -->\n`));
    for (const part of [
      `\`${ID}\``,
      "`lead`",
      "2026-12-31 00:05（日本時間）",
      `\n\`\`\`markdown\n${text}\n\`\`\`\n`,
    ]) {
      assert.ok(body.includes(part), part);
    }
  });

  it("承認した文に囲みがあっても、外へはみ出さない", () => {
    const body = policyComment(approval("```sh\nls\n```\n````\n中\n````"));
    assert.match(body, /\n`{5}markdown\n[\s\S]*\n`{5}\n/u);
  });

  it("GitHub の上限を超える文は、切ったと分かるように載せる", () => {
    for (const text of [`a${"😀".repeat(33_000)}`, "`".repeat(30_000), "`".repeat(65_000)]) {
      const body = policyComment(approval(text));
      assert.ok(body.length <= 65_536, String(body.length));
      assert.ok(body.isWellFormed());
      assert.match(body, /長いので、途中まで/u);
    }
  });
});

describe("書いたコメントを見分ける", () => {
  const mine = { performed_via_github_app: { id: 42 } };
  const body = policyComment(approval("文"));

  it("この App が書いた、その承認のコメントだけを数える", () => {
    const other = body.replace(ID, "00000000-0000-4000-8000-000000000000");
    const rows = [
      { id: 1, body, performed_via_github_app: null },
      { id: 2, body, performed_via_github_app: { id: 43 } },
      { id: 3, body: `引用: ${body}`, ...mine },
      { id: 4, body: other, ...mine },
      null,
    ];
    assert.equal(writtenBefore(rows, "42", ID), null);
    assert.equal(writtenBefore([...rows, { id: 5, body, ...mine }], "42", ID), 5);
    assert.equal(writtenBefore([{ id: 1, body }], undefined, ID), null);
  });

  it("答えの番号を読み、読めなければ null", () => {
    assert.equal(writtenId({ id: 9, body: "文" }), 9);
    assert.equal(writtenId({}), null);
    assert.equal(writtenId(null), null);
  });
});
