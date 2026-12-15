-- OpenTelemetry のトレース（OTLP/HTTP の JSON。POST /otlp/v1/traces）で受けたスパン（Issue #47）。
-- プロンプトの本文・道具の入力・コマンド・ファイルの道・道具の出力は残さない（属性は src/core/otlp.ts の SPAN_ATTRIBUTES で許した名前だけを残す）。
-- 時刻はすべて UNIX 時刻のミリ秒（src/core/ の時刻とそろえる）。

-- スパン。1 つのスパンに 1 行。同じスパンを 2 回受けても 1 行
CREATE TABLE otel_spans (
  id TEXT PRIMARY KEY,               -- <トレースの ID>:<スパンの ID>。どちらかの形が合わなければ 'h:' と残す項目の SHA-256
  trace_id TEXT,                     -- traceId（16 進の 32 文字。形が合わなければ NULL）
  span_id TEXT,                      -- spanId（16 進の 16 文字。形が合わなければ NULL）
  parent_span_id TEXT,               -- parentSpanId（親が無い・形が合わなければ NULL）
  name TEXT NOT NULL,                -- スパンの名前（claude_code.interaction など。分からなければ '(unknown)'）
  start_at INTEGER NOT NULL,         -- 始まりの時刻（startTimeUnixNano。無ければ受けた時刻）
  end_at INTEGER,                    -- 終わりの時刻（endTimeUnixNano）
  duration_ms REAL,                  -- 終わり − 始まり（時刻が無ければ属性の duration_ms）
  status TEXT NOT NULL CHECK (status IN ('unset', 'ok', 'error')), -- Status.code（メッセージは残さない）
  session_id TEXT,                   -- session.id（スパンの属性、無ければ resource）
  ccr_session_id TEXT,               -- ccr.session.id（クラウドのセッション）
  issue INTEGER,                     -- resource の factory.issue
  round INTEGER,                     -- resource の factory.round
  tool_name TEXT,                    -- 道具の名前
  model TEXT,                        -- モデルの名前
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  success INTEGER CHECK (success IN (0, 1)), -- 属性の success
  event_names TEXT NOT NULL,         -- スパンの events の名前の JSON の配列（events の属性は値も名前も残さない）
  attributes TEXT NOT NULL,          -- 許したスパンの属性の JSON（名前 → 値）
  attribute_keys TEXT NOT NULL,      -- 受けたスパンの属性の名前の JSON の配列（値は残さない）
  resource TEXT NOT NULL,            -- 許した resource の属性の JSON
  resource_keys TEXT NOT NULL,       -- 受けた resource の属性の名前の JSON の配列
  received_at INTEGER NOT NULL       -- 受けた時刻
);

CREATE INDEX otel_spans_session ON otel_spans (session_id, start_at);
CREATE INDEX otel_spans_issue ON otel_spans (issue, round, start_at);
CREATE INDEX otel_spans_trace ON otel_spans (trace_id, start_at);
CREATE INDEX otel_spans_name ON otel_spans (name, start_at);
