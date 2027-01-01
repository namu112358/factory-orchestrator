import { initD1StatusTable, initD1WritesTable } from "../d1/d1-health.ts";
import { SQL_USAGE_TABLE, type SqlExec } from "../d1/sql-meter.ts";
import { initThrottleTable } from "../d1/throttle-gate.ts";
import { initAccountRestTables } from "../dispatch/account-rest-store.ts";
import {
  addClaimAuthColumn,
  addClaimCommentColumn,
  addClaimSessionColumn,
  initClaimsTable,
} from "../dispatch/claim-store.ts";
import { addFireColumns, initFirePortTables, initFiresTable } from "../dispatch/fire-store.ts";
import { addLabelColumns, initLabelsTable } from "../dispatch/label-store.ts";
import { addOwnerColumns, initOwnerTables } from "../dispatch/owner-store.ts";
import { addPullColumns, initPullTables } from "../github/pull-ledger.ts";
import { initReviewerPermissionsTable } from "../github/reviewer-permissions.ts";
import { initCatchUpTables } from "../reconcile/catch-up-store.ts";
import {
  addHumanEntryCommentColumn,
  addHumanEntryRemindColumns,
  initHumanEntriesTable,
} from "../slack/human-entries.ts";
import { initAxiomCountsTable } from "../telemetry/axiom-counts.ts";
import {
  addDropColumns,
  addOutboxColumns,
  initOutboxSideTables,
  initOutboxTable,
} from "./outbox.ts";
import { initRemakeTable } from "./remake-store.ts";

const FIRST_TABLES = `
      CREATE TABLE IF NOT EXISTS deliveries (
        delivery_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
      );
    `;

export function initDirectorSchema(sql: SqlExec): void {
  sql.exec(SQL_USAGE_TABLE);
  sql.exec(FIRST_TABLES);
  initOutboxTable(sql);
  initFiresTable(sql);
  initClaimsTable(sql);
  initLabelsTable(sql);
  initPullTables(sql);
  initHumanEntriesTable(sql);
  initAccountRestTables(sql);
  initOwnerTables(sql);
  addColumns(sql);
  initReviewerPermissionsTable(sql);
  initFirePortTables(sql);
  initD1StatusTable(sql);
  initThrottleTable(sql);
  initCatchUpTables(sql);
  initOutboxSideTables(sql);
  // outbox_drops は上で作るので、addColumns の中では足せない
  addDropColumns((table, column, type) => addColumn(sql, table, column, type));
  initD1WritesTable(sql);
  initAxiomCountsTable(sql);
  initRemakeTable(sql);
}

// 前からあるオーケストレーターの表に、列を足す（行は壊さない）
function addColumns(sql: SqlExec): void {
  const add = (table: string, column: string, type: string) => addColumn(sql, table, column, type);
  addFireColumns(add);
  addClaimSessionColumn(add);
  addHumanEntryRemindColumns(add);
  addClaimCommentColumn(add);
  addHumanEntryCommentColumn(add);
  addLabelColumns(add);
  addOutboxColumns(sql, add);
  addPullColumns(add);
  addClaimAuthColumn(add);
  addOwnerColumns(add);
}

function addColumn(sql: SqlExec, table: string, column: string, type: string): void {
  const columns = sql.exec(`SELECT * FROM ${table} LIMIT 0`).columnNames;
  if (!columns.includes(column)) {
    sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
