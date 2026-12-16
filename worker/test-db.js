// In-memory D1 stand-in for node:test, backed by node:sqlite.
// It mirrors the parts of the D1 Worker API the bridge uses: prepare().bind(),
// first/all/run/raw, batch() as one transaction and D1's 100 bound parameter limit.
// Extra test-only members: `failing` makes every call reject like a D1 outage,
// `stats` counts queries (a batch counts once, as on D1) and rows changed.
import { DatabaseSync } from 'node:sqlite';

const MAX_PARAMETERS = 100;

function d1Error(message) {
  return new Error('D1_ERROR: ' + message);
}

// D1 stores booleans as 0/1 and rejects undefined (and anything else it cannot map).
function convertValues(values) {
  if (values.length > MAX_PARAMETERS) throw d1Error('too many SQL variables');
  return values.map(value => {
    const type = typeof value;
    if (value === null || type === 'string' || type === 'number') return value;
    if (type === 'boolean') return value ? 1 : 0;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError('D1_TYPE_ERROR: Type \'' + type + '\' not supported for value \'' + value + '\'');
  });
}

function result(rows, changes) {
  return { success: true, results: rows, meta: { changes, rows_written: changes } };
}

export function createTestDB() {
  const sqlite = new DatabaseSync(':memory:');
  const stats = { queries: 0, statements: 0, changes: 0 };
  let db;

  function guard() {
    if (db.failing) throw d1Error('simulated storage failure');
  }

  // Runs one bound statement synchronously; D1 reports syntax errors at execution, not at prepare().
  function execute(sql, bound) {
    const values = convertValues(bound);
    let statement;
    try {
      statement = sqlite.prepare(sql);
    } catch (error) {
      throw d1Error(error.message);
    }
    stats.statements += 1;
    try {
      if (statement.columns().length === 0) {
        const { changes } = statement.run(...values);
        stats.changes += Number(changes);
        return result([], Number(changes));
      }
      const before = sqlite.prepare('SELECT total_changes() AS n').get().n;
      const rows = statement.all(...values).map(row => ({ ...row }));
      const changes = sqlite.prepare('SELECT total_changes() AS n').get().n - before;
      stats.changes += changes;
      return result(rows, changes);
    } catch (error) {
      throw d1Error(error.message);
    }
  }

  class Statement {
    constructor(sql, values = []) {
      this.sql = sql;
      this.values = values;
    }

    bind(...values) {
      return new Statement(this.sql, values);
    }

    async all() {
      guard();
      stats.queries += 1;
      return execute(this.sql, this.values);
    }

    async run() {
      return this.all();
    }

    async first(column) {
      const row = (await this.all()).results[0];
      if (row === undefined) return null;
      if (column === undefined) return row;
      if (!(column in row)) throw d1Error('no such column: ' + column);
      return row[column];
    }

    async raw(options = {}) {
      const rows = (await this.all()).results;
      const values = rows.map(row => Object.values(row));
      if (options.columnNames) values.unshift(rows.length ? Object.keys(rows[0]) : []);
      return values;
    }
  }

  db = {
    failing: false,
    stats,
    prepare(sql) {
      return new Statement(sql);
    },
    async batch(statements) {
      guard();
      stats.queries += 1;
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(statement => execute(statement.sql, statement.values));
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    async exec(sql) {
      guard();
      stats.queries += 1;
      try {
        sqlite.exec(sql);
      } catch (error) {
        throw d1Error(error.message);
      }
      return { count: sql.split(';').filter(part => part.trim()).length, duration: 0 };
    },
    close() {
      sqlite.close();
    },
  };
  return db;
}
