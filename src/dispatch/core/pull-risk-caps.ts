import { MAX_ANSWER_TOKENS, MAX_READ_CHARS, MAX_TURNS } from "./pull-risk.ts";

/** PR の危なさの判定で、Claude に聞く回数と費用の上限。費用はどれも 100 万分の 1 ドルの整数で数える */

export type RiskCapVars = {
  PULL_RISK_RUNS_PER_DAY?: string;
  PULL_RISK_RUNS_PER_PULL?: string;
  PULL_RISK_USD_PER_DAY?: string;
};
export type RiskCaps = { perDay: number; perPull: number; costPerDay: number };

const capOf = (raw: string | undefined, fallback: number): number => {
  const value = (raw ?? "").trim();
  const n = Number(value);
  return value !== "" && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
};

const MICROS = 1_000_000;

/** 読めない値は既定にし、上限が外れないようにする */
export const riskCaps = (vars: RiskCapVars): RiskCaps => ({
  perDay: capOf(vars.PULL_RISK_RUNS_PER_DAY, 30),
  perPull: capOf(vars.PULL_RISK_RUNS_PER_PULL, 5),
  costPerDay: capOf(vars.PULL_RISK_USD_PER_DAY, 20) * MICROS,
});

/** 100 万トークンのドル。src/dispatch/pull-risk-ask.ts のモデルを替えたら、ここも替える */
const PRICE = { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 };

export type RiskTokens = Record<keyof typeof PRICE, number>;

export const costOf = (tokens: RiskTokens): number =>
  Math.ceil(
    tokens.input * PRICE.input +
      tokens.cacheWrite * PRICE.cacheWrite +
      tokens.cacheRead * PRICE.cacheRead +
      tokens.output * PRICE.output,
  );

/**
 * 1 回の判定で使いうる費用の多めの見積もり。聞く前に取り置き、重なった判定が合わせて上限を超えないようにする。
 * 1 文字を 1 トークンとし、読める文字・問い・答えの回数を使い切るものとして数える
 */
export function reserveFor(questionChars: number): number {
  const context = questionChars + MAX_READ_CHARS + MAX_ANSWER_TOKENS * (MAX_TURNS - 1);
  return costOf({
    input: 0,
    cacheWrite: context,
    cacheRead: context * (MAX_TURNS - 1),
    output: MAX_ANSWER_TOKENS * MAX_TURNS,
  });
}
