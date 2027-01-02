// `detail: "names"` on list_tables / list_views / list_concepts: the names alone,
// for a first look at a large schema. Leaving `detail` out, or passing "full",
// returns every field. Driven off an in-memory
// SchemaContext and, for the wire format, a real Client over an in-memory
// transport; no database needed.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSchemaContext, type RawIntrospection, type SchemaContext } from '@kozou/core';
import {
  createMcpServer,
  listConcepts,
  listConceptsInputSchema,
  listConceptsNamesOutputSchema,
  listTables,
  listTablesInputSchema,
  listTablesNamesOutputSchema,
  listViews,
  listViewsInputSchema,
  listViewsNamesOutputSchema,
  type ListConceptsInput,
  type ListConceptsNamesInput,
  type ListConceptsNamesOutput,
  type ListConceptsOutput,
  type ListTablesInput,
  type ListTablesNamesInput,
  type ListTablesOutput,
  type ListViewsInput,
  type ListViewsNamesInput,
  type ListViewsOutput,
  type McpExecution,
  type SchemaCache,
} from '../src/index.js';

const id = {
  name: 'id',
  dataType: 'uuid',
  udtName: 'uuid',
  nullable: false,
  defaultExpr: null,
  comment: null,
  position: 1,
};
const table = (schema: string, name: string, comment: string | null, rows: number | null) => ({
  schema,
  name,
  comment,
  primaryKey: ['id'],
  foreignKeys: [],
  checks: [],
  indexes: [],
  rowCountEstimate: rows,
  columns: [id],
});
const view = (schema: string, name: string, comment: string | null) => ({
  schema,
  name,
  comment,
  columns: [id],
  underlyingTables: [],
  definition: 'SELECT 1',
});

const RAW: RawIntrospection = {
  serverVersion: '16.2',
  introspectedAt: '2026-01-01T00:00:00.000Z',
  schemas: ['public', 'reporting'],
  enums: [],
  functions: [],
  tables: [
    table('public', 'customers', 'People who buy.', 120),
    table('public', 'orders', null, null),
    table('reporting', 'snapshots', 'Nightly copies.', 3),
  ],
  views: [
    view('public', 'vw_active_customers', 'Customers with a recent order.\n\nExcludes test accounts.'),
    view('reporting', 'vw_daily_sales', null),
  ],
};

const FULL_TABLES = {
  sourceSchemas: ['public', 'reporting'],
  outOfScope: false,
  tables: [
    {
      qualifiedName: 'public.customers',
      label: 'customers',
      description: 'People who buy.',
      rowCountEstimate: 120,
    },
    { qualifiedName: 'public.orders', label: 'orders', description: null, rowCountEstimate: null },
  ],
};
const FULL_VIEWS = {
  sourceSchemas: ['public', 'reporting'],
  outOfScope: false,
  views: [
    {
      qualifiedName: 'public.vw_active_customers',
      label: 'vw_active_customers',
      purpose: 'Customers with a recent order.',
    },
  ],
};
const FULL_CONCEPTS = {
  concepts: [
    {
      name: 'vw_active_customers',
      qualifiedName: 'public.vw_active_customers',
      label: 'vw_active_customers',
      description: 'Customers with a recent order.\n\nExcludes test accounts.',
      kind: 'VIEW',
    },
    {
      name: 'vw_daily_sales',
      qualifiedName: 'reporting.vw_daily_sales',
      label: 'vw_daily_sales',
      description: null,
      kind: 'VIEW',
    },
  ],
};

let ctx: SchemaContext;
beforeAll(async () => {
  ctx = await buildSchemaContext({ raw: RAW });
});

describe('the list tools without `detail`, or with "full"', () => {
  it('return every field', () => {
    for (const detail of [undefined, 'full'] as const) {
      expect(listTables({ detail }, ctx)).toEqual(FULL_TABLES);
      expect(listViews({ detail }, ctx)).toEqual(FULL_VIEWS);
      expect(listConcepts({ detail }, ctx)).toEqual(FULL_CONCEPTS);
    }
    expect(listTables({}, ctx)).toEqual(FULL_TABLES);
    expect(listViews({}, ctx)).toEqual(FULL_VIEWS);
    expect(listConcepts({}, ctx)).toEqual(FULL_CONCEPTS);
  });

  // The assignments and annotations below are checked by `pnpm typecheck`: each
  // stops compiling if the call can be typed as returning the names alone.
  it('keep their types for code written against the input types', () => {
    const tablesInput: ListTablesInput = { schema: 'public' };
    const viewsInput: ListViewsInput = { schema: 'public' };
    const conceptsInput: ListConceptsInput = {};
    const tables: ListTablesOutput = listTables(tablesInput, ctx);
    const views: ListViewsOutput = listViews(viewsInput, ctx);
    const concepts: ListConceptsOutput = listConcepts(conceptsInput, ctx);
    expect(tables).toEqual(FULL_TABLES);
    expect(views).toEqual(FULL_VIEWS);
    expect(concepts).toEqual(FULL_CONCEPTS);
  });

  it('keep their types for code that parses its arguments with the exported schemas', () => {
    const tablesInput: ListTablesInput = listTablesInputSchema.parse({ schema: 'public' });
    const viewsInput: ListViewsInput = listViewsInputSchema.parse({ schema: 'public' });
    const conceptsInput: ListConceptsInput = listConceptsInputSchema.parse({});
    const tables: ListTablesOutput = listTables(tablesInput, ctx);
    const views: ListViewsOutput = listViews(viewsInput, ctx);
    const concepts: ListConceptsOutput = listConcepts(conceptsInput, ctx);
    expect(tables).toEqual(FULL_TABLES);
    expect(views).toEqual(FULL_VIEWS);
    expect(concepts).toEqual(FULL_CONCEPTS);
    // The exported schemas do not know `detail`; the tools read it themselves.
    expect(listTablesInputSchema.parse({ detail: 'names' })).toEqual({});
    expect(listViewsInputSchema.parse({ detail: 'names' })).toEqual({});
    expect(() => listConceptsInputSchema.parse({ detail: 'names' })).toThrow();
  });

  it('keep their types for code that reads them off the functions, or passes raw arguments', () => {
    const labels = (r: ReturnType<typeof listTables>) => r.tables.map((t) => t.label);
    const purposes = (r: ReturnType<typeof listViews>) => r.views.map((v) => v.purpose);
    const kinds = (r: ReturnType<typeof listConcepts>) => r.concepts.map((c) => c.kind);
    const rawArgs: Record<string, unknown> = {};
    expect(labels(listTables.call(null, {}, ctx))).toEqual(['customers', 'orders']);
    expect(purposes(listViews.apply(null, [{}, ctx]))).toEqual(['Customers with a recent order.']);
    expect(kinds(listConcepts(rawArgs, ctx))).toEqual(['VIEW', 'VIEW']);
  });
});

describe('the list tools with detail: "names"', () => {
  it('list_tables returns only the names, with the same scope fields and filter', () => {
    const r = listTables({ detail: 'names' }, ctx);
    expect(r).toEqual({
      sourceSchemas: ['public', 'reporting'],
      outOfScope: false,
      tables: [{ qualifiedName: 'public.customers' }, { qualifiedName: 'public.orders' }],
    });
    expect(listTablesNamesOutputSchema.parse(r)).toEqual(r);
    expect(listTables({ schema: 'reporting', detail: 'names' }, ctx).tables).toEqual([
      { qualifiedName: 'reporting.snapshots' },
    ]);
    expect(listTables({ schema: 'audit', detail: 'names' }, ctx)).toEqual({
      sourceSchemas: ['public', 'reporting'],
      outOfScope: true,
      tables: [],
    });
  });

  it('list_views returns only the names, with the same scope fields and filter', () => {
    const r = listViews({ detail: 'names' }, ctx);
    expect(r).toEqual({
      sourceSchemas: ['public', 'reporting'],
      outOfScope: false,
      views: [{ qualifiedName: 'public.vw_active_customers' }],
    });
    expect(listViewsNamesOutputSchema.parse(r)).toEqual(r);
    expect(listViews({ schema: 'audit', detail: 'names' }, ctx)).toEqual({
      sourceSchemas: ['public', 'reporting'],
      outOfScope: true,
      views: [],
    });
  });

  it('list_concepts returns only the names, over every introspected schema', () => {
    const r = listConcepts({ detail: 'names' }, ctx);
    expect(r).toEqual({
      concepts: [
        { name: 'vw_active_customers', qualifiedName: 'public.vw_active_customers' },
        { name: 'vw_daily_sales', qualifiedName: 'reporting.vw_daily_sales' },
      ],
    });
    expect(listConceptsNamesOutputSchema.parse(r)).toEqual(r);
  });

  it('has an input type and an output type of its own in each tool', () => {
    const tablesInput: ListTablesNamesInput = { schema: 'public', detail: 'names' };
    const viewsInput: ListViewsNamesInput = { schema: 'public', detail: 'names' };
    const conceptsInput: ListConceptsNamesInput = { detail: 'names' };
    const concepts: ListConceptsNamesOutput = listConcepts(conceptsInput, ctx);
    expect(listTables(tablesInput, ctx).tables).toHaveLength(2);
    expect(listViews(viewsInput, ctx).views).toHaveLength(1);
    expect(concepts.concepts).toHaveLength(2);
    // @ts-expect-error the names output has no label
    expect(listTables(tablesInput, ctx).tables[0]!.label).toBeUndefined();
    // @ts-expect-error the names output has no purpose
    expect(listViews(viewsInput, ctx).views[0]!.purpose).toBeUndefined();
    // @ts-expect-error the names output has no description
    expect(concepts.concepts[0]!.description).toBeUndefined();
  });
});

describe('`detail` over the MCP server', () => {
  let client: Client;
  beforeAll(async () => {
    const cache = { get: async () => ctx } as unknown as SchemaCache;
    // Execution is supplied so that `call` is advertised too; no test runs it.
    const server = createMcpServer(cache, {} as McpExecution);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test', version: '0' }, { capabilities: {} });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  });
  afterAll(async () => {
    await client?.close();
  });

  async function call(name: string, args: Record<string, unknown>) {
    const res = await client.callTool({ name, arguments: args });
    const [block] = res.content as { type: string; text: string }[];
    return { isError: res.isError === true, text: block!.text };
  }

  it('is advertised, as optional, by the three list tools and no other', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('call');
    const withDetail = tools.filter((t) => 'detail' in (t.inputSchema.properties ?? {}));
    expect(withDetail.map((t) => t.name)).toEqual(['list_tables', 'list_views', 'list_concepts']);
    for (const t of withDetail) {
      expect(t.inputSchema.properties!.detail).toMatchObject({ enum: ['full', 'names'] });
      expect(t.inputSchema.required ?? []).not.toContain('detail');
    }
  });

  it('selects the names, and the full list without it', async () => {
    const names = async (tool: string) => JSON.parse((await call(tool, { detail: 'names' })).text);
    expect(await names('list_tables')).toEqual(listTables({ detail: 'names' }, ctx));
    expect(await names('list_views')).toEqual(listViews({ detail: 'names' }, ctx));
    expect(await names('list_concepts')).toEqual(listConcepts({ detail: 'names' }, ctx));
    expect(JSON.parse((await call('list_tables', {})).text)).toEqual(FULL_TABLES);
    expect(JSON.parse((await call('list_views', {})).text)).toEqual(FULL_VIEWS);
    expect(JSON.parse((await call('list_concepts', {})).text)).toEqual(FULL_CONCEPTS);
  });

  it('answers an unknown value with the accepted ones', async () => {
    for (const name of ['list_tables', 'list_views', 'list_concepts']) {
      for (const detail of ['name', 5, null]) {
        expect(await call(name, { detail })).toEqual({
          isError: true,
          text: `${name}: "detail" must be "full" (the default) or "names".`,
        });
      }
    }
  });

  it('still reports any other invalid argument generically', async () => {
    expect((await call('list_tables', { schema: 5 })).text).toBe('The "list_tables" tool failed.');
    expect((await call('list_concepts', { schema: 'public' })).text).toBe(
      'The "list_concepts" tool failed.',
    );
  });
});
