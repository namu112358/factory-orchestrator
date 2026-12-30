/** PR の危なさの判定で、Claude API にかかった費用。100 万分の 1 ドルの整数で数える */

/** 100 万トークンのドル。src/dispatch/claude-reading.ts のモデルを替えたら、ここも替える */
const PRICE = { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 };

type RiskTokens = Record<keyof typeof PRICE, number>;

export const costOf = (tokens: RiskTokens): number =>
  Math.ceil(
    tokens.input * PRICE.input +
      tokens.cacheWrite * PRICE.cacheWrite +
      tokens.cacheRead * PRICE.cacheRead +
      tokens.output * PRICE.output,
  );
