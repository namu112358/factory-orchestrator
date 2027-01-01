/** Mergify の列が、試すために作るブランチの名前の頭 */
const MERGIFY_QUEUE = "mergify/merge-queue/";

/** 列のツールが、まとめて試すために作って閉じる PR。元の PR が決まりを通っているので決まりを当てず、人が進めるものでもない */
const QUEUE_PULLS = [
  { author: "trunk-io[bot]", head: "trunk-merge/" },
  { author: "mergify[bot]", head: MERGIFY_QUEUE },
];

/** 呼ぶ側で、このリポジトリのブランチから出た PR かも確かめる（fork のブランチの名前は、だれでも付けられる） */
export const isQueueHead = (author: string | null, head: string | null): boolean =>
  QUEUE_PULLS.some((q) => author === q.author && head?.startsWith(q.head) === true);

/** 作者の分からない出来事（チェック・commit status）を、ブランチの名前だけで見分ける。作者が分かるなら isQueueHead を使う */
export const isMergifyQueueBranch = (branch: string): boolean => branch.startsWith(MERGIFY_QUEUE);
