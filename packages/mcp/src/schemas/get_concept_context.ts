import { z } from 'zod';

export const getConceptContextInputSchema = z.object({
  /** `schema.name`, or the name alone when only one view has it. */
  name: z.string().min(1),
});

const joinSuggestionSchema = z.object({
  table: z.string(),
  on: z.string(),
  purpose: z.string(),
});

const exampleQuerySchema = z.object({
  description: z.string(),
  sql: z.string(),
});

export const getConceptContextOutputSchema = z.object({
  name: z.string(),
  label: z.string(),
  description: z.string().nullable(),
  aiNotes: z.array(z.string()),
  /** `@policy:` lines on the concept's VIEW COMMENT — advisory, surfaced to the AI agent. */
  policies: z.array(z.string()),
  /** `FROM schema.name`, each part quoted as `quote_ident` of PostgreSQL 17 to 19
   *  would. The schema is left out only when the context does not tell it: it was
   *  built before concepts had one, and no view or several views have the name. */
  preferredQuerySource: z.string(),
  joinSuggestions: z.array(joinSuggestionSchema),
  relatedTables: z.array(z.string()),
  exampleQueries: z.array(exampleQuerySchema),
});

export type GetConceptContextInput = z.infer<typeof getConceptContextInputSchema>;
export type GetConceptContextOutput = z.infer<typeof getConceptContextOutputSchema>;
