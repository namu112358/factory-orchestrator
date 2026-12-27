/** Cloudflare の Worker の設定の答え（`result.bindings`）から、名前と種類だけを写したもの */
export type WorkerBinding = { name: string; type: string };

/**
 * Cloudflare の Worker の設定の答えを、名前と種類だけの配列に読む（値は捨てる）。
 * Worker がまだ無い（初めての配り）ときは、ワークフローが `[]` を渡す。形が違えば null
 */
export function bindingsOf(value: unknown): WorkerBinding[] | null {
  if (!Array.isArray(value)) return null;
  const out: WorkerBinding[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const { name, type } = item as { name?: unknown; type?: unknown };
    if (typeof name !== "string" || typeof type !== "string" || name.trim() === "") return null;
    out.push({ name, type });
  }
  return out;
}
