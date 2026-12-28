/** 列のツールが、まとめて試すために作って閉じる PR。元の PR が決まりを通っているので決まりを当てず、人が進めるものでもない */
const QUEUE_PULLS = [
  { author: "trunk-io[bot]", head: "trunk-merge/" },
  { author: "mergify[bot]", head: "mergify/merge-queue/" },
];

/** 呼ぶ側で、このリポジトリのブランチから出た PR かも確かめる（fork のブランチの名前は、だれでも付けられる） */
export const isQueueHead = (author: string | null, head: string | null): boolean =>
  QUEUE_PULLS.some((q) => author === q.author && head?.startsWith(q.head) === true);
