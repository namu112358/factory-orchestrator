/** 判定の控えに残す文の選び方。値はすべて作り物。 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { hasSecretName, keepText, secretValues } from "../../src/dispatch/core/kept-text.ts";
import { masked } from "../../src/dispatch/core/masked-text.ts";

const keep = (text: string, secrets: string[] = [], limit = 1000) => keepText(text, secrets, limit);
const NAMED = { dropped: "secret-name" };

describe("秘密らしい名前のある文", () => {
  it("名前と値の書き方によらず、文ごと残さない", () => {
    for (const text of [
      "token: abc",
      "const apiKey = load('abc')",
      "const dbToken: string =\n\n  wrap(\n    'abc',\n  );",
      "password:\n  # 説明\n  - 1\n  - abc",
      "+SIGNAL_KEY=ab!c",
      "<secret>abc</secret>",
      "private key は abc",
      "API  KEY abc",
      "api-key",
      "Authorization abc",
      "credentials",
      "DB_PASS",
      "PASS_1 は ab!c",
      "DB_PW=ab!c を消した",
      "dbPw は ab!c",
      "creds: ab!c",
      "パス＝ab!c を消した",
      "pass = abc",
      "GH_PAT",
      "合言葉は abc",
      "トークンを abc に替える",
      "API キー",
    ])
      assert.deepEqual(keep(text), NAMED, text);
  });

  it("全角と、見えない文字で割った名前も見つける", () => {
    assert.deepEqual(keep("ｔｏｋｅｎ＝abc"), NAMED);
    assert.deepEqual(keep("pass\u200Bword abc"), NAMED);
  });

  it("残す長さより後ろにある名前でも、残さない", () => {
    assert.deepEqual(keep(`${"あ".repeat(50)} token`, [], 10), NAMED);
  });

  it("名前の無い、ふつうの指摘は残す", () => {
    for (const text of [
      "author の表示が逆です。スキーマとキーワードも直してください",
      "この分岐では certain な値だけが通り、tests pass とは言えません",
      "`src/dispatch/core/review-threads.ts` の `threadTargets` が空を返す",
    ]) {
      assert.equal(hasSecretName(text), false, text);
      assert.deepEqual(keep(text), { text });
    }
  });
});

describe("名前の無い文の、伏せる値", () => {
  // 秘密の値の検査（gitleaks）に当たらないよう、分けて書く
  it("知っている形・環境の値・長い乱数を伏せる", () => {
    for (const value of [
      "ghp_abcdefABCDEF",
      "sk-ant-abcdef",
      "xoxb-abc-def-ghi",
      ["AKIA", "ABCDEFGHIJKLMNOP"].join(""),
      ["eyJhbGci", "eyJzdWIi", "c2ln"].join("."),
      "https://hooks.slack.test/services/abc",
      "0123456789abcdef".repeat(2),
      "ab12+cd/ef=gh.ij~kl%mn-op_qr",
      "AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh",
    ])
      assert.deepEqual(keep(`前 ${value} 後`), { text: "前 *** 後" }, value);
    assert.deepEqual(keep("https://dev-a:hunter@example.test/x"), {
      text: "https://***@example.test/x",
    });
    assert.deepEqual(keep("前 plain-value 後", ["plain-value"]), { text: "前 *** 後" });
  });

  it("ほかの値の頭と同じ値があっても、残りを見せない", () => {
    assert.deepEqual(keep("aaaabbbbcccc", ["aaaabbbb", "aaaabbbbcccc"]), { text: "***" });
  });

  it("見えない文字で割った値と、全角で書いた値も伏せる", () => {
    for (const value of [
      "ghp_abc\u200BdefABC\u200BDEF",
      "gh\u00ADp_abcdefABCDEF",
      "ghp_abc\uFE0FdefABCDEF",
      "ｇｈｐ＿ａｂｃｄｅｆＡＢＣＤＥＦ",
      "0123456789\u200Babcdef0123\u200B456789abcdef",
      "０１２３４５６７８９ａｂｃｄｅｆ０１２３４５６７８９",
    ])
      assert.deepEqual(keep(`前 ${value} 後`), { text: "前 *** 後" }, value);
    for (const value of ["plain-\u200Bvalue", "ｐｌａｉｎ－ｖａｌｕｅ"])
      assert.deepEqual(keep(`前 ${value} 後`, ["plain-value"]), { text: "前 *** 後" }, value);
    assert.deepEqual(keep("前 ｖａｌｕｅ－１ 後", ["ｖａｌｕｅ－１"]), { text: "前 *** 後" });
  });

  it("前の語とつながった値も、ほかに伏せる値があっても伏せる", () => {
    for (const [text, kept] of [
      ["abc\u200Bghp_abcdefABCDEF と ghp_zzzzzzzz", "abc*** と ***"],
      ["abc\u200BAKIAABCDEFGH と 0123456789abcdef01234567", "abc*** と ***"],
      ["abc\u200Bsk-abcdef\u200BGHIJKL", "abc***"],
      ["ａｂｃsk-abcdef", "abc***"],
      ["abc\u200BeyJhbGci.abc", "abc***"],
      ["前_ghp_abcdefABCDEF 後", "前_*** 後"],
      ["前_sk-abcdef 後", "前_*** 後"],
    ] as const)
      assert.deepEqual(keep(text), { text: kept }, text);
  });

  it("頭の形を途中に含むだけの、ふつうの語は伏せない", () => {
    const half =
      "risk-management と mark_settled と surveyJson と right-aligned と pnpm-lock.yaml を直す";
    assert.deepEqual(keep(half), { text: half });
    const wide = "task-runner と risk-assessment と surveyJson：直す（再確認）…";
    assert.deepEqual(keep(wide), { text: wide });
  });

  it("字の替わる所がほかにあっても、ふつうの語は途中から伏せない", () => {
    for (const mark of ["⚠️ ", "👨‍👩‍👧 ", "①", "ＡＢＣ と ", "\u200B", "1️⃣ ", "が\u3099 ", "™ "])
      for (const word of [
        "task-runner",
        "right-aligned",
        "pnpm-lock.yaml",
        "surveyJson",
        "task-runner2",
      ]) {
        const text = `${mark}${word} を直す`;
        assert.deepEqual(keep(text), { text }, text);
      }
  });

  it("字の替わった所の前後にある値は、語の途中でも伏せる", () => {
    for (const [text, kept] of [
      ["⚠️ task-runner の abc\u200Bghp_abcdefABCDEF", "⚠ task-runner の abc***"],
      ["risk-list の xｇhp_abcdefABCDEF と task-runner", "risk-list の x*** と task-runner"],
      ["x①sk-abcdef と surveyJson", "x1*** と surveyJson"],
      ["abcghp_abc\u200BdefABCDEF", "abc***"],
      ["x\uFE0Fsk-abcdef", "x***"],
      ["𝐱sk-abcdef と 𠮷 と task-runner", "x*** と 𠮷 と task-runner"],
      // 環境の値を伏せた後も、位置がずれない
      ["plain-value task-runner abc\u200Bsk-abcdef", "*** task-runner abc***"],
      ["a\u200Bsk-xyz.ghp_abcdef", "a***"],
    ] as const)
      assert.deepEqual(keep(text, ["plain-value"]), { text: kept }, text);
  });

  it("字の替わった所から離れていても、決まったふつうの語でなければ伏せる", () => {
    for (const [text, kept] of [
      ["⚠️ abcghp_abcdefABCDEF と task-runner", "⚠ abc*** と task-runner"],
      ["a\u200Bbcsk-abcde1 と surveyJson", "abc*** と surveyJson"],
      ["⚠️ xeyJabcdef.eyJabc.abc", "⚠ x***"],
      ["⚠️ abcsk-abcdefgh と abcSK-ABCDEFGH", "⚠ abc*** と abc***"],
      ["⚠️ xtask-abcdefgh", "⚠ xta***"],
    ] as const)
      assert.deepEqual(keep(text), { text: kept }, text);
  });

  it("ふつうの語に直に続く値は、語だけを残して伏せる", () => {
    for (const [text, kept] of [
      ["⚠️ task-abcghp_abcdefABCDEF", "⚠ task-abc***"],
      ["⚠️ task-runnerghp_abcdefABCDEF", "⚠ task-runner***"],
      ["⚠️ right-xsk-abcdefgh", "⚠ right-x***"],
      ["⚠️ surveyJson.xeyJabcdef.abc", "⚠ surveyJson.x***"],
      ["⚠️ pnpm-lock.xnpm_abcdefgh と task-runner", "⚠ pnpm-lock.x*** と task-runner"],
    ] as const) {
      assert.deepEqual(keep(text), { text: kept }, text);
      assert.equal(masked(text, []), kept, text);
    }
  });

  it("値の頭がつながって、ふつうの語と同じ字になっても、長い乱数は返信でも伏せる", () => {
    const mixed = "abcdefghijklmnopABCDEFGHIJKLMNOP";
    for (const value of ["sk-ant-api03-abcdefghijkl", `sk-${mixed}`])
      assert.equal(masked(`⚠️ ta${value} を直す`, []), "⚠ ta*** を直す", value);
  });

  it("ふつうの語が長く続いても、伏せる時間が長さの 2 乗で増えない", () => {
    const text = `⚠️ ${"task-".repeat(200_000)}`;
    const started = performance.now();
    assert.equal(masked(text, []), text);
    // 2 乗なら、この長さで 10 秒を大きく超える。ふつうは 1 秒もかからない
    assert.ok(performance.now() - started < 5000);
  });

  it("伏せるものが無ければ、全角の記号と見えない文字を替えない", () => {
    const text = "この分岐（２ つめ）は、\u200B空を返す";
    assert.deepEqual(keep(text), { text });
  });

  it("切れ目にかかった値も、伏せてから切る", () => {
    const kept = keep(`${"あ".repeat(8)}ghp_abcdefABCDEF`, [], 12);
    assert.deepEqual(kept, { text: `${"あ".repeat(8)}***` });
    assert.deepEqual(keep("あいうえお", [], 3), { text: "あいう…（以下略）" });
  });
});

describe("環境の秘密の値", () => {
  it("決まった名前と、秘密らしい名前の値だけを取る。JSON の値は中も取る。短い値は取らない", () => {
    const env = {
      SPECIAL: "value-of-special",
      SOME_TOKEN: "value-of-token",
      PORTS_KEY: '[{"url": "https://fire.invalid/x", "n": "inner-value", "w": "two words"}]',
      SHORT_KEY: "abc",
      DIRECTOR_MODE: "live-live-live",
      DB: {},
    };
    const found = secretValues(env, new Set(["SPECIAL"]));
    for (const value of ["value-of-special", "value-of-token", "inner-value", "two words"])
      assert.ok(found.includes(value), value);
    assert.ok(!found.includes("abc") && !found.includes("live-live-live"));
  });
});
