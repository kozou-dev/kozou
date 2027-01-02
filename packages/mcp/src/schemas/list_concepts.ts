import { z } from 'zod';

// No inputs but `detail`, which the tool fn reads by itself (see
// tools/detail.ts); reject any extra fields. zod 4 infers a strict empty object as
// `Record<string, never>`, so the tool fn takes the raw `Record<string,
// unknown>` args and validates them through this schema rather than typing
// its parameter as the inferred (and unassignable) empty-object type.
export const listConceptsInputSchema = z.strictObject({});

export const listConceptsOutputSchema = z.object({
  concepts: z.array(
    z.object({
      name: z.string(),
      /** `schema.name`. It is the name alone only when the context does not tell
       *  the schema: it was built before concepts had one, and no view or several
       *  views have the name. The tool always returns this field. Optional here so
       *  that a response from an earlier version still validates. */
      qualifiedName: z.string().optional(),
      label: z.string(),
      description: z.string().nullable(),
      kind: z.literal('VIEW'),
    }),
  ),
});

/** The output for `detail: 'names'`. `qualifiedName` is as in the full output. */
export const listConceptsNamesOutputSchema = z.object({
  concepts: z.array(z.object({ name: z.string(), qualifiedName: z.string().optional() })),
});

export type ListConceptsInput = z.infer<typeof listConceptsInputSchema>;
/** Input that selects `ListConceptsNamesOutput`. */
export type ListConceptsNamesInput = { detail: 'names' };
export type ListConceptsOutput = z.infer<typeof listConceptsOutputSchema>;
export type ListConceptsNamesOutput = z.infer<typeof listConceptsNamesOutputSchema>;
