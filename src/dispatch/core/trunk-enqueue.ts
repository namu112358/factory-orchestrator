import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { read, text } from "../../github/core/schema.ts";

const markerOf = (sha: string): string => `<!-- factory:trunk-auto-merge ${sha} -->`;

/** Trunk は、合図の後ろに文があっても受ける（試しのリポジトリで確かめた） */
export const enqueueComment = (sha: string): string =>
  `/trunk merge\n\nマージの決まりと \`auto_merge_conditions\` を満たしたので、Trunk Auto Merge が列に入れました。\n\n${markerOf(sha)}`;

const commentShape = record({
  body: text,
  performed_via_github_app: v.nullable(record({ id: v.number() })),
});

/**
 * この頭の commit で、もう頼んだか。人が列から外した・列のテストで落ちた PR を、同じ commit のまま入れ直さないため。
 * ほかの人が印を書いて止められないように、この App のコメントだけを数える
 */
export const alreadyAsked = (
  comments: readonly unknown[],
  appId: string | undefined,
  sha: string,
): boolean =>
  comments.some((json) => {
    const comment = read(commentShape, json);
    const mine = String(comment?.performed_via_github_app?.id) === appId;
    return mine && comment?.body?.includes(markerOf(sha)) === true;
  });
