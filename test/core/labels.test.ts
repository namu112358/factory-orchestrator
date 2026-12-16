/**
 * ラベルを本番の組にそろえる（Issue #66）の決まり。
 * 着手の合図（status:ready と implement:auto）・人の番のラベル（needs:answer・needs:help）・implement:interactive・
 * 人の番からの戻し方（resume）・整える仕事の終わり方・旧ラベルの読み替えと写し、を確かめる。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { labelNames } from "../../src/core/dispatch.ts";
import { toTurnEvent } from "../../src/core/github.ts";
import {
  LABELS,
  labelFlags,
  normalizeLabel,
  OLD_LABELS,
  startSignal,
} from "../../src/core/labels.ts";
import { STATUS_LABELS, WRITTEN_LABELS } from "../../src/core/rules.ts";
import { DONE_OUTCOMES, outcomeFits, parseDoneInput } from "../../src/core/run.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);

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

  it("旧ラベルは、新しいラベルとして読む", () => {
    assert.equal(normalizeLabel("refine:auto"), "refine");
    assert.equal(normalizeLabel("status:blocked-question"), "needs:answer");
    assert.equal(normalizeLabel("status:needs-human"), "needs:help");
    assert.equal(normalizeLabel("status:ready"), "status:ready");
    assert.deepEqual(labelFlags(["refine:auto", "status:blocked-question", "status:needs-human"]), {
      refine: true,
      ready: false,
      auto: false,
      interactive: false,
      answer: true,
      help: true,
    });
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

  it("needs:answer を付けた → blocked、needs:help を付けた → hold（旧ラベルも）", () => {
    assert.equal(labelEvent("labeled", "needs:answer", ["needs:answer"])?.type, "blocked");
    assert.equal(labelEvent("labeled", "status:blocked-question", [])?.type, "blocked");
    assert.equal(labelEvent("labeled", "needs:help", ["needs:help"])?.type, "hold");
    assert.equal(labelEvent("labeled", "status:needs-human", [])?.type, "hold");
  });

  it("needs:* を外して、もう残っていない → resume（refine があれば refine）。残っていれば直さない", () => {
    assert.deepEqual(labelEvent("unlabeled", "needs:answer", ["implement:auto"]), {
      type: "resume",
      auto: true,
      ready: false,
      at: T,
    });
    assert.deepEqual(
      labelEvent("unlabeled", "status:needs-human", ["implement:auto", "implement:interactive"]),
      { type: "resume", auto: false, ready: false, at: T },
    );
    assert.equal(labelEvent("unlabeled", "needs:help", ["refine"])?.type, "refine");
    assert.equal(labelEvent("unlabeled", "needs:answer", ["needs:help"]), null);
    assert.equal(labelEvent("unlabeled", "needs:answer", ["status:needs-human"]), null);
  });

  it("refine は、人の番のラベルが残っていれば直さない。旧ラベルと両方あれば、片方を外しても unrefine にしない", () => {
    assert.equal(labelEvent("labeled", "refine", ["refine"])?.type, "refine");
    assert.equal(labelEvent("labeled", "refine:auto", ["refine:auto"])?.type, "refine");
    assert.equal(labelEvent("labeled", "refine", ["refine", "needs:answer"]), null);
    assert.equal(labelEvent("unlabeled", "refine:auto", ["refine"]), null);
    assert.equal(labelEvent("unlabeled", "refine", [])?.type, "unrefine");
  });

  it("指揮が書くラベル（implement:* と旧ラベルを含む）の出来事は、送り手で捨てない（こだまは指揮が中身で見分ける。#70）", () => {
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

describe("旧ラベルの写し（突き合わせの relabels）", () => {
  it("旧ラベルの一覧は 3 つで、どれも外す写しに入る", () => {
    assert.deepEqual(Object.keys(OLD_LABELS).sort(), [
      "refine:auto",
      "status:blocked-question",
      "status:needs-human",
    ]);
    for (const old of Object.keys(OLD_LABELS)) assert.ok((STATUS_LABELS as string[]).includes(old));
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
});
