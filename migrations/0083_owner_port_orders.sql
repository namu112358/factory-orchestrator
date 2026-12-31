-- 起動用 API の使い方を、人が自分の分だけ選んだもの（docs/design/routines.md の「自分の分だけ選ぶ」）。
-- 書くのは管理画面の Worker、読むのは本体の Worker。行が無い人は、リポジトリの使い方（台帳の settings の FIRE_PORT_ORDER）で動く。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker はリポジトリの使い方で動く。
CREATE TABLE IF NOT EXISTS owner_port_orders (
  repository TEXT NOT NULL,    -- 小文字
  login TEXT NOT NULL,         -- 小文字
  port_order TEXT NOT NULL,    -- src/dispatch/core/owner-port-orders.ts の OWN_PORT_ORDERS
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repository, login)
);
