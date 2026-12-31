import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  type ApprovalMode,
  approvalModeOf,
  approvalOutput,
  approvalReason,
  type ChangeKind,
  classificationOf,
  exceptionReason,
  KINDS,
  mergeModeOf,
  passedPolicy,
  policyOf,
  reviewScopeOf,
  waitingKinds,
  saysWeaker,
} from "../../src/flow/core/change-class.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("classificationOf", () => {
  it("区分の名前と順は、docs/jobs/classify.md の表と同じ", () => {
    const section = read("docs/jobs/classify.md").split("\n## 区分\n")[1]!.split("\n## ")[0]!;
    const names = [...section.matchAll(/^\| ([^\s-]+) +\|/gmu)].map((m) => m[1]);
    assert.deepEqual(names, ["区分", ...KINDS]);
  });

  it("本文の 1 行から、名前と理由を読む", () => {
    assert.deepEqual(classificationOf("表\r\n\r\n区分: 大きい — 担当者も替わる\r\n\r\n## 証拠"), {
      kind: "大きい",
      reason: "担当者も替わる",
    });
    assert.deepEqual(classificationOf("区分: 小さい"), { kind: "小さい", reason: "" });
  });

  it("ひな形のまま・表に無い名前・囲みや説明の中の例は、区分が無いとする", () => {
    assert.equal(classificationOf(read(".github/pull_request_template.md")), undefined);
    assert.equal(classificationOf("区分: とても大きい — 理由"), undefined);
    assert.equal(classificationOf("```text\n区分: 大きい — 例\n```"), undefined);
    assert.equal(classificationOf("<!--\n区分: 大きい — 例\n-->"), undefined);
    assert.equal(classificationOf("~~~\n区分: 大きい — 例\n~~~\n区分: 小さい — a")?.kind, "小さい");
    assert.equal(
      classificationOf("````\n```\n区分: 大きい — 例\n```\n````\n区分: 小さい — a")?.kind,
      "小さい",
    );
  });

  it("2 行あれば重いほうにする", () => {
    assert.equal(classificationOf("区分: 小さい — a\n区分: 大きい — b")?.kind, "大きい");
  });
});

describe("approvalReason", () => {
  const small = "区分: 小さい — 文言だけ";
  const weaker = "区分: 守りを弱める — 検査を外す";

  it("前の版で待つ区分だったら、軽く書き換えても待たせる（前の名前でも）", () => {
    const none = "区分: 変わらない — 整理";
    for (const past of ["区分: リスクが高い — a", "-区分: 見えないがリスクが高い — a"]) {
      assert.ok(approvalReason(none, [past], "hotl"), past);
    }
    assert.ok(approvalReason(none, ["+区分: 小さい — a"], "behavior"));
    assert.equal(approvalReason(none, ["+区分: 小さい — a", none], "hotl"), undefined);
    // 説明の文は、区分の行と読まない
    assert.equal(
      approvalReason(`${none}\n区分の名前は「リスクが高い」など`, [], "hotl"),
      undefined,
    );
    assert.equal(classificationOf("区分: 見えないがリスクが高い — a")?.kind, "リスクが高い");
  });

  it("待つ区分の名前の前後に、コメントやほかの言葉があっても待たせる", () => {
    for (const line of [
      "区分: <!-- どれか 1 つ --> リスクが高い — 列を消す",
      "区分<!-- x -->: リスクが高い — 列を消す",
      "区分: リスク<!-- x -->が高い — 列を消す",
    ]) {
      assert.equal(classificationOf(line)?.kind, "リスクが高い", line);
      assert.ok(approvalReason(line, [], "hotl"), line);
      assert.ok(approvalReason(small, [line], "hotl"), line);
    }
    for (const extra of [
      "区分: リスクが 高い — a",
      "区分: リスク**が高い** — a",
      "区分: 守りを 弱める — a",
    ]) {
      assert.ok(approvalReason(`${small}\n${extra}`, [], "hotl"), extra);
      assert.ok(approvalReason(small, [extra], "hotl"), extra);
    }
    for (const past of [
      "1. 区分: とても危ない — a",
      "区分: リスクが高い変更",
      "区分: 大きい・リスクが高い — a",
      "区分 リスクが高い",
      "| 区分 | リスクが高い |",
      "区分は、リスクが高い",
      "区分（変更）: リスクが高い",
      "区分: とても危ない — a",
      "- **区分**: とても危ない — a",
    ])
      assert.ok(approvalReason(small, [past], "hotl"), past);
    assert.equal(approvalReason(small, ["- **区分**: **小さい** — a"], "hotl"), undefined);
    // 理由の中の言葉は読まない
    assert.equal(approvalReason("区分: 小さい — リスクが高い所は触らない", [], "hotl"), undefined);
  });

  it("自律型では、「大きい」より軽い区分なら待たせない", () => {
    for (const kind of KINDS.slice(4)) {
      assert.equal(
        approvalReason(`区分: ${kind} — 理由`, ["区分:", small], "hotl"),
        undefined,
        kind,
      );
    }
  });

  it("区分が無い・ひな形のまま・表に無い名前・「守りを弱める」なら、待たせる", () => {
    const bodies = [
      "",
      read(".github/pull_request_template.md"),
      "区分: 軽い — 理由",
      `${small}\n区分: 守りを弱くする`,
      weaker,
    ];
    for (const body of bodies) assert.ok(approvalReason(body, [], "hotl"), body);
  });

  it("前の版で「守りを弱める」だったら、軽く書き換えても待たせる（版が差分の形でも）", () => {
    assert.ok(approvalReason(small, [small, weaker], "hotl"));
    assert.ok(approvalReason(small, [`@@ -1 +1 @@\n-${weaker}\n+${small}`], "hotl"));
  });

  it("読めない版があれば待たせる", () => {
    assert.ok(approvalReason(small, [null, small], "hotl"));
  });

  it("書いた AI が自分で決めた区分なら待たせる。前置きは classify.md と同じ", () => {
    const prefix = /「(書いた AI が決めた。)」/u.exec(read("docs/jobs/classify.md"))?.[1];
    assert.ok(prefix);
    assert.ok(approvalReason(`区分: 小さい — ${prefix}文言だけ`, [], "hotl"));
    assert.ok(approvalReason(`${small}\n区分: 小さい — 書いたAIが決めた`, [], "hotl"));
  });

  it("囲み・コメント・引用・太字などの「守りを弱める」も数える", () => {
    const hidden = [
      `<!--\n${weaker}\n-->`,
      `\`\`\`\n${weaker}\n\`\`\``,
      `> ${weaker}`,
      "区分: **守りを弱める**",
      "**区分**: 「守りを弱める」",
      "1. 区分: 守りを弱める",
    ];
    for (const line of hidden) {
      assert.equal(saysWeaker(line), true, line);
      assert.ok(approvalReason(`${small}\n\n${line}`, [], "hotl"), line);
      const risky = line.replace("守りを弱める", "リスクが高い");
      assert.ok(approvalReason(`${small}\n\n${risky}`, [], "hotl"), risky);
      assert.ok(approvalReason(small, [risky], "hotl"), risky);
    }
  });
});

describe("approvalReason の「費用が増える」と「重いが取り消せる」", () => {
  const small = "区分: 小さい — 文言だけ";

  it("どちらも、飾り・コメント・表・コロンの無い形・前の版で読み、理由や説明の文では待たせない", () => {
    for (const [kind, mode] of [
      ["費用が増える", "hotl"],
      ["重いが取り消せる", "high-risk"],
    ] as const) {
      const [front, back] = [kind.slice(0, 2), kind.slice(2)];
      for (const line of [
        `区分: ${kind} — a`,
        `区分: **${kind}** — a`,
        `**区分**: 「${kind}」`,
        `> 区分: ${kind} — a`,
        `\`\`\`\n区分: ${kind} — a\n\`\`\``,
        `<!--\n区分: ${kind} — a\n-->`,
        `区分: <!-- x --> ${kind} — a`,
        `区分: ${front}<!-- x -->${back} — a`,
        `区分: ${front} ${back} — a`,
        `区分: ${front}**${back}** — a`,
        `区分: 大きい・${kind} — a`,
        `区分 ${kind}`,
        `| 区分 | ${kind} |`,
        `区分は、${kind}`,
        `区分（変更）: ${kind}`,
        `-区分: ${kind} — a`,
      ]) {
        assert.ok(approvalReason(`${small}\n\n${line}`, [], mode), line);
        const past = `本文の前の版で、区分が「${kind}」だった`;
        assert.equal(approvalReason(small, [line], mode), past, line);
      }
      for (const text of [
        `区分: 小さい — ${kind}所は無い`,
        `${small}\n区分の名前は「${kind}」など`,
        `${small}\n\n${kind}変更ではない`,
      ]) {
        assert.equal(approvalReason(text, [text], mode), undefined, text);
      }
    }
  });

  it("「費用が増える」とほかの区分があれば、書き方と順によらず重いほうにする", () => {
    const cost = "区分: 費用が増える — a";
    for (const [other, heavier] of [
      ["守りを弱める", "守りを弱める"],
      ["リスクが高い", "リスクが高い"],
      ["大きい", "費用が増える"],
      ["小さい", "費用が増える"],
      ["変わらない", "費用が増える"],
    ] as const) {
      const line = `区分: ${other} — b`;
      for (const body of [`${cost}\n${line}`, `${line}\n${cost}`]) {
        assert.equal(classificationOf(body)?.kind, heavier, body);
        for (const mode of ["behavior", "hotl"] as const)
          assert.equal(approvalReason(body, [], mode), `区分が「${heavier}」`, body);
      }
    }
    assert.equal(
      approvalReason("区分: 小さい — a", [`${cost}\n区分: 大きい・リスクが高い — b`], "hotl"),
      "本文の前の版で、区分が「リスクが高い」だった",
    );
  });
});

describe("設定「レビューする対象」", () => {
  const TABLE = {
    all: [...KINDS],
    behavior: KINDS.filter((kind) => kind !== "変わらない"),
    hotl: ["守りを弱める", "リスクが高い", "重いが取り消せる", "費用が増える"],
    "high-risk": ["守りを弱める", "リスクが高い", "重いが取り消せる"],
    irreversible: ["守りを弱める", "リスクが高い"],
  } as const satisfies Record<ApprovalMode, readonly ChangeKind[]>;
  const MODES = Object.keys(TABLE) as ApprovalMode[];
  const waiting = (mode: ApprovalMode) =>
    KINDS.filter((kind) => approvalReason(`区分: ${kind} — 理由`, [], mode) !== undefined);

  it("値と区分の組み合わせごとに、待つかどうかが決めたとおりになる", () => {
    for (const mode of MODES) {
      assert.deepEqual(waiting(mode), TABLE[mode], mode);
      assert.deepEqual(waitingKinds(mode), TABLE[mode], mode);
    }
  });

  it("上の段で待たない PR は、下の段でも待たない", () => {
    const pairs = KINDS.flatMap((now) => KINDS.map((past) => [now, past] as const));
    for (const [now, past] of pairs) {
      const waits = MODES.map((mode) =>
        Boolean(approvalReason(`区分: ${now} — a`, [`区分: ${past} — a`], mode)),
      );
      // 待つ段が上から続き、待たなくなった後に、また待つことが無い
      assert.deepEqual(
        waits,
        waits.toSorted((a, b) => Number(b) - Number(a)),
        `${now} ${past}`,
      );
    }
  });

  it("台帳の値を読む。前の値も読み、知らない値は behavior に倒す。COSTS_CAPPED は hotl だけに効く", () => {
    for (const capped of [undefined, "true"]) {
      for (const value of ["all", "behavior", "high-risk", "irreversible"])
        assert.equal(approvalModeOf(value, capped), value);
      for (const value of ["hitl", "hootl", "", "ALL", "toString", undefined])
        assert.equal(approvalModeOf(value, capped), "behavior", value);
    }
    assert.equal(approvalModeOf("hotl", undefined), "hotl");
    assert.equal(approvalModeOf("hotl", "true"), "high-risk");
  });

  it("前の値のままなら、前からある区分で待つ PR は変わらない", () => {
    const former = (value: string, capped?: string) =>
      waiting(approvalModeOf(value, capped)).filter((kind) => kind !== "重いが取り消せる");
    assert.deepEqual(former("hitl"), [
      "守りを弱める",
      "リスクが高い",
      "費用が増える",
      "大きい",
      "小さい",
    ]);
    assert.deepEqual(former("hotl"), ["守りを弱める", "リスクが高い", "費用が増える"]);
    assert.deepEqual(former("hotl", "true"), ["守りを弱める", "リスクが高い"]);
  });

  it("支払い先の上限を確かめていない自律型は、段では behavior、迷ったときは自律型にする", () => {
    assert.deepEqual(MODES.map(reviewScopeOf), [
      "all",
      "behavior",
      "behavior",
      "high-risk",
      "irreversible",
    ]);
    assert.deepEqual(MODES.map(mergeModeOf), ["hitl", "hitl", "hotl", "hotl", "hotl"]);
  });

  it("区分の名前は、ほかの区分の名前を含まない（名前の一部でも読むので、取り違える）", () => {
    for (const kind of KINDS)
      assert.deepEqual(
        KINDS.filter((other) => kind.includes(other)),
        [kind],
      );
  });
});

describe("支払い先に上限を付けた自律型", () => {
  const capped = approvalModeOf("hotl", "true");
  const cost = "区分: 費用が増える — a";

  it("「費用が増える」だけが待たなくなり、慎重型と、切・書き損じでは今のまま待つ", () => {
    const waiting = KINDS.filter((kind) => approvalReason(`区分: ${kind} — a`, [], capped));
    assert.deepEqual(waiting, ["守りを弱める", "リスクが高い", "重いが取り消せる"]);
    assert.equal(approvalReason(cost, [cost], capped), undefined);
    for (const value of [undefined, "", "false", "True"])
      assert.ok(approvalReason(cost, [], approvalModeOf("hotl", value)), value);
    assert.ok(approvalReason(cost, [], approvalModeOf("hitl", "true")));
  });

  it("前の版か同じ本文に重い区分があるとき・AI が自分で決めたとき・読めない版があるときは待つ", () => {
    const weaker = "区分: 守りを弱める — a";
    const risky = "区分: リスクが高い — a";
    for (const heavy of [weaker, risky, "区分: 守りを弱める・費用が増える — a"]) {
      assert.ok(approvalReason(cost, [heavy], capped), heavy);
      assert.ok(approvalReason(`${cost}\n${heavy}`, [], capped), heavy);
    }
    assert.ok(approvalReason("区分: 費用が増える — 書いた AI が決めた。a", [], capped));
    assert.ok(approvalReason(cost, [null], capped));
  });
});

describe("policyOf", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const line = `方針: ${ID} の範囲内 — 書いた範囲に収まる`;
  const weaker = "区分: 守りを弱める — a";
  const cost = "区分: 費用が増える — a";
  const body = `${weaker}\n${line}`;

  it("「守りを弱める」と「リスクが高い」だけで待つ PR の、方針の ID を返す", () => {
    assert.equal(policyOf(body, [body, weaker], "hotl"), ID);
    assert.equal(policyOf(`区分: リスクが高い — a\n${line}`, [], "high-risk"), ID);
    assert.equal(policyOf(`区分: 小さい — a\n${line}`, [weaker], "hotl"), ID);
    assert.equal(policyOf(`${weaker}\r\n方針: \`${ID}\` の範囲内 — a`, [], "hotl"), ID);
  });

  it("「重いが取り消せる」も外し、「レビューする対象」が high-risk と irreversible なら効き、all と behavior では効かない", () => {
    const heavy = `区分: 重いが取り消せる — a\n${line}`;
    assert.equal(policyOf(heavy, [], "high-risk"), ID);
    assert.equal(policyOf(body, [heavy], "irreversible"), ID);
    for (const mode of ["all", "behavior"] as const)
      for (const text of [body, heavy]) assert.equal(policyOf(text, [], mode), undefined, mode);
  });

  it("もともと待たない PR・慎重型・区分か方針の行の無い PR では、返さない", () => {
    assert.equal(policyOf(`区分: 小さい — a\n${line}`, [], "hotl"), undefined);
    assert.equal(policyOf(body, [], "behavior"), undefined);
    for (const text of [weaker, line]) assert.equal(policyOf(text, [weaker], "hotl"), undefined);
  });

  it("行の形が違うか、別の方針の行が混ざれば、返さない", () => {
    const lines = [
      `方針: ${ID} の範囲内`,
      `方針: ${ID} の範囲内 — `,
      `方針: ${ID} の範囲内 —\nRefs #7`,
      `方針: ${ID.slice(1)} の範囲内 — a`,
      `方針: ${ID}`,
      `\`\`\`\n${line}\n\`\`\``,
      `<!-- ${line} -->`,
      `${line}\n方針: ${ID.replace("0", "1")} の範囲内 — a`,
      `${line}\n- **方針**: 未定`,
    ];
    for (const text of lines) assert.equal(policyOf(`${weaker}\n${text}`, [], "hotl"), undefined);
  });

  it("今の版か前の版に「範囲外」があるか、読めない版があれば、返さない", () => {
    for (const text of ["範囲外", "**範囲** 外", "<!-- 範囲外 -->", "範囲<!-- a -->外"]) {
      assert.equal(policyOf(`${body}\n${text}`, [], "hotl"), undefined, text);
      assert.equal(policyOf(body, [body, text], "hotl"), undefined, text);
    }
    assert.equal(policyOf(body, [body, null], "hotl"), undefined);
  });

  it("外せない理由が 1 つでも残れば、重い区分に隠れていても、返さない", () => {
    const unknown = "区分: とても大きい — a";
    for (const text of ["書いた AI が決めた。", "書いた **AI** が決めた", cost, unknown])
      assert.equal(policyOf(`${body}\n${text}`, [weaker], "hotl"), undefined, text);
    for (const past of [cost, `${weaker}\n${cost}`, unknown])
      assert.equal(policyOf(body, [past], "hotl"), undefined, past);
    assert.equal(policyOf(`${body}\n${cost}`, [cost], "high-risk"), ID);
  });
});

describe("passedPolicy", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const passed = (policy?: string) => approvalOutput({ reason: undefined, policy }).summary;

  it("approvalOutput の書いた要約から、方針の ID を読む。区分で待たないか、待つ PR は「なし」", () => {
    assert.deepEqual(passedPolicy("success", passed(id)), { id });
    assert.equal(passedPolicy("success", passed()), "なし");
    const { summary } = approvalOutput({ reason: "区分が「守りを弱める」", policy: id });
    assert.equal(passedPolicy("neutral", summary), "なし");
  });

  it("チェックが無いか、知らない要約と結果なら「不明」", () => {
    for (const summary of [undefined, null, "", id, `${passed(id)}。`, passed("abc")])
      assert.equal(passedPolicy("success", summary), "不明", String(summary));
    for (const conclusion of [undefined, null, "failure"])
      assert.equal(passedPolicy(conclusion, passed(id)), "不明", String(conclusion));
  });
});

describe("exceptionReason", () => {
  const listOf = (file: string, max: number): string =>
    JSON.stringify({ overrides: [{ files: [file], rules: { complexity: ["error", { max }] } }] });
  const before = listOf("old.ts", 20);

  it("一覧を読めない形にしたら待たせる", () => {
    const shapes = ["{}", "[", '{ "overrides": [{ "files": ["a.ts", "b.ts"] }] }'];
    for (const after of shapes) assert.ok(exceptionReason(before, after, new Map()), after);
  });

  it("名前を変えたファイルは、元の名前の例外を引き継ぐ。値を上げれば待たせる", () => {
    const renamed = new Map([["new.ts", "old.ts"]]);
    assert.equal(exceptionReason(before, listOf("new.ts", 20), renamed), undefined);
    assert.match(exceptionReason(before, listOf("new.ts", 21), renamed) ?? "", /new\.ts: 21/u);
  });
});
