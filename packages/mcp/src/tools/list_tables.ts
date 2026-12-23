import type { SchemaContext } from '@kozou/core';
import {
  listTablesInputSchema,
  type ListTablesInput,
  type ListTablesNamesInput,
  type ListTablesNamesOutput,
  type ListTablesOutput,
} from '../schemas/list_tables.js';
import { parseDetail, type ListDetail } from './detail.js';

// The signature for the full list comes last: it is the one that
// `ReturnType<typeof listTables>` and `listTables.call(...)` read.
export function listTables(input: ListTablesNamesInput, ctx: SchemaContext): ListTablesNamesOutput;
export function listTables(
  input: ListTablesInput & { detail?: 'full' },
  ctx: SchemaContext,
): ListTablesOutput;
export function listTables(
  input: ListTablesInput & { detail?: ListDetail },
  ctx: SchemaContext,
): ListTablesOutput | ListTablesNamesOutput {
  const parsed = listTablesInputSchema.parse(input);
  const detail = parseDetail('list_tables', input.detail);
  const schema = parsed.schema ?? 'public';
  // `sourceSchemas` is the configured source schema set (what introspection was
  // pointed at). `outOfScope` true => the requested schema is not in that set,
  // so an empty `tables` means "not looking there" rather than "nothing here".
  // (A schema configured but absent from the database is still reported in the
  // set — introspection warns and skips it — so it reads as in-scope-empty.)
  const sourceSchemas = ctx.meta.sourceSchemas;
  const scope = { sourceSchemas, outOfScope: !sourceSchemas.includes(schema) };
  const tables = ctx.tables.filter((t) => t.schema === schema);
  if (detail === 'names') {
    return { ...scope, tables: tables.map((t) => ({ qualifiedName: t.qualifiedName })) };
  }
  return {
    ...scope,
    tables: tables.map((t) => ({
      qualifiedName: t.qualifiedName,
      label: t.label,
      description: t.description,
      // Planner estimate threaded through introspect ->
      // RawTable.rowCountEstimate. `null` when PostgreSQL has not
      // analyzed the table yet.
      rowCountEstimate: t.rawTable.rowCountEstimate,
    })),
  };
}
