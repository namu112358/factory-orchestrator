/**
 * キューの受け手が、受けたキューの名前から、どの受け手に回すかを決める（Issue #135。docs/repositories.md）。
 * リポジトリごとに分けて配るので、キューの名前はリポジトリごとに違う（Cloudflare のアカウントの中で名前は 1 つ）。
 * 名前の終わり（-fire・-github-sync・-slack・-axiom）で見分ける。1 つめのリポジトリの今の名前（routines-metrics-fire など）も、この形に合う。
 */
export type QueueKind = "fire" | "github-sync" | "slack" | "axiom";

const SUFFIXES: readonly [string, QueueKind][] = [
  ["-github-sync", "github-sync"],
  ["-fire", "fire"],
  ["-slack", "slack"],
  // OTel の細かい記録を Axiom へ流す（Issue #320。docs/axiom.md）
  ["-axiom", "axiom"],
];

/**
 * キューの名前の終わりの一覧（-github-sync・-fire・-slack・-axiom）。新しいリポジトリのキューを作る道具
 * （scripts/provision-repository.ts。Issue #349）が、ここから名前を作る（写さない）
 */
export const QUEUE_SUFFIXES: readonly string[] = SUFFIXES.map(([suffix]) => suffix);

/** キューの名前の受け手の種類。どれにも合わなければ null（知らないキュー） */
export function queueKind(name: string): QueueKind | null {
  for (const [suffix, kind] of SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) return kind;
  }
  return null;
}
