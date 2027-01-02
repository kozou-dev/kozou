import type { SchemaContext } from '@kozou/core';
import {
  listConceptsInputSchema,
  type ListConceptsNamesInput,
  type ListConceptsNamesOutput,
  type ListConceptsOutput,
} from '../schemas/list_concepts.js';
import { conceptQualifiedName } from './conceptName.js';
import { parseDetail } from './detail.js';

// Raw arguments are typed as returning the full list, as they always were. Only
// a literal `detail: 'names'` selects the names type.
export function listConcepts(
  input: ListConceptsNamesInput,
  ctx: SchemaContext,
): ListConceptsNamesOutput;
export function listConcepts(
  input: Record<string, unknown>,
  ctx: SchemaContext,
): ListConceptsOutput;
export function listConcepts(
  input: Record<string, unknown>,
  ctx: SchemaContext,
): ListConceptsOutput | ListConceptsNamesOutput {
  const { detail: requested, ...rest } = input;
  listConceptsInputSchema.parse(rest);
  const detail = parseDetail('list_concepts', requested);
  if (detail === 'names') {
    return {
      concepts: ctx.concepts.map((c) => ({
        name: c.name,
        qualifiedName: conceptQualifiedName(c, ctx),
      })),
    };
  }
  return {
    concepts: ctx.concepts.map((c) => ({
      name: c.name,
      qualifiedName: conceptQualifiedName(c, ctx),
      label: c.label,
      description: c.description,
      kind: c.kind,
    })),
  };
}
