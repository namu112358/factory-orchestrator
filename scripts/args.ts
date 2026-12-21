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
