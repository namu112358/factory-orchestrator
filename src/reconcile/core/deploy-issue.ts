import {
  DEPLOY_ISSUE_MARKER,
  type DeployIssueRequest,
} from "../../github/core/deploy-issue-request.ts";
import { SOURCE_REPOSITORY } from "../../repository/core/source-repository.ts";
import { type DeployNotice, worsenedText } from "../../slack/core/deploy-notice.ts";

const SITE = `https://github.com/${SOURCE_REPOSITORY}`;

/** 前の版に戻した配布でも差分が空にならないように、点 3 つ（分かれた所から）でなく点 2 つで比べる */
function diffLine(sha: string | null, previousSha: string | null): string {
  if (sha === null || previousSha === null) {
    return "- 差分: commit が分からないので、リンクを出せません";
  }
  if (sha === previousSha) {
    return "- 差分: commit は同じです。設定や秘密の値だけを変えた配布です";
  }
  return `- 差分: ${SITE}/compare/${previousSha}..${sha}`;
}

/** 公開の Issue になるので、リポジトリの名前（配布元のほか）と Worker の URL は入れない */
export function deployIssueRequest(
  notice: DeployNotice,
  previousSha: string | null,
): DeployIssueRequest {
  const { sha } = notice;
  const body = [
    DEPLOY_ISSUE_MARKER,
    "",
    `Worker を配った後に、失敗が増えています（配った時刻 ${new Date(notice.deployedAt).toISOString()}）。`,
    "",
    "悪くなったもの:",
    "",
    ...notice.worsened.map((row) => `- ${worsenedText(row, notice.baselineDays)}`),
    "",
    "配った版:",
    "",
    `- 今の版の commit: ${sha ?? "分からない"}`,
    `- 前の版の commit: ${previousSha ?? "分からない"}`,
    diffLine(sha, previousSha),
    "",
    `GitHub や Claude の側の障害なら、戻さずに待ちます。配布のせいなら、[deploy.md の「戻す」](${SITE}/blob/main/docs/runbooks/deploy.md#戻す)の手順で人が戻します（自動では戻しません）。`,
    "",
    "この Issue は自動では閉じません。直したか、障害が収まったことを確かめたら、閉じてください。開いている間は、次の版で失敗が増えても、新しい Issue を作りません。",
  ].join("\n");
  const version = sha === null ? "" : `（${sha.slice(0, 7)}）`;
  return { kind: "deploy-issue", title: `fix: 配った後に失敗が増えている${version}`, body };
}
