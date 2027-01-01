/** 応答の meta.size_after。無い・大きさと読めないときは null */
export const parseD1Size = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
