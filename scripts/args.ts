import { parseArgs, type ParseArgsConfig } from "node:util";

/**
 * node:util の parseArgs を strict で呼ぶ。知らない引数・値の無い引数・余計な引数は、usage を添えて
 * 「知らない引数」で投げる（node:util の文は英語なので、何が違ったかの手がかりとして後ろに残す）
 */
export const readArgs = <T extends Omit<ParseArgsConfig, "strict">>(
  config: T,
  usage: string,
): ReturnType<typeof parseArgs<T & { strict: true }>> => {
  try {
    return parseArgs({ ...config, strict: true });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (!code.startsWith("ERR_PARSE_ARGS_")) throw error;
    throw new Error(`知らない引数（${usage}）: ${(error as Error).message}`, { cause: error });
  }
};

/** 正の数の引数。integer なら整数だけを受ける */
export const positive = (name: string, text: string, integer = true): number => {
  const value = Number(text);
  const fits = integer ? Number.isSafeInteger(value) : Number.isFinite(value);
  if (!fits || value <= 0)
    throw new Error(`--${name} は正の${integer ? "整数" : "数"}にする: ${text}`);
  return value;
};

/** スクリプトの入り口。投げた理由は、文だけを出して 1 で終える */
export const runMain = (main: (args: string[]) => Promise<void>): Promise<void> =>
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
