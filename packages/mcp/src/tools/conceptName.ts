import type { ConceptContext, SchemaContext } from '@kozou/core';
import { McpToolError } from '../errors.js';

/** The schema of the view a concept is built from. `ConceptContext.schema` is
 *  optional, so a context built before it existed is matched to a view by name,
 *  and only when one view has that name: with two, a guess would give one view
 *  the meaning of the other. `undefined` when the context does not tell. */
export function conceptSchema(concept: ConceptContext, ctx: SchemaContext): string | undefined {
  if (concept.schema !== undefined) return concept.schema;
  const views = ctx.views.filter((v) => v.name === concept.name);
  return views.length === 1 ? views[0]!.schema : undefined;
}

/** A concept's `schema.name`, or its name alone when the context does not tell
 *  the schema. */
export function conceptQualifiedName(concept: ConceptContext, ctx: SchemaContext): string {
  const schema = conceptSchema(concept, ctx);
  return schema === undefined ? concept.name : `${schema}.${concept.name}`;
}

/** Find a concept by its `schema.name`, or by its name alone. `schema.name` is
 *  tried first, so that a `qualifiedName` from `list_concepts`, or a name that the
 *  error below lists, never selects another view that has that text as its whole
 *  name. Several matches are an error: answering with one would hand the agent the
 *  meaning of a view it did not ask for. */
export function findConcept(name: string, ctx: SchemaContext): ConceptContext {
  const qualified = ctx.concepts.filter(
    (c) => conceptSchema(c, ctx) !== undefined && conceptQualifiedName(c, ctx) === name,
  );
  const found = qualified.length > 0 ? qualified : ctx.concepts.filter((c) => c.name === name);
  if (found.length === 0) {
    throw new McpToolError(`Concept not found: ${name}`);
  }
  if (found.length > 1) {
    const names = found.map((c) => conceptQualifiedName(c, ctx));
    throw new McpToolError(
      `More than one concept is named "${name}"` +
        // The names are the same when the context does not tell the schemas, or
        // when a dot inside a name hides where the schema ends.
        (new Set(names).size === names.length
          ? `. Pass the schema-qualified name of one: ${names.join(', ')}`
          : ', and their schema-qualified names do not tell them apart.'),
    );
  }
  return found[0]!;
}
