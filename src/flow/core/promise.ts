/**
 * 同期の中身を、async と同じく Promise で返す（中で投げたら reject）。
 * Promise を返す口の型を満たす実装（オーケストレーターの RPC の口など）が使う。呼ぶ側は例外を reject で受け、meterMethods は Promise が終わるまで合図を閉じない
 */
export function promiseOf<T>(run: () => T | PromiseLike<T>): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(error);
  }
}
