import { CONSULT_GUIDE } from "../flow/guides.ts";
import { directorOf, scopeFor } from "../repository/scope.ts";
/**
 * Slack の「相談の文を出す」のボタン（docs/runbooks/slack.md）。受け口で押した人と古さを確かめ、貼る文を押した人にだけ見せる。
 * GitHub・D1 には書かず、キューにも積まない（何度押しても同じ文が出るだけ）
 */
import { ephemeral, type Refusal, REFUSAL_TEXT } from "./core/slack-action.ts";
import {
  CONSULT_NO_REPOSITORY_TEXT,
  consultPress,
  type ConsultPress,
  consultText,
} from "./core/slack-consult.ts";
import {
  EDGE_TIMEOUT_MS,
  refusalOf,
  REPOSITORY,
  type SlackActionDeps,
  type SlackActionEnv,
  tellPresser,
} from "./slack-edge.ts";

/** 人の番を出た後の押しは left。オーケストレーターに聞けなければ、貼る文を出さない側に倒す */
async function staleness(
  press: ConsultPress,
  env: SlackActionEnv,
  d: SlackActionDeps,
): Promise<Refusal | null> {
  try {
    const director = d.director ?? directorOf(env);
    return (await director.isHumanEntry(press.value.issue, press.value.entry)) ? null : "left";
  } catch (error) {
    console.warn(
      "相談の押しで、オーケストレーターに人の番を聞けませんでした",
      press.value.issue,
      error,
    );
    return "unverified";
  }
}

async function reply(d: SlackActionDeps, press: ConsultPress, text: string): Promise<Response> {
  await tellPresser(d, press.responseUrl, text, EDGE_TIMEOUT_MS);
  return Response.json(ephemeral(text));
}

/** 「相談の文を出す」の押しを受ける。この押しでなければ null（呼び手がほかの押しを読む） */
export async function handleConsultPayload(
  payload: string | null,
  worker: SlackActionEnv,
  d: SlackActionDeps,
): Promise<Response | null> {
  const press = consultPress(payload);
  if (press === null) return null;
  const scoped = await scopeOfPress(press, worker);
  if (scoped === null) return reply(d, press, REFUSAL_TEXT.unverified);
  return answer(press, scoped, d);
}

/** 押しに載ったリポジトリの環境変数。台帳から外れた・台帳を読めないときは null（確かめられないので、貼る文を出さない） */
async function scopeOfPress(
  press: ConsultPress,
  env: SlackActionEnv,
): Promise<SlackActionEnv | null> {
  const { repository } = press.value;
  if (repository === undefined) return env;
  return await scopeFor({ ...env, GITHUB_REPOSITORY: env.GITHUB_REPOSITORY ?? "" }, repository);
}

async function answer(
  press: ConsultPress,
  env: SlackActionEnv,
  d: SlackActionDeps,
): Promise<Response> {
  // 押した人の確かめも GITHUB_REPOSITORY で GitHub を読むので、無ければ先に知らせる（「確かめられなかった」と紛らわしくしない）
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!REPOSITORY.test(repository)) return reply(d, press, CONSULT_NO_REPOSITORY_TEXT);
  const refusal =
    (await refusalOf(env, { user: press.user, issue: press.value.issue }, d)) ??
    (await staleness(press, env, d));
  if (refusal !== null) return reply(d, press, REFUSAL_TEXT[refusal]);
  return reply(d, press, consultText(repository, press.value.issue, CONSULT_GUIDE));
}
