import * as v from "valibot";

/** v.object は配列も受けるので、配列を先に断る（外から来る値の検査は、配列を object として読まない） */
export const record = <const E extends v.ObjectEntries>(entries: E) =>
  v.pipe(
    v.unknown(),
    v.check((x) => !Array.isArray(x)),
    v.object(entries),
  );

export const intAtLeast = (min: number) => v.pipe(v.number(), v.safeInteger(), v.minValue(min));

export const positiveInt = intAtLeast(1);

export const finiteNumber = v.pipe(v.number(), v.finite());

export const nonEmptyText = (max = Infinity) =>
  v.pipe(v.string(), v.minLength(1), v.maxLength(max));

/** 10 進の整数の文字列（先頭の 0 は 0 そのものだけ）を数にし、範囲で確かめる */
export const decimalInt = (min: number, max: number) =>
  v.pipe(
    v.string(),
    v.regex(/^(?:0|[1-9][0-9]*)$/u),
    v.transform(Number),
    v.minValue(min),
    v.maxValue(max),
  );

/** Number で読める正の数の文字列（`1e3`・`0.5` も受ける） */
export const positiveNumberText = v.pipe(v.string(), v.transform(Number), v.finite(), v.gtValue(0));

/**
 * 環境変数の 1 つの値。前後の空白を除いて空・無しなら undefined（既定を使う）、スキーマに合わなければ null（既定を使い、
 * 呼び手が理由を残す）。1 つの値の誤りで、ほかの値を既定に戻さないよう、値ごとに読む
 */
export function envValue<T>(
  schema: v.GenericSchema<string, T>,
  raw: string | undefined,
): T | null | undefined {
  const text = (raw ?? "").trim();
  if (text === "") return undefined;
  const result = v.safeParse(schema, text);
  return result.success ? result.output : null;
}
