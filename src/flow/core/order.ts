/**
 * 文字列を UTF-16 の符号単位で比べる（比較関数を渡さない sort と同じ順）。
 * localeCompare は実行環境（Worker・Node）の ICU とロケールで順が変わりうるので、
 * 保存する鍵や表の順のように、毎回同じ順でないと困るところはこちらを使う。
 */
export function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
