/**
 * 人と進めるセッションの作業の種類。名前は管理画面、意味は scripts/session-work.ts の使い方に出す。
 * スクリプトは依存を入れる前の clone でも動かすので、このファイルは何も import しない
 */
export const WORK_KINDS = {
  survey: { name: "調査", meaning: "調べて答える・原因を探す" },
  design: { name: "設計", meaning: "案を比べて決める・見本を作る" },
  build: { name: "実装", meaning: "新しい振る舞いを作る" },
  fix: { name: "直し", meaning: "不具合・指摘を直す" },
  upkeep: { name: "手入れ", meaning: "文書・テスト・設定・整理" },
  talk: { name: "相談", meaning: "作る物の無いやりとり" },
} as const;

export type WorkKind = keyof typeof WORK_KINDS;

export const isWorkKind = (kind: string): kind is WorkKind => Object.hasOwn(WORK_KINDS, kind);
