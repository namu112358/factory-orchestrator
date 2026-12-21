import { RequestError } from "@octokit/request-error";

import { isPaused } from "../director/contract.ts";
import { LABEL_SPECS } from "../flow/core/labels.ts";
import type { GithubClient } from "../github/client.ts";
import { DEFAULT_RETRY_AFTER_SECONDS } from "./core/dispatch.ts";
import { MAX_SETUP_ATTEMPTS, missingLabels } from "./core/label-setup.ts";
import type { Deps } from "./deps.ts";
import { writeClient, writeTokenFor } from "./github-call.ts";
import { REPOSITORY } from "./write.ts";

type Repo = { owner: string; repo: string };

async function createLabels(client: GithubClient, repo: Repo): Promise<number> {
  const existing = await client.paginate("GET /repos/{owner}/{repo}/labels", {
    ...repo,
    per_page: 100,
  });
  const missing = missingLabels(
    LABEL_SPECS,
    existing.map((label) => label.name),
  );
  for (const spec of missing) {
    try {
      await client.request("POST /repos/{owner}/{repo}/labels", { ...repo, ...spec });
    } catch (error) {
      // 読んだ後に、同じ名前のラベルが作られた
      if (!(error instanceof RequestError && error.status === 422)) throw error;
    }
  }
  return missing.length;
}

/**
 * App を入れて台帳に足したリポジトリに、流れのラベル（src/flow/core/flow.json）のうち無いものを作る。
 * 影でも作る（App を入れたことが、ラベルを作る承諾。ラベルが無いと、人が合図を付けられない）。止め札のときは作らない。
 * 失敗は遅らせて受け直し、続けば、あきらめて記録に出す（ラベルは、人がスクリプトでも作れる）
 */
export async function handleLabelSetup(
  message: Message<unknown>,
  env: Env,
  d: Deps,
): Promise<void> {
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (isPaused(env.DIRECTOR_MODE) || !REPOSITORY.test(repository)) {
    console.warn("止め札か、リポジトリが決まらないので、ラベルを作りません", repository);
    message.ack();
    return;
  }
  try {
    const token = await writeTokenFor(env, d, "issue");
    if (!token) throw new Error("GitHub に書くトークンがありません");
    const { client, repo } = writeClient(env, token, d);
    const made = await createLabels(client, repo);
    console.log("流れのラベルを作りました", repository, made);
    message.ack();
  } catch (error) {
    if (message.attempts >= MAX_SETUP_ATTEMPTS) {
      console.error("流れのラベルを作るのをあきらめました", repository, error);
      message.ack();
      return;
    }
    console.error("流れのラベルを作れませんでした。受け直します", repository, error);
    message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS * message.attempts });
  }
}
