import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pkg from 'pg';
import { buildSchemaContext, type RawIntrospection, type RlsCommand } from '@kozou/core';
import {
  setupDatabase,
  type DatabaseHandle,
  GENERIC_FIXTURE_SQL,
} from '@kozou/test-utils';
import {
  SchemaCache,
  listTables,
  describeTable,
  listViews,
  describeView,
  listConcepts,
  getConceptContext,
  searchSchema,
  McpToolError,
  describeTableOutputSchema,
} from '../src/index.js';
import { sqlIdent } from '../src/tools/sqlIdent.js';

describe('MCP tools (generic English fixture)', () => {
  let db: DatabaseHandle;
  let cache: SchemaCache;

  beforeAll(async () => {
    db = await setupDatabase();
    const client = new pkg.Client({ connectionString: db.connectionString });
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA "${db.schema}"`);
      await client.query(`SET search_path TO "${db.schema}"`);
      await client.query(GENERIC_FIXTURE_SQL);
    } finally {
      await client.end();
    }
    cache = new SchemaCache({
      connection: db.connectionString,
      schemas: [db.schema],
      ttlMs: 60_000,
    });
  }, 120_000);

  afterAll(async () => {
    if (db) await db.cleanup();
  });

  it('list_tables: returns 4 tables', async () => {
    const ctx = await cache.get();
    const r = listTables({ schema: db.schema }, ctx);
    expect(r.tables.map((t) => t.qualifiedName).sort()).toEqual([
      `${db.schema}.authors`,
      `${db.schema}.books`,
      `${db.schema}.editions`,
      `${db.schema}.inventory_items`,
    ]);
    // rowCountEstimate is either null (never analyzed) or a non-negative
    // integer. The cache fixture inserts no rows and does not run
    // ANALYZE, so PostgreSQL may leave reltuples at -1 (mapped to null)
    // or autovacuum may bump it to 0 between fixture load and the
    // introspect query. The dedicated `reflects analyzed table
    // cardinality` test below covers the analyzed-with-rows path.
    for (const t of r.tables) {
      expect(t.rowCountEstimate === null || t.rowCountEstimate >= 0).toBe(true);
    }
  });

  it('list_tables: rowCountEstimate reflects analyzed table cardinality', async () => {
    const client = new pkg.Client({ connectionString: db.connectionString });
    await client.connect();
    try {
      await client.query(`SET search_path TO "${db.schema}"`);
      await client.query(
        `INSERT INTO authors (display_name) VALUES ('A'), ('B'), ('C')`,
      );
      await client.query(`ANALYZE "${db.schema}".authors`);
    } finally {
      await client.end();
    }

    // Fresh cache so the next introspect call re-runs against the now-
    // analyzed table.
    const freshCache = new SchemaCache({
      connection: db.connectionString,
      schemas: [db.schema],
      ttlMs: 60_000,
    });
    const ctx = await freshCache.get();
    const r = listTables({ schema: db.schema }, ctx);

    const authors = r.tables.find(
      (t) => t.qualifiedName === `${db.schema}.authors`,
    );
    expect(authors).toBeDefined();
    expect(typeof authors!.rowCountEstimate).toBe('number');
    expect(authors!.rowCountEstimate).toBeGreaterThanOrEqual(3);
  });

  it('list_tables: empty when targeting a different schema', async () => {
    const ctx = await cache.get();
    const r = listTables({ schema: 'public' }, ctx);
    expect(r.tables).toEqual([]);
  });

  it('list_tables: defaults to the public schema when no schema arg is given', async () => {
    // Exercises the `schema ?? "public"` default: the fixture lives under
    // the test schema, so the public default yields no matches.
    const ctx = await cache.get();
    const r = listTables({}, ctx);
    expect(r.tables).toEqual([]);
  });

  it('describe_table: inventory_items columns + checkConstraints + references', async () => {
    const ctx = await cache.get();
    const r = describeTable({ qualifiedName: `${db.schema}.inventory_items` }, ctx);
    expect(r.primaryKey).toEqual(['id']);
    const status = r.columns.find((c) => c.name === 'status');
    expect(status).toBeDefined();
    expect(status!.enumValues?.sort()).toEqual(['for_sale', 'reserved', 'sold']);
    const editionId = r.columns.find((c) => c.name === 'edition_id');
    expect(editionId!.isForeignKey).toBe(true);
    expect(editionId!.references).toEqual({
      table: `${db.schema}.editions`,
      column: 'id',
    });
    expect(r.checkConstraints.length).toBeGreaterThan(0);
    expect(r.checkConstraints.some((c) => /for_sale/.test(c.expression))).toBe(true);
  });

  it('describe_table: throws for unknown table', async () => {
    const ctx = await cache.get();
    expect(() =>
      describeTable({ qualifiedName: `${db.schema}.nonexistent` }, ctx),
    ).toThrow(/Table not found/);
  });

  it('list_views: returns 1 view', async () => {
    const ctx = await cache.get();
    const r = listViews({ schema: db.schema }, ctx);
    expect(r.views.map((v) => v.qualifiedName).sort()).toEqual([
      `${db.schema}.vw_inventory_for_sale`,
    ]);
  });

  it('list_views: defaults to the public schema when no schema arg is given', async () => {
    // Exercises the `schema ?? "public"` default (see list_tables above).
    const ctx = await cache.get();
    const r = listViews({}, ctx);
    expect(r.views).toEqual([]);
  });

  it('describe_view: vw_inventory_for_sale underlyingTables + definition', async () => {
    const ctx = await cache.get();
    const r = describeView({ qualifiedName: `${db.schema}.vw_inventory_for_sale` }, ctx);
    expect(r.underlyingTables.sort()).toEqual([
      `${db.schema}.authors`,
      `${db.schema}.books`,
      `${db.schema}.editions`,
      `${db.schema}.inventory_items`,
    ]);
    expect(r.definition).toMatch(/SELECT/i);
    expect(r.definition).toMatch(/inventory_items/);
  });

  it('describe_view: throws for unknown view', async () => {
    const ctx = await cache.get();
    expect(() =>
      describeView({ qualifiedName: `${db.schema}.nonexistent` }, ctx),
    ).toThrow(/View not found/);
  });

  it('list_concepts: returns 1 concept with kind = VIEW', async () => {
    const ctx = await cache.get();
    const r = listConcepts({}, ctx);
    expect(r.concepts).toHaveLength(1);
    expect(r.concepts.every((c) => c.kind === 'VIEW')).toBe(true);
    expect(r.concepts[0]!.qualifiedName).toBe(`${db.schema}.vw_inventory_for_sale`);
  });

  it('get_concept_context: vw_inventory_for_sale aiNotes / preferredQuerySource / relatedTables', async () => {
    const ctx = await cache.get();
    const r = getConceptContext({ name: 'vw_inventory_for_sale' }, ctx);
    expect(r.name).toBe('vw_inventory_for_sale');
    expect(r.preferredQuerySource).toBe(`FROM ${db.schema}.vw_inventory_for_sale`);
    expect(r.aiNotes.length).toBeGreaterThan(0);
    expect(r.relatedTables.length).toBe(4);
  });

  it('get_concept_context: preferredQuerySource runs on a connection with the default search_path', async () => {
    const r = getConceptContext({ name: 'vw_inventory_for_sale' }, await cache.get());
    const client = new pkg.Client({ connectionString: db.connectionString });
    await client.connect();
    try {
      await expect(client.query(`SELECT * ${r.preferredQuerySource}`)).resolves.toBeDefined();
      // Every word that this server's `quote_ident` quotes must be quoted here
      // too. The reverse can differ: a later PostgreSQL has more keywords.
      const { rows } = await client.query<{ word: string; quoted: string }>(
        'SELECT word, quote_ident(word) AS quoted FROM pg_get_keywords()',
      );
      const needed = rows.filter((k) => k.quoted !== k.word);
      expect(needed.length).toBeGreaterThan(100);
      for (const k of needed) expect(sqlIdent(k.word)).toBe(k.quoted);
    } finally {
      await client.end();
    }
  });

  it('get_concept_context: exampleQueries surfaces the @example: block on the VIEW comment', async () => {
    const ctx = await cache.get();
    const r = getConceptContext({ name: 'vw_inventory_for_sale' }, ctx);
    expect(r.exampleQueries).toEqual([
      {
        description: 'Items currently for sale, by author',
        sql:
          'SELECT author_name, book_title, selling_price\n' +
          'FROM vw_inventory_for_sale\n' +
          'ORDER BY author_name, book_title;',
      },
    ]);
  });

  it('get_concept_context: throws for unknown concept', async () => {
    const ctx = await cache.get();
    expect(() => getConceptContext({ name: 'nonexistent' }, ctx)).toThrow(
      /Concept not found/,
    );
  });

  // docs/security.md threat-model fixed test: COMMENT-derived strings are
  // included verbatim in MCP output (trust boundary). The schema author is
  // treated as inside the v0.1 trust boundary; this test catches regressions
  // if a future change starts sanitising the @ai tag output.
  it('threat model: @ai tag content appears verbatim in aiDescription / aiNotes', async () => {
    const ctx = await cache.get();

    const inv = describeTable({ qualifiedName: `${db.schema}.inventory_items` }, ctx);
    expect(inv.aiDescription).toMatch(/prefer vw_inventory_for_sale/);

    const concept = getConceptContext({ name: 'vw_inventory_for_sale' }, ctx);
    expect(concept.aiNotes.some((n) => /start from this VIEW/i.test(n))).toBe(true);
  });

  it('search_schema: finds a table by name over real introspection', async () => {
    const ctx = await cache.get();
    const r = searchSchema({ query: 'inventory' }, ctx);
    const table = r.hits.find(
      (h) => h.kind === 'table' && h.ref === `${db.schema}.inventory_items`,
    );
    expect(table).toBeDefined();
    expect(table!.matchedField).toBe('name');
  });

  it('search_schema: finds a column by a CHECK-constraint value (enumValue)', async () => {
    const ctx = await cache.get();
    const r = searchSchema({ query: 'for_sale', kinds: ['column'] }, ctx);
    const status = r.hits.find((h) => h.ref === `${db.schema}.inventory_items.status`);
    expect(status).toBeDefined();
    expect(status!.matchedField).toBe('enumValue');
    expect(status!.snippet).toBe('for_sale');
  });

  it('search_schema: hits expose only the declared metadata fields (shape guard)', async () => {
    const ctx = await cache.get();
    const r = searchSchema({ query: 'a' }, ctx);
    const allowed = new Set(['kind', 'ref', 'label', 'matchedField', 'snippet', 'score']);
    for (const hit of r.hits) {
      for (const key of Object.keys(hit)) expect(allowed.has(key)).toBe(true);
    }
  });
});

describe('MCP tools: @policy is surfaced to the AI agent (no DB)', () => {
  // buildSchemaContext is pure, so this needs no container. `@policy:` tags
  // are advisory business rules for the agent (never enforced by kozou — hard
  // access control is the schema author's Postgres row-level security). These
  // tests prove the tags flow through to the tool output, including the
  // empty-array case for an object that carries none.
  const raw: RawIntrospection = {
    serverVersion: '16.2',
    introspectedAt: '2026-01-01T00:00:00.000Z',
    schemas: ['public'],
    enums: [],
    functions: [],
    tables: [
      {
        schema: 'public',
        name: 'orders',
        comment: 'Order records.\n@policy: status may not change in production',
        primaryKey: ['id'],
        foreignKeys: [],
        checks: [],
        indexes: [],
        rowCountEstimate: null,
        columns: [
          {
            name: 'id',
            dataType: 'uuid',
            udtName: 'uuid',
            nullable: false,
            defaultExpr: null,
            comment: null,
            position: 1,
          },
          {
            name: 'status',
            dataType: 'text',
            udtName: 'text',
            nullable: false,
            defaultExpr: null,
            comment: 'Order status.\n@policy: only support may set it to refunded',
            position: 2,
          },
        ],
      },
    ],
    views: [
      {
        schema: 'public',
        name: 'vw_orders',
        comment: 'Order listing.\n@policy: internal use only',
        columns: [
          {
            name: 'id',
            dataType: 'uuid',
            udtName: 'uuid',
            nullable: false,
            defaultExpr: null,
            comment: null,
            position: 1,
          },
        ],
        underlyingTables: [{ schema: 'public', name: 'orders' }],
        definition: 'SELECT id FROM orders',
      },
    ],
  };

  it('describe_table surfaces table- and column-level @policy', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(r.policy).toEqual(['status may not change in production']);
    expect(r.columns.find((c) => c.name === 'status')!.policy).toEqual([
      'only support may set it to refunded',
    ]);
    // A column with no @policy: surfaces an empty array.
    expect(r.columns.find((c) => c.name === 'id')!.policy).toEqual([]);
  });

  it('describe_view surfaces view-level @policy', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = describeView({ qualifiedName: 'public.vw_orders' }, ctx);
    expect(r.policy).toEqual(['internal use only']);
  });

  it('get_concept_context surfaces the VIEW @policy as policies', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = getConceptContext({ name: 'vw_orders' }, ctx);
    expect(r.policies).toEqual(['internal use only']);
  });

  it('tolerates a context built before the policy field existed', async () => {
    const ctx = await buildSchemaContext({ raw });
    // `policy` is optional on the context types, so a context produced by an
    // older @kozou/core may omit it entirely. Strip it and confirm the tools
    // fall back to empty arrays rather than emitting `undefined`.
    type MaybePolicy = { policy?: string[]; policies?: string[] };
    for (const t of ctx.tables) {
      delete (t as MaybePolicy).policy;
      for (const c of t.columns) delete (c as MaybePolicy).policy;
    }
    for (const v of ctx.views) {
      delete (v as MaybePolicy).policy;
      for (const c of v.columns) delete (c as MaybePolicy).policy;
    }
    for (const c of ctx.concepts) delete (c as MaybePolicy).policies;

    expect(describeTable({ qualifiedName: 'public.orders' }, ctx).policy).toEqual([]);
    expect(describeView({ qualifiedName: 'public.vw_orders' }, ctx).policy).toEqual([]);
    expect(getConceptContext({ name: 'vw_orders' }, ctx).policies).toEqual([]);
  });

  it('describe_table / describe_view annotate privileges in privilege-aware mode', async () => {
    const role = 'analyst';
    const privRaw = {
      ...raw,
      tables: [
        {
          ...raw.tables[0]!,
          privileges: { role, select: true, insert: false, update: false, delete: false },
          columns: raw.tables[0]!.columns.map((c) => ({
            ...c,
            privileges: { insert: false, update: false },
          })),
        },
      ],
      views: [
        {
          ...raw.views[0]!,
          privileges: { role, select: true, insert: false, update: false, delete: false },
        },
      ],
    };
    const ctx = await buildSchemaContext({ raw: privRaw, privilegeDisplay: 'annotate' });

    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.privileges).toEqual({
      role,
      select: true,
      insert: false,
      update: false,
      delete: false,
    });
    const status = t.columns.find((c) => c.name === 'status')!;
    expect(status.insertable).toBe(false);
    expect(status.updatable).toBe(false);

    const v = describeView({ qualifiedName: 'public.vw_orders' }, ctx);
    expect(v.privileges).toEqual({
      role,
      select: true,
      insert: false,
      update: false,
      delete: false,
    });
  });

  it('describe_table omits privileges in schema-wide mode (default)', async () => {
    const ctx = await buildSchemaContext({ raw });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.privileges).toBeUndefined();
    expect(t.columns.find((c) => c.name === 'status')!.insertable).toBeUndefined();
  });

  // Row-level security signal. Surfaced unconditionally
  // (unlike the opt-in privilege mode): a boolean + advisory note, never the
  // policy expressions.
  const withRls = (rowSecurity: {
    enabled: boolean;
    forced: boolean;
    hasPolicies: boolean;
    deniedCommands?: RlsCommand[];
  }): RawIntrospection => ({
    ...raw,
    tables: [{ ...raw.tables[0]!, rowSecurity: { deniedCommands: [], ...rowSecurity } }],
  });

  it('describe_table surfaces rowSecurity with an advisory note when RLS is on', async () => {
    const ctx = await buildSchemaContext({
      raw: withRls({ enabled: true, forced: false, hasPolicies: true }),
    });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.rowSecurity).toMatchObject({ enabled: true, forced: false, hasPolicies: true });
    expect(t.rowSecurity!.note).toMatch(/row-level security is enabled/i);
    expect(t.rowSecurity!.note).toMatch(/do not assume a result is complete/i);
  });

  it('describe_table names the commands no permissive policy covers', async () => {
    const ctx = await buildSchemaContext({
      raw: withRls({
        enabled: true,
        forced: false,
        hasPolicies: true,
        deniedCommands: ['insert', 'update', 'delete'],
      }),
    });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.rowSecurity!.deniedCommands).toEqual(['insert', 'update', 'delete']);
    expect(t.rowSecurity!.note).toContain('insert, update and delete');
    expect(t.rowSecurity!.note).toMatch(/whatever privileges have been granted/i);
    // The shape of the refusal, which is the part an agent cannot observe: a
    // refused UPDATE reports success and touches nothing — and so does an
    // INSERT that writes no row, because the raise happens per written row.
    expect(t.rowSecurity!.note).toMatch(/matches no rows instead of failing/i);
    expect(t.rowSecurity!.note).toMatch(/only once it writes a row/i);
    expect(t.rowSecurity!.note).not.toMatch(/a refused INSERT raises/i);
  });

  it('describe_table still reads a context compiled before deniedCommands existed', async () => {
    // Contexts are serialized and reused, so an older one arrives without the
    // field. The type requires it, which is why the older shape has to be built
    // by deleting it here.
    const legacy = withRls({ enabled: true, forced: false, hasPolicies: true });
    delete (legacy.tables[0]!.rowSecurity! as { deniedCommands?: unknown }).deniedCommands;
    const ctx = await buildSchemaContext({ raw: legacy });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.rowSecurity!.deniedCommands).toBeUndefined();
    // The rest of the signal survives; only the per-command sentence is absent,
    // since nothing is known about which commands are refused.
    expect(t.rowSecurity!.note).toMatch(/row-level security is enabled/i);
    expect(t.rowSecurity!.note).not.toMatch(/no permissive policy covers/i);
    // And the output still validates: the field is optional on the wire for
    // exactly this case.
    expect(describeTableOutputSchema.safeParse(t).success).toBe(true);
  });

  it('describe_table says nothing about denied commands when there are none', async () => {
    const ctx = await buildSchemaContext({
      raw: withRls({ enabled: true, forced: false, hasPolicies: true, deniedCommands: [] }),
    });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.rowSecurity!.deniedCommands).toEqual([]);
    expect(t.rowSecurity!.note).not.toMatch(/no permissive policy covers/i);
  });

  it('describe_table flags default-deny when RLS is on but no policy exists', async () => {
    const ctx = await buildSchemaContext({
      raw: withRls({ enabled: true, forced: false, hasPolicies: false }),
    });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.rowSecurity).toMatchObject({ enabled: true, hasPolicies: false });
    expect(t.rowSecurity!.note).toMatch(/default-deny/i);
  });

  it('describe_table notes forced RLS (applies to the owner too)', async () => {
    const ctx = await buildSchemaContext({
      raw: withRls({ enabled: true, forced: true, hasPolicies: true }),
    });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.rowSecurity!.forced).toBe(true);
    expect(t.rowSecurity!.note).toMatch(/owner/i);
  });

  it('describe_table surfaces rowSecurity (no note) when RLS is off', async () => {
    const ctx = await buildSchemaContext({
      raw: withRls({ enabled: false, forced: false, hasPolicies: false }),
    });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.rowSecurity).toEqual({
      enabled: false,
      forced: false,
      hasPolicies: false,
      deniedCommands: [],
    });
    expect(t.rowSecurity!.note).toBeUndefined();
  });

  it('describe_table never leaks a policy expression', async () => {
    // The fixture has no expression to leak, but assert the surface shape never
    // grows an expression-bearing field even when RLS is fully on.
    const ctx = await buildSchemaContext({
      raw: withRls({ enabled: true, forced: true, hasPolicies: true }),
    });
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(Object.keys(t.rowSecurity!).sort()).toEqual(
      ['deniedCommands', 'enabled', 'forced', 'hasPolicies', 'note'].sort(),
    );
  });

  it('describe_table omits rowSecurity for a context built before the field existed', async () => {
    const ctx = await buildSchemaContext({ raw });
    type MaybeRls = { rowSecurity?: unknown };
    for (const t of ctx.tables) delete (t as MaybeRls).rowSecurity;
    const t = describeTable({ qualifiedName: 'public.orders' }, ctx);
    expect(t.rowSecurity).toBeUndefined();
  });
});

describe('MCP tools: get_concept_context join suggestions (no DB)', () => {
  // buildSchemaContext is pure, so this needs no container. These tests lock the
  // concept join surface end to end: real FK-derived ON conditions (no
  // `<fk_column>` placeholder) and the FK COMMENT surfaced as the join purpose.
  const raw: RawIntrospection = {
    serverVersion: '16.2',
    introspectedAt: '2026-01-01T00:00:00.000Z',
    schemas: ['public'],
    enums: [],
    functions: [],
    tables: [
      {
        schema: 'public',
        name: 'customers',
        comment: null,
        primaryKey: ['id'],
        foreignKeys: [],
        checks: [],
        indexes: [],
        rowCountEstimate: null,
        columns: [
          {
            name: 'id',
            dataType: 'uuid',
            udtName: 'uuid',
            nullable: false,
            defaultExpr: null,
            comment: null,
            position: 1,
          },
        ],
      },
      {
        schema: 'public',
        name: 'orders',
        comment: null,
        primaryKey: ['id'],
        foreignKeys: [
          {
            name: 'orders_customer_id_fkey',
            columns: ['customer_id'],
            referencedSchema: 'public',
            referencedTable: 'customers',
            referencedColumns: ['id'],
            onDelete: 'NO ACTION',
            onUpdate: 'NO ACTION',
            comment: 'the customer who placed the order',
          },
        ],
        checks: [],
        indexes: [],
        rowCountEstimate: null,
        columns: [
          {
            name: 'id',
            dataType: 'uuid',
            udtName: 'uuid',
            nullable: false,
            defaultExpr: null,
            comment: null,
            position: 1,
          },
          {
            name: 'customer_id',
            dataType: 'uuid',
            udtName: 'uuid',
            nullable: false,
            defaultExpr: null,
            comment: null,
            position: 2,
          },
        ],
      },
    ],
    views: [
      {
        schema: 'public',
        name: 'vw_orders',
        comment: 'Orders with their customer.',
        columns: [
          {
            name: 'id',
            dataType: 'uuid',
            udtName: 'uuid',
            nullable: false,
            defaultExpr: null,
            comment: null,
            position: 1,
          },
        ],
        underlyingTables: [
          { schema: 'public', name: 'orders' },
          { schema: 'public', name: 'customers' },
        ],
        definition: 'SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id',
      },
    ],
  };

  it('surfaces the real FK ON condition and the FK COMMENT as purpose', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = getConceptContext({ name: 'vw_orders' }, ctx);
    expect(r.joinSuggestions).toEqual([
      {
        table: 'public.customers',
        on: 'orders.customer_id = customers.id',
        purpose: 'the customer who placed the order',
      },
    ]);
    // The old unresolved placeholder must not reappear.
    expect(r.joinSuggestions[0]!.on).not.toContain('<fk_column>');
  });
});

describe('MCP search_schema (no DB)', () => {
  // buildSchemaContext is pure, so ranking / snippet / filter behavior is
  // asserted here without a container. A two-schema billing fixture with a
  // native enum, @ai notes, and a long comment exercises every hit kind.
  const raw: RawIntrospection = {
    serverVersion: '16.2',
    introspectedAt: '2026-01-01T00:00:00.000Z',
    schemas: ['public', 'billing'],
    enums: [{ schema: 'public', name: 'order_status', values: ['pending', 'shipped', 'delivered'] }],
    functions: [],
    tables: [
      {
        schema: 'public',
        name: 'invoices',
        comment:
          'Customer invoices issued for each order.\n@ai: join to payments via invoice_id to reconcile.',
        primaryKey: ['id'],
        foreignKeys: [],
        checks: [],
        indexes: [],
        rowCountEstimate: null,
        columns: [
          { name: 'id', dataType: 'uuid', udtName: 'uuid', nullable: false, defaultExpr: null, comment: null, position: 1 },
          { name: 'status', dataType: 'public.order_status', udtName: 'order_status', nullable: false, defaultExpr: null, comment: 'Lifecycle state of the invoice.', position: 2 },
          { name: 'total_amount', dataType: 'numeric', udtName: 'numeric', nullable: false, defaultExpr: null, comment: 'The grand total the customer owes.', position: 3 },
          {
            name: 'memo',
            dataType: 'text',
            udtName: 'text',
            nullable: true,
            defaultExpr: null,
            comment:
              'This column stores the reconciliation memo that finance uses when the amount disputed by the customer must be investigated further.',
            position: 4,
          },
          {
            name: 'audit_note',
            dataType: 'text',
            udtName: 'text',
            nullable: true,
            defaultExpr: null,
            // Deliberately messy whitespace (newlines + runs of spaces) around
            // the searched term, to exercise collapse-then-window index integrity.
            comment:
              'First line of the audit note.\n\n    The   escalation    keyword RECONCILE appears here after messy whitespace.',
            position: 5,
          },
        ],
      },
      {
        schema: 'billing',
        name: 'payments',
        comment: 'Payments received against invoices.',
        primaryKey: ['id'],
        foreignKeys: [],
        checks: [],
        indexes: [],
        rowCountEstimate: null,
        columns: [
          { name: 'id', dataType: 'uuid', udtName: 'uuid', nullable: false, defaultExpr: null, comment: null, position: 1 },
        ],
      },
    ],
    views: [
      {
        schema: 'public',
        name: 'vw_unpaid_invoices',
        comment: 'Invoices with an outstanding balance.\n@ai: start here for dunning workflows.',
        columns: [
          { name: 'id', dataType: 'uuid', udtName: 'uuid', nullable: false, defaultExpr: null, comment: null, position: 1 },
        ],
        underlyingTables: [{ schema: 'public', name: 'invoices' }],
        definition: 'SELECT id FROM invoices',
      },
    ],
  };

  it('ranks an exact table-name match first and returns hits by descending score', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'invoices' }, ctx);
    expect(r.hits.length).toBeGreaterThan(1);
    expect(r.hits[0]!.kind).toBe('table');
    expect(r.hits[0]!.ref).toBe('public.invoices');
    expect(r.hits[0]!.matchedField).toBe('name');
    for (let i = 1; i < r.hits.length; i++) {
      expect(r.hits[i]!.score).toBeLessThanOrEqual(r.hits[i - 1]!.score);
    }
  });

  it('prefers the @ai note (aiDescription) over the plain comment body', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'payments', kinds: ['table'] }, ctx);
    const invoice = r.hits.find((h) => h.ref === 'public.invoices');
    // "payments" appears in both the full comment body and the @ai line; the
    // higher-weighted aiDescription wins (one hit per object).
    expect(invoice).toBeDefined();
    expect(invoice!.matchedField).toBe('aiDescription');
  });

  it('matches a native enum type by one of its members', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'shipped', kinds: ['enum'] }, ctx);
    const enumHit = r.hits.find((h) => h.ref === 'public.order_status');
    expect(enumHit).toBeDefined();
    expect(enumHit!.kind).toBe('enum');
    expect(enumHit!.matchedField).toBe('enumValue');
    expect(enumHit!.snippet).toBe('shipped');
  });

  it('windows a long comment snippet and elides both ends', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'disputed', kinds: ['column'] }, ctx);
    const memo = r.hits.find((h) => h.ref === 'public.invoices.memo');
    expect(memo).toBeDefined();
    expect(memo!.matchedField).toBe('description');
    expect(memo!.snippet.startsWith('…')).toBe(true);
    expect(memo!.snippet.endsWith('…')).toBe(true);
    expect(memo!.snippet).toContain('disputed');
    expect(memo!.snippet.length).toBeLessThan(
      'This column stores the reconciliation memo that finance uses when the amount disputed by the customer must be investigated further.'
        .length,
    );
  });

  it('honors the kinds filter', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'invoices', kinds: ['view'] }, ctx);
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits.every((h) => h.kind === 'view')).toBe(true);
    expect(r.hits.some((h) => h.ref === 'public.vw_unpaid_invoices')).toBe(true);
  });

  it('honors the schema filter', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'payments', schema: 'billing' }, ctx);
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits.every((h) => h.ref.startsWith('billing.'))).toBe(true);
  });

  it('caps results at limit and reports truncation', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'invoice', limit: 1 }, ctx);
    expect(r.hits).toHaveLength(1);
    expect(r.truncated).toBe(true);
  });

  it('returns no hits and truncated=false when nothing matches', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'zzzznotfound' }, ctx);
    expect(r.hits).toEqual([]);
    expect(r.truncated).toBe(false);
    expect(r.query).toBe('zzzznotfound');
  });

  it('is case-insensitive', async () => {
    const ctx = await buildSchemaContext({ raw });
    const upper = searchSchema({ query: 'INVOICES', kinds: ['table'] }, ctx);
    expect(upper.hits.some((h) => h.ref === 'public.invoices')).toBe(true);
  });

  it('rejects invalid arguments with an actionable McpToolError', async () => {
    const ctx = await buildSchemaContext({ raw });
    expect(() => searchSchema({ query: '' }, ctx)).toThrow(McpToolError);
    expect(() => searchSchema({ query: '' }, ctx)).toThrow(/invalid arguments/);
    // A non-integer limit is advertised as integer/minimum but still guarded.
    expect(() => searchSchema({ query: 'x', limit: 1.5 }, ctx)).toThrow(McpToolError);
  });

  it('draws every snippet from the object documentation (metadata provenance)', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'grand total', kinds: ['column'] }, ctx);
    const total = r.hits.find((h) => h.ref === 'public.invoices.total_amount');
    expect(total).toBeDefined();
    expect(total!.matchedField).toBe('description');
    // The snippet is a slice of the column's COMMENT — nothing else.
    expect('The grand total the customer owes.').toContain(total!.snippet.replace(/…/g, ''));
  });

  it('collapses whitespace before windowing and keeps the match aligned', async () => {
    const ctx = await buildSchemaContext({ raw });
    const r = searchSchema({ query: 'reconcile', kinds: ['column'] }, ctx);
    const note = r.hits.find((h) => h.ref === 'public.invoices.audit_note');
    expect(note).toBeDefined();
    expect(note!.matchedField).toBe('description');
    // Original-case text at the correct index survives the collapse...
    expect(note!.snippet).toContain('RECONCILE');
    // ...and the collapse actually happened (no newlines / no space runs).
    expect(note!.snippet).not.toContain('\n');
    expect(note!.snippet).not.toMatch(/ {2,}/);
  });

  describe('a query of several words', () => {
    it('keeps to the phrase hits when the whole query is found somewhere', async () => {
      const ctx = await buildSchemaContext({ raw });
      // "customer invoices" is in the table's COMMENT. Two of its columns say
      // "customer" and would join a word search through the table's name.
      const r = searchSchema({ query: 'customer invoices' }, ctx);
      expect(r.matchedBy).toBe('phrase');
      expect(r.hits.map((h) => h.ref)).toEqual(['public.invoices']);
    });

    it('falls back to the objects containing every word, a column by its table name too', async () => {
      const ctx = await buildSchemaContext({ raw });
      // "invoices" is only in the table's name; the column's COMMENT says "invoice".
      const r = searchSchema({ query: 'invoices status' }, ctx);
      expect(r.matchedBy).toBe('words');
      expect(r.hits.map((h) => h.ref)).toEqual(['public.invoices.status']);
      expect(r.hits[0]!.matchedField).toBe('name');
      expect(r.hits[0]!.snippet).toBe('status');
    });

    it('does not depend on the order of the words, their case, or the kind of space', async () => {
      const ctx = await buildSchemaContext({ raw });
      for (const query of ['status invoices', 'INVOICES Status', 'invoices\u3000status', ' invoices\n status ']) {
        const r = searchSchema({ query }, ctx);
        expect(r.matchedBy, query).toBe('words');
        expect(r.hits.map((h) => h.ref), query).toEqual(['public.invoices.status']);
      }
    });

    it('finds an identifier whose words are joined by an underscore', async () => {
      const ctx = await buildSchemaContext({ raw });
      const r = searchSchema({ query: 'order status' }, ctx);
      expect(r.matchedBy).toBe('words');
      expect(r.hits.map((h) => h.ref)).toContain('public.order_status');
    });

    it('does not return a column that has none of the words itself', async () => {
      const ctx = await buildSchemaContext({ raw });
      // Both words are in the view's name, so its `id` column has them only
      // through the view, which is already a hit.
      const r = searchSchema({ query: 'unpaid invoices' }, ctx);
      expect(r.matchedBy).toBe('words');
      expect(r.hits.map((h) => h.ref)).toEqual(['public.vw_unpaid_invoices']);
    });

    it('ranks an object named by the words above a column that has some of them', async () => {
      const ctx = await buildSchemaContext({
        raw: {
          ...raw,
          views: [
            {
              schema: 'public',
              name: 'vw_customer_lifetime_value',
              comment: null,
              columns: [
                { name: 'customer_id', dataType: 'uuid', udtName: 'uuid', nullable: false, defaultExpr: null, comment: null, position: 1 },
              ],
              underlyingTables: [{ schema: 'public', name: 'invoices' }],
              definition: 'SELECT id AS customer_id FROM invoices',
            },
          ],
        },
      });
      const r = searchSchema({ query: 'customer lifetime value' }, ctx);
      expect(r.matchedBy).toBe('words');
      expect(r.hits.map((h) => h.ref)).toEqual([
        'public.vw_customer_lifetime_value',
        'public.vw_customer_lifetime_value.customer_id',
      ]);
    });

    it('requires every word', async () => {
      const ctx = await buildSchemaContext({ raw });
      const r = searchSchema({ query: 'invoice zzzznotfound' }, ctx);
      expect(r).toEqual({
        query: 'invoice zzzznotfound',
        matchedBy: 'words',
        truncated: false,
        hits: [],
      });
    });

    it('reports the field that contains the most of the words', async () => {
      const ctx = await buildSchemaContext({ raw });
      // The name alone is the higher-scoring field, but only the COMMENT has both.
      const r = searchSchema({ query: 'payments against', kinds: ['table'] }, ctx);
      expect(r.matchedBy).toBe('words');
      expect(r.hits.map((h) => h.ref)).toEqual(['billing.payments']);
      expect(r.hits[0]!.matchedField).toBe('description');
      expect(r.hits[0]!.snippet).toBe('Payments received against invoices.');
    });

    it('ranks, limits, and filters word hits like phrase hits', async () => {
      const ctx = await buildSchemaContext({ raw });
      const all = searchSchema({ query: 'the invoices' }, ctx);
      expect(all.matchedBy).toBe('words');
      expect(all.hits.length).toBeGreaterThan(2);
      const scores = all.hits.map((h) => h.score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));

      const one = searchSchema({ query: 'the invoices', limit: 1 }, ctx);
      expect(one.truncated).toBe(true);
      expect(one.hits).toEqual(all.hits.slice(0, 1));

      expect(searchSchema({ query: 'the invoices', schema: 'billing' }, ctx).hits).toEqual([]);
      const refs = (schema?: string) =>
        searchSchema({ query: 'invoices payments', schema }, ctx).hits.map((h) => h.ref);
      expect(refs()).toEqual(expect.arrayContaining(['billing.payments', 'public.invoices']));
      expect(refs('billing')).toEqual(['billing.payments']);

      // The phrase is in a table's COMMENT, but only columns were asked for.
      const columns = searchSchema({ query: 'customer invoices', kinds: ['column'] }, ctx);
      expect(columns.matchedBy).toBe('words');
      expect(columns.hits.map((h) => h.ref).sort()).toEqual([
        'public.invoices.memo',
        'public.invoices.total_amount',
      ]);
    });

    it('leaves a query of one word, or of more than eight, to the phrase search', async () => {
      const ctx = await buildSchemaContext({ raw });
      const eight = 'customer amount memo column reconciliation finance investigated disputed';
      const inMemo = searchSchema({ query: eight }, ctx);
      expect(inMemo.matchedBy).toBe('words');
      expect(inMemo.hits.map((h) => h.ref)).toEqual(['public.invoices.memo']);
      // A repeated word is not counted twice.
      expect(searchSchema({ query: `${eight} MEMO` }, ctx).hits).toEqual(inMemo.hits);

      for (const query of [`${eight} further`, 'zzzznotfound', 'memo memo', '   ']) {
        const r = searchSchema({ query }, ctx);
        expect(r.matchedBy, query).toBe('phrase');
        expect(r.hits, query).toEqual([]);
      }
    });

    it('decides that two words are the same the way the search matches them', async () => {
      // Case-insensitive matching treats U+017F (long s) as "s", and keeps U+0130
      // (dotted capital I) apart from "i" + U+0307, which is what it lower-cases to.
      const ctx = await buildSchemaContext({
        raw: { ...raw, tables: [{ ...raw.tables[0]!, name: 'x_\u0130', comment: null, columns: [] }] },
      });
      for (const query of ['\u0130 i\u0307 x', 'i\u0307 \u0130 x']) {
        expect(searchSchema({ query, kinds: ['table'] }, ctx).hits, query).toEqual([]);
      }
      for (const query of ['x \u0130', '\u0130 x']) {
        expect(searchSchema({ query, kinds: ['table'] }, ctx).hits, query).toHaveLength(1);
      }
      expect(searchSchema({ query: 'statu\u017f status' }, ctx).matchedBy).toBe('phrase');
      // A word contained in another is still a word of its own.
      expect(searchSchema({ query: 'statu status' }, ctx).matchedBy).toBe('words');
    });

    it('leaves a query with a word of more than 200 characters to the phrase search', async () => {
      const ctx = await buildSchemaContext({ raw });
      expect(searchSchema({ query: `memo ${'x'.repeat(200)}` }, ctx).matchedBy).toBe('words');
      const r = searchSchema({ query: `memo ${'x'.repeat(201)}` }, ctx);
      expect(r.matchedBy).toBe('phrase');
      expect(r.hits).toEqual([]);
    });

    it('does not fail on a huge word when the phrase search did not', async () => {
      // The regex engine refuses the first word on its own ("regular expression too
      // large"). It does not refuse the whole phrase as long as every text searched
      // is Latin-1, as in this schema, because the phrase also has a character that
      // is not. Such a query must still end with no hits, not with that error.
      const ctx = await buildSchemaContext({ raw });
      const r = searchSchema({ query: `${'x'.repeat(32768)} \u732b` }, ctx);
      expect(r.matchedBy).toBe('phrase');
      expect(r.hits).toEqual([]);
    });
  });
});
