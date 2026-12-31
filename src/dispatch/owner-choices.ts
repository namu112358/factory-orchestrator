export type ChoiceEnv = { DB: D1Database; GITHUB_REPOSITORY?: string };

const missingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

type Choices<T> = {
  /** 重ねる環境変数の名前 */
  name: string;
  /** 記録に出す、選んだものの呼び名 */
  what: string;
  /** repository は小文字 */
  read: (db: D1Database, repository: string) => Promise<T[]>;
};

export const choicesIn = <T>(env: object, { name }: Pick<Choices<T>, "name">): readonly T[] =>
  ((env as Record<string, unknown>)[name] as readonly T[] | undefined) ?? [];

/**
 * 人が自分の分だけ選んだものを重ねる。選んだ人がいなければ、渡した env そのもの。表がまだ無ければ、だれも選んでいないのと同じ。
 * D1 が答えないときは、前に読めたもののまま動く（一時の失敗で、選んだものを戻さない）
 */
export async function carryChoices<E extends ChoiceEnv, T>(
  env: E,
  previous: object | null,
  choices: Choices<T>,
): Promise<E> {
  const { name, what, read } = choices;
  const repository = (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase();
  let chosen: readonly T[] = [];
  try {
    if (repository !== "") chosen = await read(env.DB, repository);
  } catch (error) {
    if (!missingTable(error)) {
      console.error("人が選んだものを読めないので、前に読めたもののまま動きます", what, error);
      chosen = choicesIn(previous ?? {}, choices);
    }
  }
  return chosen.length === 0 ? env : { ...env, [name]: chosen };
}
