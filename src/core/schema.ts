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
