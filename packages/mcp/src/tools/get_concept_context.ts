import type { SchemaContext } from '@kozou/core';
import {
  getConceptContextInputSchema,
  type GetConceptContextInput,
  type GetConceptContextOutput,
} from '../schemas/get_concept_context.js';
import { conceptSchema, findConcept } from './conceptName.js';
import { sqlIdent } from './sqlIdent.js';

export function getConceptContext(
  input: GetConceptContextInput,
  ctx: SchemaContext,
): GetConceptContextOutput {
  const parsed = getConceptContextInputSchema.parse(input);
  const concept = findConcept(parsed.name, ctx);
  const schema = conceptSchema(concept, ctx);
  const view = ctx.views.find((v) => v.schema === schema && v.name === concept.name);
  // The names are written as SQL, so that the source can be pasted into a query
  // whatever the `search_path` of the agent's own connection. The schema is left
  // out only when the context does not tell it.
  const source = [schema, concept.name].filter((part) => part !== undefined).map(sqlIdent);
  const relatedTables = view ? view.underlyingTables.map((t) => `${t.schema}.${t.name}`) : [];
  return {
    name: concept.name,
    label: concept.label,
    description: concept.description,
    aiNotes: concept.aiNotes,
    policies: concept.policies ?? [],
    preferredQuerySource: `FROM ${source.join('.')}`,
    joinSuggestions: concept.joinSuggestions.map((j) => ({
      table: j.table,
      on: j.on,
      // The FK's COMMENT is the join's documented purpose; surface it here
      // (this field was always empty before). Empty when the FK has no COMMENT.
      purpose: j.meaning ?? '',
    })),
    relatedTables,
    // `@example:` blocks captured on the VIEW's COMMENT by
    // @kozou/core. Each entry is
    // `{ description, sql }`: the line after `@example:` is the
    // description, the indented continuation block is the SQL.
    exampleQueries: concept.exampleQueries,
  };
}
