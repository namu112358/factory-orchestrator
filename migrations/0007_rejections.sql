-- 受け口が断ったリクエストの数（Issue #19）。
--
-- 鍵の不一致（401）や、OTLP の記録が届かない原因（本文の種類・圧縮・大きさ）を、記録から見分けるため。
-- 1 件ずつではなく、同じ「分・口・メソッド・状態・理由・鍵の種類」を 1 行にまとめて数える（大量に断っても D1 を埋めない）。
-- ヘッダの値・鍵・本文・クエリ・IP アドレス・User-Agent は残さない。鍵は「どこで来たか（無かったか）」の種類だけを残す。
-- 時刻は UNIX 時刻のミリ秒（src/core/ の時刻とそろえる）。決め方は src/core/rejection.ts。
CREATE TABLE rejected_requests (
  minute INTEGER NOT NULL,           -- 断った時刻を 1 分の始まりに丸めたもの
  port TEXT NOT NULL CHECK (port IN (
    'github', 'signal', 'claim', 'done', 'state', 'otlp-logs', 'otlp-metrics', 'other'
  )),                                -- 口（パスを決まった口の名前に丸める。知らないパスは other）
  method TEXT NOT NULL CHECK (method IN (
    'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'OTHER'
  )),                                -- メソッド（知らないものは OTHER）
  status INTEGER NOT NULL,           -- 返した状態（400〜499）
  reason TEXT NOT NULL,              -- 理由の短い語（no-key・bad-key・bad-signature・bad-body・too-large など。src/core/rejection.ts）
  key_kind TEXT NOT NULL CHECK (key_kind IN (
    'header', 'bearer', 'authorization-other', 'signature', 'none'
  )),                                -- 鍵の来方。header: 口の専用のヘッダ・bearer: Authorization: Bearer
                                     -- authorization-other: Bearer 以外の Authorization・signature: GitHub の署名のヘッダ・none: 無し
  count INTEGER NOT NULL,            -- その分に断った回数
  first_at INTEGER NOT NULL,         -- その分の最初に断った時刻
  last_at INTEGER NOT NULL,          -- その分の最後に断った時刻
  PRIMARY KEY (minute, port, method, status, reason, key_kind)
);

CREATE INDEX rejected_requests_port ON rejected_requests (port, status, reason, minute);
