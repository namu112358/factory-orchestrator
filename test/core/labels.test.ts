/**
 * ラベルを本番の組にそろえる（Issue #66）の決まり。
 * 着手の合図（status:ready と implement:auto）・人の番のラベル（needs:answer・needs:help）・implement:interactive・
 * 人の番からの戻し方（resume）・整える仕事の終わり方・前の名前のラベルを読み替えないこと、を確かめる。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { labelNames } from "../../src/core/dispatch.ts";
import { toTurnEvent } from "../../src/core/github.ts";
import {
  isHumanLabel,
  isSignalLabel,
  LABEL_SPECS,
  LABELS,
  labelFlags,
  startSignal,
} from "../../src/core/labels.ts";
import { STATUS_LABELS, WRITTEN_LABELS } from "../../src/core/rules.ts";
import { DONE_OUTCOMES, outcomeFits, parseDoneInput } from "../../src/core/run.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);

/** 前の名前のラベル（Issue #192 で読み替えをやめた） */
const OLD_NAMES = ["refine:auto", "status:blocked-question", "status:needs-human"];

/** Issue のラベルの出来事（labels は付けた・外した後の一覧） */
const labelEvent = (
  action: "labeled" | "unlabeled",
  label: string,
  labels: string[],
  login = "someone",
) =>
  toTurnEvent(
    "issues",
    {
      action,
      issue: { number: 7, labels: labels.map((name) => ({ name })) },
      label: { name: label },
      sender: { login },
    },
    T,
  )?.event ?? null;

describe("ラベルの読み方（core/labels.ts）", () => {
  it("着手の合図は、status:ready と implement:auto がそろい、implement:interactive と needs:* が無いときだけ", () => {
    const go = (labels: string[]) => startSignal(labelFlags(labels));
    assert.equal(go(["status:ready"]), false, "status:ready だけ");
    assert.equal(go(["implement:auto"]), false, "implement:auto だけ");
    assert.equal(go(["status:ready", "implement:auto"]), true);
    for (const held of ["implement:interactive", "needs:answer", "needs:help"]) {
      assert.equal(go(["status:ready", "implement:auto", held]), false, held);
    }
  });

  it("前の名前のラベル（refine:auto・status:blocked-question・status:needs-human）は、今の名前として読まない", () => {
    assert.deepEqual(labelFlags(OLD_NAMES), {
      refine: false,
      ready: false,
      auto: false,
      interactive: false,
      answer: false,
      help: false,
    });
    for (const name of OLD_NAMES) {
      assert.equal(isHumanLabel(name), false, name);
      assert.equal(isSignalLabel(name), false, name);
      assert.ok(!(STATUS_LABELS as readonly string[]).includes(name), name);
      assert.ok(!(WRITTEN_LABELS as readonly string[]).includes(name), name);
    }
  });
});

describe("GitHub の出来事 → 番の出来事（ラベル）", () => {
  it("合図に関わるラベルを付けた・外したときは、そろったかで ready か unready", () => {
    assert.equal(labelEvent("labeled", "status:ready", ["status:ready"])?.type, "unready");
    assert.equal(
      labelEvent("labeled", "implement:auto", ["status:ready", "implement:auto"])?.type,
      "ready",
    );
    assert.equal(labelEvent("unlabeled", "implement:auto", ["status:ready"])?.type, "unready");
    assert.equal(
      labelEvent("labeled", "implement:interactive", [
        "status:ready",
        "implement:auto",
        "implement:interactive",
      ])?.type,
      "unready",
    );
    assert.equal(
      labelEvent("unlabeled", "implement:interactive", ["status:ready", "implement:auto"])?.type,
      "ready",
    );
  });

  it("needs:answer を付けた → blocked、needs:help を付けた → hold", () => {
    assert.equal(labelEvent("labeled", "needs:answer", ["needs:answer"])?.type, "blocked");
    assert.equal(labelEvent("labeled", "needs:help", ["needs:help"])?.type, "hold");
  });

  it("前の名前のラベルを付けた・外した → 番を動かさない（読み替えない。ほかのラベルと同じ touch だけ）", () => {
    for (const name of OLD_NAMES) {
      for (const action of ["labeled", "unlabeled"] as const) {
        const labels = action === "labeled" ? [name, "implement:auto"] : ["implement:auto"];
        assert.deepEqual(
          labelEvent(action, name, labels),
          { type: "touch", at: T },
          `${action}:${name}`,
        );
      }
    }
  });

  it("needs:* を外して、もう残っていない → resume（refine があれば refine）。残っていれば直さない", () => {
    assert.deepEqual(labelEvent("unlabeled", "needs:answer", ["implement:auto"]), {
      type: "resume",
      auto: true,
      ready: false,
      at: T,
    });
    assert.deepEqual(
      labelEvent("unlabeled", "needs:help", ["implement:auto", "implement:interactive"]),
      { type: "resume", auto: false, ready: false, at: T },
    );
    assert.equal(labelEvent("unlabeled", "needs:help", ["refine"])?.type, "refine");
    assert.equal(labelEvent("unlabeled", "needs:answer", ["needs:help"]), null);
  });

  it("refine は、人の番のラベルが残っていれば直さない", () => {
    assert.equal(labelEvent("labeled", "refine", ["refine"])?.type, "refine");
    assert.equal(labelEvent("labeled", "refine", ["refine", "needs:answer"]), null);
    assert.equal(labelEvent("unlabeled", "refine", [])?.type, "unrefine");
  });

  it("指揮が書くラベル（implement:* を含む）の出来事は、送り手で捨てない（こだまは指揮が中身で見分ける。#70）", () => {
    for (const label of WRITTEN_LABELS) {
      for (const action of ["labeled", "unlabeled"] as const) {
        const labels = action === "labeled" ? [label, "implement:auto"] : ["implement:auto"];
        assert.deepEqual(
          labelEvent(action, label, labels, "shared-account"),
          labelEvent(action, label, labels, "someone"),
          `${action}:${label}`,
        );
      }
    }
  });
});

describe("番の移り（resume・hold・人の番の前の仕事）", () => {});

describe("整える仕事の終わり方（/done の refined・refined-interactive）", () => {
  it("refined-interactive は整えの仕事だけが受け、/done の本文として読める", () => {
    assert.ok(DONE_OUTCOMES.includes("refined-interactive"));
    assert.equal(outcomeFits("refine", "refined-interactive"), true);
    for (const job of ["implement", "fix", "rereview"] as const) {
      assert.equal(outcomeFits(job, "refined-interactive"), false, job);
    }
    assert.deepEqual(parseDoneInput({ issue: 7, run: 1, outcome: "refined-interactive" }), {
      issue: 7,
      run: 1,
      outcome: "refined-interactive",
    });
  });
});

describe("毎時の突き合わせ（PR が閉じた Webhook を落とした）", () => {});

describe("ラベルの写しの答え（labelNames）", () => {
  it("POST の答えからラベルの名前を取り出す。読めなければ null", () => {
    assert.deepEqual(labelNames([{ name: "a" }, { name: "b", color: "000000" }]), ["a", "b"]);
    assert.equal(labelNames({ message: "x" }), null);
    assert.equal(labelNames([{ id: 1 }]), null);
    assert.equal(labelNames(null), null);
  });
});

describe("docs/labels.md", () => {
  const doc = readFileSync(new URL("../../docs/labels.md", import.meta.url), "utf8");

  it("係が書くラベルのすべてについて、作るコマンド（名前・説明・色）がある", () => {
    for (const label of Object.values(LABELS)) {
      assert.match(
        doc,
        new RegExp(`-f name='${label}' -f color='[0-9a-f]{6}' -f description='[^']+'`),
        label,
      );
    }
  });

  it("LABEL_SPECS の名前は LABELS と同じ組で、色と説明は表と作るコマンドと同じ（Issue #349）", () => {
    assert.deepEqual(new Set(LABEL_SPECS.map((l) => l.name)), new Set(Object.values(LABELS)));
    assert.equal(LABEL_SPECS.length, Object.values(LABELS).length);
    for (const spec of LABEL_SPECS) {
      // 表の行: | `名前` | 意味 | だれが付ける | `色` |
      const row = doc.split("\n").find((line) => line.startsWith(`| \`${spec.name}\``));
      assert.ok(row, spec.name);
      const cells = row.split("|").map((c) => c.trim());
      assert.equal(cells[4], `\`${spec.color}\``, spec.name);
      // 作るコマンド
      assert.ok(
        doc.includes(
          `-f name='${spec.name}' -f color='${spec.color}' -f description='${spec.description}'`,
        ),
        spec.name,
      );
    }
  });
});
