import { z } from 'zod';

export const listViewsInputSchema = z.object({
  schema: z.string().optional(),
});

export const listViewsOutputSchema = z.object({
  /** The schemas that were introspected (from SchemaContext.meta). Lets a
   *  caller see the scope without guessing — and disambiguate `views: []`. */
  sourceSchemas: z.array(z.string()),
  /** True when the requested schema is not one of `sourceSchemas`: the empty
   *  `views` then means "not looking there", not "nothing here". False for an
   *  introspected schema that genuinely has no views. */
  outOfScope: z.boolean(),
  views: z.array(
    z.object({
      qualifiedName: z.string(),
      label: z.string(),
      purpose: z.string().nullable(),
    }),
  ),
});

/** The output for `detail: 'names'`. */
export const listViewsNamesOutputSchema = z.object({
  sourceSchemas: z.array(z.string()),
  outOfScope: z.boolean(),
  views: z.array(z.object({ qualifiedName: z.string() })),
});

export type ListViewsInput = z.infer<typeof listViewsInputSchema>;
/** Input that selects `ListViewsNamesOutput`. */
export type ListViewsNamesInput = ListViewsInput & { detail: 'names' };
export type ListViewsOutput = z.infer<typeof listViewsOutputSchema>;
export type ListViewsNamesOutput = z.infer<typeof listViewsNamesOutputSchema>;
