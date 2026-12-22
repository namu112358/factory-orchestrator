/**
 * 書けない状態から戻ったときの追いつきの判定（src/reconcile/core/catch-up.ts）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { nextThrottle } from "../../src/d1/core/throttle.ts";
import {
  appHookIsIngest,
  countFailedDeliveries,
  d1Recovery,
  deliveryFailureOf,
  findHookId,
  isIngestUrl,
  mergeMark,
  repositoryIdOf,
  throttleRecovery,
} from "../../src/reconcile/core/catch-up.ts";

const T = Date.UTC(2026, 11, 16, 9);
const NEXT_DAY = Date.UTC(2026, 11, 17, 0, 0, 1);
const iso = (t: number) => new Date(t).toISOString();

describe("D1 に書けない状態からの戻り", () => {
  it("書けない → 書ける、のときだけ印を返す（since は書けなくなった時刻）", () => {
    assert.deepEqual(d1Recovery({ failing: true, since: T - 5000 }, false, T), {
      cause: "d1",
      since: T - 5000,
      at: T,
    });
  });

  it("書けていた・まだ書けない・記録が無いときは印を返さない", () => {
    assert.equal(d1Recovery({ failing: false, since: T - 5000 }, false, T), null);
    assert.equal(d1Recovery({ failing: true, since: T - 5000 }, true, T), null);
    assert.equal(d1Recovery({ failing: false, since: T - 5000 }, true, T), null);
    assert.equal(d1Recovery(null, false, T), null);
  });
});

describe("書く量の絞りからの戻り", () => {
  const state = { day: "2026-12-16", since: T };

  it("絞っていたのが日替わりで解けたら、印を返す（since は絞りに入った時刻）", () => {
    const next = nextThrottle(state, {
      now: NEXT_DAY,
      written: 0,
      writtenLimit: 100,
      throttleRatio: 0.9,
    });
    assert.equal(next, null);
    assert.deepEqual(throttleRecovery(state, next, NEXT_DAY), {
      cause: "throttle",
      since: T,
      at: NEXT_DAY,
    });
  });

  it("絞り続けている・絞りに入った・絞っていなかったときは印を返さない", () => {
    assert.equal(throttleRecovery(state, state, T + 1), null);
    assert.equal(throttleRecovery(null, state, T), null);
    assert.equal(throttleRecovery(null, null, T), null);
  });
});

describe("印を重ねる", () => {
  it("印が無ければ、新しい印をそのまま使う", () => {
    const mark = { cause: "d1" as const, since: T, at: T + 10 };
    assert.deepEqual(mergeMark(null, mark), mark);
  });

  it("使う前の印があれば 1 つにまとめ、since は早い方・at は遅い方・理由は新しい方", () => {
    assert.deepEqual(
      mergeMark(
        { cause: "throttle", since: T, at: T + 10 },
        { cause: "d1", since: T + 20, at: T + 30 },
      ),
      { cause: "d1", since: T, at: T + 30 },
    );
  });
});

describe("受け口の Webhook を探す", () => {
  const hook = (id: number, url: string) => ({ id, config: { url } });

  it("config.url の道が /github で終わる Webhook の ID を返す（末尾の / は無視する）", () => {
    assert.deepEqual(
      findHookId([hook(1, "https://ci.example/hook"), hook(2, "https://worker.example/github/")]),
      { id: 2 },
    );
  });

  it("見つからない・2 つ以上ある・一覧でないときは読めない", () => {
    assert.deepEqual(findHookId([hook(1, "https://ci.example/hook")]), { failure: "not-found" });
    assert.deepEqual(findHookId([]), { failure: "not-found" });
    assert.deepEqual(findHookId({ message: "Not Found" }), { failure: "not-found" });
    assert.deepEqual(
      findHookId([hook(1, "https://a.example/github"), hook(2, "https://b.example/github")]),
      { failure: "ambiguous" },
    );
  });

  it("URL として読めない値・道の途中の /github は数えない", () => {
    assert.deepEqual(
      findHookId([
        hook(1, "not a url"),
        hook(2, "https://worker.example/github/extra"),
        { id: "3", config: { url: "https://worker.example/github" } },
      ]),
      { failure: "not-found" },
    );
  });
});

describe("落とした配達を数える", () => {
  const delivery = (at: number, status: number) => ({
    id: at,
    delivered_at: iso(at),
    status_code: status,
  });

  it("since 以降の 2xx でない配達を数え、since より前に出たら止める", () => {
    const page = [
      delivery(T + 3000, 200),
      delivery(T + 2000, 502),
      delivery(T + 1000, 0),
      delivery(T, 404),
      delivery(T - 1, 500),
      delivery(T - 2, 500),
    ];
    assert.deepEqual(countFailedDeliveries(page, T), { failed: 3, reachedSince: true });
  });

  it("since より前に出なければ、次のページを読む印（reachedSince: false）を返す", () => {
    const page = [delivery(T + 2000, 201), delivery(T + 1000, 503)];
    assert.deepEqual(countFailedDeliveries(page, T), { failed: 1, reachedSince: false });
  });

  it("形の合わない行は数えない。一覧でなければ数えずに止める", () => {
    const page = [{ id: 1, delivered_at: "x", status_code: 500 }, { id: 2 }];
    assert.deepEqual(countFailedDeliveries(page, T), { failed: 0, reachedSince: false });
    assert.deepEqual(countFailedDeliveries({ message: "x" }, T), {
      failed: 0,
      reachedSince: true,
    });
  });

  it("status_code が数でない配達は、失敗として数える", () => {
    const page = [{ id: 1, delivered_at: iso(T + 1), status_code: null }];
    assert.deepEqual(countFailedDeliveries(page, T), { failed: 1, reachedSince: false });
  });
});

describe("App の配達を、このリポジトリの分だけ数える", () => {
  const OWN = 4242;
  const delivery = (at: number, status: number, repositoryId?: number | null) => ({
    id: at,
    delivered_at: iso(at),
    status_code: status,
    ...(repositoryId === undefined ? {} : { repository_id: repositoryId }),
  });

  it("repository_id が同じ失敗だけを数える（ほかのリポジトリ・repository_id の無い行は数えない）", () => {
    const page = [
      delivery(T + 5000, 502, OWN),
      delivery(T + 4000, 502, 1),
      delivery(T + 3000, 502, null),
      delivery(T + 2000, 502),
      delivery(T + 1000, 200, OWN),
      delivery(T - 1, 500, OWN),
    ];
    assert.deepEqual(countFailedDeliveries(page, T, OWN), { failed: 1, reachedSince: true });
  });

  it("since に届いたかは、ほかのリポジトリの行でも見る", () => {
    const page = [delivery(T + 1000, 502, 1), delivery(T - 1, 502, 1)];
    assert.deepEqual(countFailedDeliveries(page, T, OWN), { failed: 0, reachedSince: true });
    assert.deepEqual(countFailedDeliveries([delivery(T + 1, 502, 1)], T, OWN), {
      failed: 0,
      reachedSince: false,
    });
  });
});

describe("受け口を指す URL", () => {
  it("道が /github で終わる URL だけを受け口と見る", () => {
    assert.equal(isIngestUrl("https://worker.example/github"), true);
    assert.equal(isIngestUrl("https://worker.example/github/"), true);
    assert.equal(isIngestUrl("https://worker.example/github/x"), false);
    assert.equal(isIngestUrl("/github"), false);
    assert.equal(isIngestUrl(null), false);
  });

  it("App の Webhook の設定（`GET /app/hook/config`）の url で決める", () => {
    assert.equal(appHookIsIngest({ url: "https://worker.example/github" }), true);
    assert.equal(appHookIsIngest({ url: "https://ci.example/hook" }), false);
    assert.equal(appHookIsIngest({ url: "" }), false);
    assert.equal(appHookIsIngest(null), false);
  });

  it("リポジトリの id を読む（形が合わなければ null）", () => {
    assert.equal(repositoryIdOf({ id: 4242, full_name: "owner/repo" }), 4242);
    assert.equal(repositoryIdOf({ id: "4242" }), null);
    assert.equal(repositoryIdOf(undefined), null);
  });
});

describe("読めなかった理由", () => {
  it("401・403・404 は権限が無い、ほかは API の失敗", () => {
    assert.equal(deliveryFailureOf(401), "forbidden");
    assert.equal(deliveryFailureOf(403), "forbidden");
    assert.equal(deliveryFailureOf(404), "forbidden");
    assert.equal(deliveryFailureOf(500), "api-error");
    assert.equal(deliveryFailureOf(429), "api-error");
  });
});
