-- OpenTelemetry（OTLP/HTTP の JSON。POST /otlp/v1/logs・POST /otlp/v1/metrics）で受けた記録。
-- プロンプトの本文・道具の入力・API の本文は残さない（属性は src/core/otlp.ts で許した名前だけを残す）。
-- 時刻はすべて UNIX 時刻のミリ秒（src/core/ の時刻とそろえる）。

-- イベント（logs の記録）。1 つの記録に 1 行。同じ記録を 2 回受けても 1 行
CREATE TABLE otel_events (
  id TEXT PRIMARY KEY,               -- <セッションの ID>:<event.sequence>:<名前>。どちらか無ければ 'h:' と残す項目の SHA-256
  name TEXT NOT NULL,                -- イベントの名前（claude_code.tool_result など。分からなければ '(unknown)'）
  at INTEGER NOT NULL,               -- 記録の時刻（timeUnixNano。無ければ observedTimeUnixNano・event.timestamp・受けた時刻）
  session_id TEXT,                   -- session.id
  ccr_session_id TEXT,               -- ccr.session.id（クラウドのセッション）
  prompt_id TEXT,                    -- prompt.id
  sequence INTEGER,                  -- event.sequence
  issue INTEGER,                     -- resource の factory.issue
  round INTEGER,                     -- resource の factory.round
  tool_name TEXT,                    -- 道具の名前
  success INTEGER CHECK (success IN (0, 1)), -- tool_result の success
  duration_ms REAL,                  -- 所要時間
  error_type TEXT,                   -- 失敗の種類（文は残さない）
  decision TEXT,                     -- tool_decision の decision・tool_result の decision_type
  decision_source TEXT,              -- tool_decision の source・tool_result の decision_source
  permission_mode TEXT,              -- 許可のモード
  status_code INTEGER,               -- api_error の状態の番号
  model TEXT,                        -- モデルの名前
  cost_usd REAL,                     -- api_request の費用（米ドル）
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  attributes TEXT NOT NULL,          -- 許した記録の属性の JSON（名前 → 値）
  attribute_keys TEXT NOT NULL,      -- 受けた記録の属性の名前の JSON の配列（値は残さない。知らない形を調べるため）
  resource TEXT NOT NULL,            -- 許した resource の属性の JSON
  resource_keys TEXT NOT NULL,       -- 受けた resource の属性の名前の JSON の配列
  received_at INTEGER NOT NULL       -- 受けた時刻
);

CREATE INDEX otel_events_issue ON otel_events (issue, round, at);
CREATE INDEX otel_events_session ON otel_events (session_id, at);
CREATE INDEX otel_events_name ON otel_events (name, at);

-- メトリクスの点。粗く残す（ヒストグラムなどは合計と件数だけ）。同じ点を 2 回受けても 1 行
CREATE TABLE otel_metrics (
  id TEXT PRIMARY KEY,               -- 残す項目の SHA-256
  name TEXT NOT NULL,                -- claude_code.token.usage など
  unit TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('sum', 'gauge', 'histogram', 'exponentialHistogram', 'summary', 'unknown')),
  temporality INTEGER,               -- 1: 差分（delta）・2: 累積（cumulative）
  value REAL,                        -- sum・gauge は値、ほかは合計
  count REAL,                        -- histogram・summary の件数
  start_at INTEGER,
  at INTEGER NOT NULL,
  session_id TEXT,
  issue INTEGER,
  round INTEGER,
  attributes TEXT NOT NULL,          -- 許した点の属性の JSON
  attribute_keys TEXT NOT NULL,      -- 受けた点の属性の名前の JSON の配列
  resource TEXT NOT NULL,            -- 許した resource の属性の JSON
  received_at INTEGER NOT NULL
);

CREATE INDEX otel_metrics_name ON otel_metrics (name, at);
CREATE INDEX otel_metrics_issue ON otel_metrics (issue, round, at);
