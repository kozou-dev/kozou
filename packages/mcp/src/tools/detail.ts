import { z } from 'zod';
import { McpToolError } from '../errors.js';

/** How much the list tools return per object. `full` (the default) is every
 *  field; `names` is only what names the object (`qualifiedName`, and `name` too
 *  for a concept), which keeps the first look at a large schema small. */
export type ListDetail = 'full' | 'names';

const detailSchema = z.enum(['full', 'names']).default('full');

/** Read a list tool's `detail`. An unknown value gets a message that names the
 *  accepted ones, so an agent can correct itself. It is parsed apart from the
 *  tool's exported input schema: adding it there would change the type that
 *  existing callers get back from parsing. */
export function parseDetail(tool: string, detail: unknown): ListDetail {
  const parsed = detailSchema.safeParse(detail);
  if (!parsed.success) {
    throw new McpToolError(`${tool}: "detail" must be "full" (the default) or "names".`);
  }
  return parsed.data;
}
