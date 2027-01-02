// A concept is a view, and views in two schemas can have the same name. These
// tests hold the concept tools to naming the view they answer about: by
// `schema.name`, by an error when a plain name fits several, and in SQL that
// reads that view. Driven off an in-memory SchemaContext; no database needed.

import { beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  buildSchemaContext,
  type RawIntrospection,
  type RawTable,
  type RawView,
  type SchemaContext,
} from '@kozou/core';
import {
  createMcpServer,
  getConceptContext,
  listConcepts,
  McpToolError,
  searchSchema,
  type SchemaCache,
} from '../src/index.js';
import { sqlIdent } from '../src/tools/sqlIdent.js';

const column = (name: string, position: number) => ({
  name,
  dataType: 'integer',
  udtName: 'int4',
  nullable: true,
  defaultExpr: null,
  comment: null,
  position,
});
const view = (schema: string, name: string, comment: string, ...tables: string[]): RawView => ({
  schema,
  name,
  comment,
  columns: [column('id', 1)],
  underlyingTables: tables.map((table) => ({ schema, name: table })),
  definition: 'SELECT 1',
});
/** A table with a foreign key to `customers` in its own schema. */
const table = (schema: string, name: string, keyComment: string): RawTable => ({
  schema,
  name,
  comment: null,
  columns: [column('id', 1), column('customer_id', 2)],
  primaryKey: ['id'],
  foreignKeys: [
    {
      name: `${name}_customer_id_fkey`,
      columns: ['customer_id'],
      referencedSchema: schema,
      referencedTable: 'customers',
      referencedColumns: ['id'],
      onDelete: 'NO ACTION',
      onUpdate: 'NO ACTION',
      comment: keyComment,
    },
  ],
  checks: [],
  indexes: [],
  rowCountEstimate: null,
});
const customers = (schema: string): RawTable => ({
  ...table(schema, 'customers', ''),
  foreignKeys: [],
});

function raw(views: RawView[], tables: RawTable[] = []): RawIntrospection {
  return {
    serverVersion: '16.2',
    introspectedAt: '2026-01-01T00:00:00.000Z',
    schemas: [...new Set(views.map((v) => v.schema))],
    enums: [],
    functions: [],
    tables,
    views,
  };
}

const VIEWS = [
  view(
    'billing',
    'active_customers',
    'Customers with an unpaid invoice.\n@ai: money owed\n@policy: finance only\n' +
      '@example: Who owes\n  SELECT 1',
    'customers',
    'invoices',
  ),
  view(
    'sales',
    'active_customers',
    'Customers who ordered lately.\n@ai: recent buyers\n@policy: sales team only\n' +
      '@example: Who buys\n  SELECT 2',
    'customers',
    'orders',
  ),
  view('sales', 'daily_totals', 'Totals per day.', 'payments'),
];
const TABLES = [
  customers('billing'),
  table('billing', 'invoices', 'who owes the invoice'),
  customers('sales'),
  table('sales', 'orders', 'who placed the order'),
];

/** What a context built before concepts carried a schema looks like. */
function withoutSchemas(ctx: SchemaContext): SchemaContext {
  return {
    ...ctx,
    concepts: ctx.concepts.map((c) => {
      const old = { ...c };
      delete old.schema;
      return old;
    }),
  };
}

let ctx: SchemaContext;
beforeAll(async () => {
  ctx = await buildSchemaContext({ raw: raw(VIEWS, TABLES) });
});

/** The message of the McpToolError that a call throws. */
function refusal(name: string, context: SchemaContext = ctx): string {
  try {
    getConceptContext({ name }, context);
  } catch (err) {
    expect(err).toBeInstanceOf(McpToolError);
    return (err as Error).message;
  }
  throw new Error(`get_concept_context answered for "${name}"`);
}

const AMBIGUOUS =
  'More than one concept is named "active_customers". Pass the schema-qualified name of one: ' +
  'billing.active_customers, sales.active_customers';

describe('get_concept_context: which view a name selects', () => {
  it('a schema-qualified name selects the view of that schema, with everything about it', () => {
    const billing = getConceptContext({ name: 'billing.active_customers' }, ctx);
    expect(billing).toMatchObject({
      name: 'active_customers',
      aiNotes: ['money owed'],
      policies: ['finance only'],
      preferredQuerySource: 'FROM billing.active_customers',
      joinSuggestions: [
        {
          table: 'billing.customers',
          on: 'invoices.customer_id = customers.id',
          purpose: 'who owes the invoice',
        },
      ],
      relatedTables: ['billing.customers', 'billing.invoices'],
      exampleQueries: [{ description: 'Who owes', sql: 'SELECT 1' }],
    });
    expect(billing.description).toContain('unpaid invoice');

    const sales = getConceptContext({ name: 'sales.active_customers' }, ctx);
    expect(sales).toMatchObject({
      name: 'active_customers',
      aiNotes: ['recent buyers'],
      policies: ['sales team only'],
      preferredQuerySource: 'FROM sales.active_customers',
      joinSuggestions: [
        {
          table: 'sales.customers',
          on: 'orders.customer_id = customers.id',
          purpose: 'who placed the order',
        },
      ],
      relatedTables: ['sales.customers', 'sales.orders'],
      exampleQueries: [{ description: 'Who buys', sql: 'SELECT 2' }],
    });
    expect(sales.description).toContain('ordered lately');
  });

  it('a plain name that one view has still selects it, as its qualified name does', () => {
    const plain = getConceptContext({ name: 'daily_totals' }, ctx);
    expect(plain.name).toBe('daily_totals');
    expect(plain.description).toBe('Totals per day.');
    expect(plain.relatedTables).toEqual(['sales.payments']);
    expect(getConceptContext({ name: 'sales.daily_totals' }, ctx)).toEqual(plain);
  });

  it('a plain name that several views have is refused with the names to choose from', async () => {
    expect(refusal('active_customers')).toBe(AMBIGUOUS);
    const three = await buildSchemaContext({
      raw: raw(['billing', 'sales', 'support'].map((s) => view(s, 'totals', s, 't'))),
    });
    expect(refusal('totals', three)).toBe(
      'More than one concept is named "totals". Pass the schema-qualified name of one: ' +
        'billing.totals, sales.totals, support.totals',
    );
  });

  it('a name that no view has is not found, qualified or not', () => {
    for (const name of [
      'nope',
      'sales.nope',
      'nope.active_customers',
      'billing.daily_totals',
      'Sales.active_customers',
      '.active_customers',
      'sales.',
    ]) {
      expect(refusal(name)).toBe(`Concept not found: ${name}`);
    }
  });

  it('a name that is the schema.name of one view and the whole name of another selects the first', async () => {
    const dotted = view('reporting', 'sales.totals', 'The view with a dot in its name.', 't');
    const both = await buildSchemaContext({
      raw: raw([
        dotted,
        view('billing', 'totals', 'The totals of billing.', 't'),
        view('sales', 'totals', 'The totals of sales.', 't'),
      ]),
    });
    // Each name that the error or list_concepts gives selects its own view.
    expect(refusal('totals', both)).toMatch(/: billing\.totals, sales\.totals$/);
    const source = (name: string) => getConceptContext({ name }, both).preferredQuerySource;
    expect(source('sales.totals')).toBe('FROM sales.totals');
    expect(listConcepts({}, both).concepts.map((c) => source(c.qualifiedName!))).toEqual([
      'FROM reporting."sales.totals"',
      'FROM billing.totals',
      'FROM sales.totals',
    ]);
    // With no such schema.name, a name with a dot is a name like any other.
    const alone = await buildSchemaContext({ raw: raw([dotted]) });
    expect(getConceptContext({ name: 'sales.totals' }, alone).description).toBe(
      'The view with a dot in its name.',
    );
  });

  it('two views whose schema.name reads the same are refused, with no name suggested', async () => {
    const same = await buildSchemaContext({
      raw: raw([view('a.b', 'c', 'One.', 't'), view('a', 'b.c', 'Two.', 't')]),
    });
    expect(refusal('a.b.c', same)).toBe(
      'More than one concept is named "a.b.c", and their schema-qualified names do not tell ' +
        'them apart.',
    );
    expect(getConceptContext({ name: 'b.c' }, same).description).toBe('Two.');
  });

  it('reaches the agent over the server: the refusal, then the answer to a name it lists', async () => {
    const cache = { get: async () => ctx } as unknown as SchemaCache;
    const server = createMcpServer(cache);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' }, { capabilities: {} });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const call = async (name: string) => {
        const res = await client.callTool({ name: 'get_concept_context', arguments: { name } });
        const [block] = res.content as { type: string; text: string }[];
        return { isError: res.isError === true, text: block!.text };
      };
      const refused = await call('active_customers');
      expect(refused).toEqual({ isError: true, text: AMBIGUOUS });
      const listed = refused.text.split(': ').at(-1)!.split(', ');
      expect(listed).toHaveLength(2);
      for (const name of listed) {
        const answered = await call(name);
        expect(answered.isError).toBe(false);
        expect(JSON.parse(answered.text).preferredQuerySource).toBe(`FROM ${name}`);
      }
    } finally {
      await client.close();
    }
  });
});

describe('the names that other tools return select the same view', () => {
  it('list_concepts gives each concept its qualifiedName, in both forms', () => {
    const expected = ['billing.active_customers', 'sales.active_customers', 'sales.daily_totals'];
    const full = listConcepts({}, ctx).concepts;
    expect(full.map((c) => c.qualifiedName)).toEqual(expected);
    expect(full[1]).toEqual({
      name: 'active_customers',
      qualifiedName: 'sales.active_customers',
      label: 'active_customers',
      description: ctx.concepts[1]!.description,
      kind: 'VIEW',
    });
    const names = listConcepts({ detail: 'names' }, ctx).concepts;
    expect(names).toEqual(
      full.map(({ name, qualifiedName }) => ({ name, qualifiedName })),
    );
    for (const c of full) {
      expect(getConceptContext({ name: c.qualifiedName! }, ctx).description).toBe(c.description);
    }
  });

  it('a view hit of search_schema has a ref that get_concept_context takes', () => {
    const [hit] = searchSchema({ query: 'recent buyers', kinds: ['view'] }, ctx).hits;
    expect(getConceptContext({ name: hit!.ref }, ctx).aiNotes).toEqual(['recent buyers']);
  });
});

describe('preferredQuerySource is SQL for the view', () => {
  it.each([
    ['public', 'vw_x', 'FROM public.vw_x'],
    ['_s1', '_v2', 'FROM _s1._v2'],
    ['sales', 'ActiveUsers', 'FROM sales."ActiveUsers"'],
    ['Sales', 'active_users', 'FROM "Sales".active_users'],
    ['sales', 'active-users', 'FROM sales."active-users"'],
    ['sales', 'active users', 'FROM sales."active users"'],
    ['sales', '2026_totals', 'FROM sales."2026_totals"'],
    ['sales', 'totals$', 'FROM sales."totals$"'],
    ['sales', 'caf\u00e9', 'FROM sales."caf\u00e9"'],
    ['sales', 'a"b', 'FROM sales."a""b"'],
    ['a.b', 'c', 'FROM "a.b".c'],
    ['sales', 'x\n', 'FROM sales."x\n"'],
    // Keywords: reserved, usable only as a function or type name, and usable
    // only as a column name. An unreserved one needs no quotes.
    ['user', 'order', 'FROM "user"."order"'],
    ['left', 'verbose', 'FROM "left"."verbose"'],
    ['values', 'json_table', 'FROM "values"."json_table"'],
    ['data', 'view', 'FROM data.view'],
  ])('%j.%j', async (schema, name, source) => {
    const one = await buildSchemaContext({ raw: raw([view(schema, name, 'V.', 't')]) });
    expect(getConceptContext({ name }, one).preferredQuerySource).toBe(source);
    expect(getConceptContext({ name: `${schema}.${name}` }, one).preferredQuerySource).toBe(source);
  });

  it('sqlIdent quotes the first and the last keyword of its list', () => {
    expect([sqlIdent('all'), sqlIdent('xmltable')]).toEqual(['"all"', '"xmltable"']);
  });
});

describe('a context built before concepts carried a schema', () => {
  it('takes the schema from the view when one view has the name', () => {
    const old = withoutSchemas(ctx);
    expect('schema' in old.concepts[2]!).toBe(false);
    const expected = getConceptContext({ name: 'daily_totals' }, ctx);
    expect(getConceptContext({ name: 'daily_totals' }, old)).toEqual(expected);
    expect(getConceptContext({ name: 'sales.daily_totals' }, old)).toEqual(expected);
    expect(listConcepts({}, old).concepts[2]!.qualifiedName).toBe('sales.daily_totals');
  });

  it('does not guess the schema when several views have the name', () => {
    const old = withoutSchemas(ctx);
    expect(listConcepts({ detail: 'names' }, old).concepts.slice(0, 2)).toEqual([
      { name: 'active_customers', qualifiedName: 'active_customers' },
      { name: 'active_customers', qualifiedName: 'active_customers' },
    ]);
    expect(refusal('active_customers', old)).toBe(
      'More than one concept is named "active_customers", and their schema-qualified names do ' +
        'not tell them apart.',
    );
    expect(refusal('sales.active_customers', old)).toBe(
      'Concept not found: sales.active_customers',
    );
  });

  it('does not answer with the one concept that has no schema among several of the name', () => {
    const [billing, ...rest] = ctx.concepts;
    const noSchema = { ...billing! };
    delete noSchema.schema;
    const mixed = { ...ctx, concepts: [noSchema, ...rest] };
    expect(refusal('active_customers', mixed)).toMatch(/^More than one concept is named/);
  });

  it('answers with the name alone when no view has the name', () => {
    const old = { ...withoutSchemas(ctx), views: [] };
    const r = getConceptContext({ name: 'daily_totals' }, old);
    expect(r.preferredQuerySource).toBe('FROM daily_totals');
    expect(r.relatedTables).toEqual([]);
  });
});
