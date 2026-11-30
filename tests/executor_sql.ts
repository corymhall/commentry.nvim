import { DatabaseSync } from "node:sqlite";
import type { Sql } from "apps";

export function database(filename = ":memory:") {
  const db = new DatabaseSync(filename);
  const sql = {
    exec(query: string, ...args: (string | number | null)[]) {
      const statement = db.prepare(query);
      // Executor accepts a complete migration script as one SQL call.
      const script =
        args.length === 0 &&
        query.slice(statement.sourceSQL.length).trim() !== "";
      const rows = script ? (db.exec(query), []) : statement.all(...args);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error("Expected one row");
          return rows[0];
        },
        columnNames: statement.columns().map((c) => c.name),
        rowsRead: rows.length,
        rowsWritten: db.prepare("SELECT changes() AS n").get()!.n,
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
    transaction(work: (tx: unknown) => unknown) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work(sql);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as Sql;
  return {
    sql,
    storage: {
      sql: { exec: sql.exec.bind(sql) },
      transactionSync: sql.transaction.bind(sql),
    },
    close: () => db.close(),
  };
}
