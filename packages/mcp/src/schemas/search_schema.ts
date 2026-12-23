import { z } from 'zod';

/** The kind of schema object a hit points at. `column` covers both table and
 *  view columns; the containing relation is the leading part of `ref`. */
export const searchSchemaKind = z.enum(['table', 'column', 'view', 'function', 'enum']);
export type SearchSchemaKind = z.infer<typeof searchSchemaKind>;

/** Which documentation field the query matched on. `enumValue` is a member of a
 *  native ENUM or a value pulled from a CHECK constraint. A view's `purpose` is
 *  reported as `description`; `@ai:` lines are reported as `aiDescription`. */
export const searchSchemaMatchedField = z.enum([
  'name',
  'label',
  'description',
  'aiDescription',
  'policy',
  'enumValue',
]);
export type SearchSchemaMatchedField = z.infer<typeof searchSchemaMatchedField>;

/** Which search produced the hits. `phrase`: the whole query as one substring.
 *  `words`: nothing in the requested schema and kinds contained the phrase, so
 *  the hits are the objects that contain every word of it, in any order and in
 *  any of their fields. A column also counts the words in the name of its table
 *  or view, but has at least one of its own. */
export const searchSchemaMatchedBy = z.enum(['phrase', 'words']);
export type SearchSchemaMatchedBy = z.infer<typeof searchSchemaMatchedBy>;

export const searchSchemaInputSchema = z.object({
  /** Case-insensitive text to search for: the whole query as one substring, and,
   *  when nothing contains it and it has 2 to 8 distinct words (none longer than
   *  200 characters), all its words. */
  query: z.string().min(1),
  /** Restrict to a single schema (matches the object's schema; a view's columns
   *  follow the view). Omitted ⇒ every introspected schema. */
  schema: z.string().optional(),
  /** Restrict to these object kinds. Omitted ⇒ all kinds. */
  kinds: z.array(searchSchemaKind).min(1).optional(),
  /** Max hits to return (ranked; the truncation is the low-scoring tail).
   *  Default 20, capped at 100 by the handler. */
  limit: z.number().int().positive().optional(),
});

export const searchSchemaHitSchema = z.object({
  kind: searchSchemaKind,
  /** The identifier to feed the next tool: `schema.table` (table),
   *  `schema.relation.column` (column), `schema.view` (view),
   *  `schema.function` (function), `schema.enumtype` (enum). */
  ref: z.string(),
  /** Human label of the object (its `label`, or its name when unlabeled). */
  label: z.string(),
  /** The field the snippet is from. When `matchedBy` is `words` it is the field
   *  with the most of the words, so it need not contain all of them. */
  matchedField: searchSchemaMatchedField,
  /** The matching text, whitespace-collapsed and windowed around the match for
   *  long fields (elided with `…`). */
  snippet: z.string(),
  /** Relevance score of the hit (field weight + match-quality bonus); higher is
   *  better. When `matchedBy` is `words` it is the sum of each word's best match,
   *  the name of a column's table or view included, so compare it only within one
   *  response.
   *  Advisory ranking only — not a stable contract to compute against. */
  score: z.number(),
});

export const searchSchemaOutputSchema = z.object({
  query: z.string(),
  /** Which search produced `hits`. With no hits, `phrase` means that only the
   *  phrase was tried, and `words` that both searches were. The tool always
   *  returns it. Optional here so that a response from an earlier version
   *  still validates. */
  matchedBy: searchSchemaMatchedBy.optional(),
  /** True when more objects matched than `limit` returned. */
  truncated: z.boolean(),
  hits: z.array(searchSchemaHitSchema),
});

export type SearchSchemaInput = z.infer<typeof searchSchemaInputSchema>;
export type SearchSchemaHit = z.infer<typeof searchSchemaHitSchema>;
export type SearchSchemaOutput = z.infer<typeof searchSchemaOutputSchema>;
