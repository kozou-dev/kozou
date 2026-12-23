import type { SchemaContext } from '@kozou/core';
import {
  listViewsInputSchema,
  type ListViewsInput,
  type ListViewsNamesInput,
  type ListViewsNamesOutput,
  type ListViewsOutput,
} from '../schemas/list_views.js';
import { parseDetail, type ListDetail } from './detail.js';

// The signature for the full list comes last: it is the one that
// `ReturnType<typeof listViews>` and `listViews.call(...)` read.
export function listViews(input: ListViewsNamesInput, ctx: SchemaContext): ListViewsNamesOutput;
export function listViews(
  input: ListViewsInput & { detail?: 'full' },
  ctx: SchemaContext,
): ListViewsOutput;
export function listViews(
  input: ListViewsInput & { detail?: ListDetail },
  ctx: SchemaContext,
): ListViewsOutput | ListViewsNamesOutput {
  const parsed = listViewsInputSchema.parse(input);
  const detail = parseDetail('list_views', input.detail);
  const schema = parsed.schema ?? 'public';
  // See list_tables: `sourceSchemas` is the configured source set and
  // `outOfScope` true means the requested schema is not in it, so an empty
  // `views` reads as "not looking there" rather than "nothing here".
  const sourceSchemas = ctx.meta.sourceSchemas;
  const scope = { sourceSchemas, outOfScope: !sourceSchemas.includes(schema) };
  const views = ctx.views.filter((v) => v.schema === schema);
  if (detail === 'names') {
    return { ...scope, views: views.map((v) => ({ qualifiedName: v.qualifiedName })) };
  }
  return {
    ...scope,
    views: views.map((v) => ({
      qualifiedName: v.qualifiedName,
      label: v.label,
      purpose: v.purpose,
    })),
  };
}
