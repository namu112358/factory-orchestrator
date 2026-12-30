/** 判定の受け手が共通で使う、GitHub の読み方と、失敗の扱い。値はすべて作り物。 */
import { APIError } from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";

import { RETRY, Unanswered } from "../../src/dispatch/app-github.ts";
import type { GithubAsk } from "../../src/dispatch/github-ask.ts";
import { type JudgeFailure, judgeFailureOf } from "../../src/dispatch/judge-failure.ts";
import { diffOf, issuesOf, MAX_ISSUES } from "../../src/dispatch/pull-risk-read.ts";

describe("GitHub の読み方", () => {
  it("無い Issue と PR の番号を除き、多すぎる分は読まない", async () => {
    const asked: unknown[] = [];
    const ask: GithubAsk = (_route, params) => {
      const { issue_number: number } = params as { issue_number: number };
      asked.push(number);
      if (number === 2) return Promise.resolve(null);
      const pull = number === 3 && { pull_request: {} };
      return Promise.resolve({ number, title: "題", body: "本文", ...pull });
    };
    const numbers = Array.from({ length: MAX_ISSUES + 2 }, (_, i) => i + 1);
    const found = await issuesOf(ask, numbers);
    expect(asked).toEqual(numbers.slice(0, MAX_ISSUES));
    expect(found.map((issue) => issue.number)).toEqual([1, 4, 5]);
  });

  it("文字で返らない差分は、無いものとして扱う", async () => {
    expect(await diffOf(() => Promise.resolve("差分"), 7)).toBe("差分");
    expect(await diffOf(() => Promise.resolve(null), 7)).toBeNull();
  });
});

describe("判定が終わらなかったときの扱い", () => {
  const api = (status: number) => APIError.generate(status, {}, "断られた", new Headers());

  it.each<[string, unknown, JudgeFailure]>([
    ["GitHub が後で答える", new Unanswered(RETRY), "retry"],
    ["Claude API が混んでいる", api(529), "retry"],
    ["キーが無効", api(401), "bad-key"],
    ["残高が無い", api(402), "billing"],
    ["問いを断られた", api(400), "rejected"],
  ])("%s → 結果に理由を残す", (_name, error, result) => {
    expect(judgeFailureOf(error, 1).result).toBe(result);
  });

  it("どちらとも関わらない失敗は、受け直す", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(judgeFailureOf(new Error("D1 に書けない"), 1)).toMatchObject({
      result: "retry",
      httpStatus: null,
    });
  });
});
