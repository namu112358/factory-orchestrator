/**
 * キューの名前から、どの受け手に回すかを決める（docs/design/repositories.md）。リポジトリごとに分けて配るので、キューの名前は
 * リポジトリごとに違う（Cloudflare のアカウントの中で名前は 1 つ）。名前の終わりで見分ける。1 つめのリポジトリの今の名前
 * （routines-metrics-fire など）も、この形に合う。
 */
export type QueueKind = "fire" | "github-sync" | "slack" | "axiom";

const SUFFIXES: readonly [string, QueueKind][] = [
  ["-github-sync", "github-sync"],
  ["-fire", "fire"],
  ["-slack", "slack"],
  // docs/runbooks/axiom.md
  ["-axiom", "axiom"],
];

/** 新しいリポジトリのキューを作る道具（scripts/provision-repository.ts）が、ここから名前を作る（写さない） */
export const QUEUE_SUFFIXES: readonly string[] = SUFFIXES.map(([suffix]) => suffix);

export function queueKind(name: string): QueueKind | null {
  for (const [suffix, kind] of SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) return kind;
  }
  return null;
}
