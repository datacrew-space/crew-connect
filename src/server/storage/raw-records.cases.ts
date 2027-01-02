// Added for crew-connect. See NOTICE.md.
import type { RawRecords } from "./owner-keys.cases.ts";

/** Runs one statement with `?` placeholders. */
export type RawQuery = (sql: string, values: string[]) => Promise<Record<string, unknown>[]>;

/** `RawRecords` for the SQL backends. */
export function sqlRawRecords(query: RawQuery): RawRecords {
  const clause = (where: Record<string, string>) =>
    Object.keys(where)
      .map((column) => `${column} = ?`)
      .join(" and ");
  return {
    async read(table, column, where) {
      const [row] = await query(`select ${column} from ${table} where ${clause(where)}`, Object.values(where));
      return row?.[column] as string | undefined;
    },
    async write(table, column, where, value) {
      await query(`update ${table} set ${column} = ? where ${clause(where)}`, [value, ...Object.values(where)]);
    },
    async remove(table, where) {
      await query(`delete from ${table} where ${clause(where)}`, Object.values(where));
    },
  };
}
