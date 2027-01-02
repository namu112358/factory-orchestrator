/**
 * ラベルの決まり。
 * 着手の合図（next:implement）・人の番のラベル（state:needs-answer・state:needs-help）・next:human・
 * 人の番からの戻し方（resume）・整える仕事の終わり方・前の名前のラベルを読み替えないこと、を確かめる。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { labelNames } from "../../src/dispatch/core/dispatch.ts";
import { outcomeFits, parseDoneInput } from "../../src/dispatch/core/run.ts";
import {
  isHumanLabel,
  isSignalLabel,
  labelFlags,
  startSignal,
} from "../../src/flow/core/labels.ts";
import { STATUS_LABELS, WRITTEN_LABELS } from "../../src/flow/core/rules.ts";
import { DONE_OUTCOMES } from "../../src/flow/core/types.ts";
import { toTurnEvent } from "../../src/github/core/github.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);

/** 前の名前のラベル（読み替えない） */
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
  it("着手の合図は、next:implement があり、next:human と state:needs-* が無いときだけ", () => {
    const go = (labels: string[]) => startSignal(labelFlags(labels));
    assert.equal(go([]), false, "ラベルなし");
    assert.equal(go(["status:ready"]), false, "前の名前の status:ready だけ");
    assert.equal(go(["next:implement"]), true);
    for (const held of ["next:human", "state:needs-answer", "state:needs-help"]) {
      assert.equal(go(["next:implement", held]), false, held);
    }
  });

  it("前の名前のラベル（refine:auto・status:blocked-question・status:needs-human）は、今の名前として読まない", () => {
    assert.deepEqual(labelFlags(OLD_NAMES), {
      refine: false,
      research: false,
      implement: false,
      human: false,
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
  it("合図に関わるラベルを付けた・外したときは、着手してよいかで ready か unready", () => {
    assert.equal(labelEvent("labeled", "next:human", ["next:human"])?.type, "unready");
    assert.equal(labelEvent("labeled", "next:implement", ["next:implement"])?.type, "ready");
    assert.equal(labelEvent("unlabeled", "next:implement", [])?.type, "unready");
    assert.equal(
      labelEvent("labeled", "next:human", ["next:implement", "next:human"])?.type,
      "unready",
    );
    assert.equal(labelEvent("unlabeled", "next:human", ["next:implement"])?.type, "ready");
  });

  it("state:needs-answer を付けた → blocked、state:needs-help を付けた → hold", () => {
    assert.equal(
      labelEvent("labeled", "state:needs-answer", ["state:needs-answer"])?.type,
      "blocked",
    );
    assert.equal(labelEvent("labeled", "state:needs-help", ["state:needs-help"])?.type, "hold");
  });

  it("前の名前のラベルを付けた・外した → 番を動かさない（読み替えない。ほかのラベルと同じ touch だけ）", () => {
    for (const name of OLD_NAMES) {
      for (const action of ["labeled", "unlabeled"] as const) {
        const labels = action === "labeled" ? [name, "next:implement"] : ["next:implement"];
        assert.deepEqual(
          labelEvent(action, name, labels),
          { type: "touch", at: T },
          `${action}:${name}`,
        );
      }
    }
  });

  it("state:needs-* を外して、もう残っていない → resume（next:refine があれば refine）。残っていれば直さない", () => {
    assert.deepEqual(labelEvent("unlabeled", "state:needs-answer", []), {
      type: "resume",
      auto: false,
      ready: false,
      at: T,
    });
    assert.deepEqual(labelEvent("unlabeled", "state:needs-answer", ["next:implement"]), {
      type: "resume",
      auto: true,
      ready: true,
      at: T,
    });
    assert.deepEqual(
      labelEvent("unlabeled", "state:needs-help", ["next:implement", "next:human"]),
      { type: "resume", auto: false, ready: true, at: T },
    );
    assert.equal(labelEvent("unlabeled", "state:needs-help", ["next:refine"])?.type, "refine");
    assert.equal(labelEvent("unlabeled", "state:needs-answer", ["state:needs-help"]), null);
  });

  it("next:refine は、人の番のラベルが残っていれば直さない", () => {
    assert.equal(labelEvent("labeled", "next:refine", ["next:refine"])?.type, "refine");
    assert.equal(labelEvent("labeled", "next:refine", ["next:refine", "state:needs-answer"]), null);
    assert.equal(labelEvent("unlabeled", "next:refine", [])?.type, "unrefine");
  });

  it("オーケストレーターが書くラベル（next:implement・next:human を含む）の出来事は、送り手で捨てない（こだまはオーケストレーターが中身で見分ける。#70）", () => {
    for (const label of WRITTEN_LABELS) {
      for (const action of ["labeled", "unlabeled"] as const) {
        const labels = action === "labeled" ? [label, "next:implement"] : ["next:implement"];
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
    const assessment = { risk: "risk:minor", effort: "effort:low", priority: "priority:p2" };
    const done = { issue: 7, run: 1, outcome: "refined-interactive" };
    assert.deepEqual(parseDoneInput({ ...done, ...assessment }), { ...done, assessment });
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
