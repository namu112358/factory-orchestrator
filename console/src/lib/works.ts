import type { Slot } from "./api.ts";

/** 同時に進める数を分けて数える仕事の、画面での名前（「動かし方と枠」とホームで同じものを出す） */
export const WORKS = [
  {
    kind: "implement",
    title: "実装",
    note: "コードを書いている間と、PR の検査とレビューを待つ間",
  },
  {
    kind: "refine-scope",
    title: "リファインメント（自動で進められる Issue）",
    note: "危険度も手間も軽いと見立てた Issue",
  },
  {
    kind: "refine-priority",
    title: "リファインメント（人の判断が要る Issue）",
    note: "危険度か手間が重い Issue と、見立てがまだの Issue",
  },
] as const satisfies readonly { kind: Slot; title: string; note: string }[];
export type Work = (typeof WORKS)[number];
