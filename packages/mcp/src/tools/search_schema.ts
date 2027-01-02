import { ZodError } from 'zod';
import type { ColumnContext, SchemaContext } from '@kozou/core';
import { McpToolError } from '../errors.js';
import {
  searchSchemaInputSchema,
  type SearchSchemaHit,
  type SearchSchemaInput,
  type SearchSchemaKind,
  type SearchSchemaMatchedBy,
  type SearchSchemaMatchedField,
  type SearchSchemaOutput,
} from '../schemas/search_schema.js';

// Selective metadata search over the already-built SchemaContext. This is a
// pure function over the in-memory cache: it reads no rows, runs no new
// introspection, and reaches nothing but the documentation the describe tools
// already expose. It is the connective tissue between `list_*` (enumerate all)
// and `describe_*` (one named object): "which objects relate to X?".
//
// Concepts are deliberately not a hit kind in this first cut. In v0.1 every
// concept is a view (1:1), so a view hit already surfaces the same object, and
// `get_concept_context` takes the hit's `ref` (`schema.name`) as its `name` — a
// separate concept hit would only duplicate the discovery signal.
// Concept-exclusive text (example queries, join meanings) is a natural follow-up.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const SNIPPET_PAD = 40;

// The word search runs only for a query of 2 to MAX_WORDS distinct words, none
// longer than MAX_WORD_LENGTH. The first bound caps the work per object whatever
// the length of the query; the second keeps each word's pattern far below the
// size at which the regex engine refuses it. A query over a bound is not cut
// down to fit: the hits would then be reported as containing every word while
// ignoring the rest.
const MAX_WORDS = 8;
const MAX_WORD_LENGTH = 200;

// An identifier/label match is more specific than a prose match; an enum member
// is a fairly specific hit too. Weights are advisory ranking, not a contract.
const FIELD_WEIGHT: Record<SearchSchemaMatchedField, number> = {
  name: 10,
  label: 8,
  enumValue: 7,
  aiDescription: 6,
  description: 5,
  policy: 4,
};

// What a word scores in the name of a column's table or view; the column's own
// fields can score the same word higher. Less than a name of its own, so that a
// view called `vw_customer_lifetime_value` ranks above its `customer_id` column
// for "customer lifetime value".
const RELATION_WEIGHT = 5;

// Long prose fields get a windowed snippet; short fields are returned whole.
const LONG_FIELDS: ReadonlySet<SearchSchemaMatchedField> = new Set<SearchSchemaMatchedField>([
  'description',
  'aiDescription',
  'policy',
]);

// A word char, for the word-boundary bonus (Unicode letters/numbers).
const WORD_CHAR = /[\p{L}\p{N}]/u;

// Escape regex metacharacters so the query matches literally (e.g. "a.b" is a
// dot, not a wildcard).
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface Candidate {
  field: SearchSchemaMatchedField;
  text: string;
}

interface Match {
  field: SearchSchemaMatchedField;
  snippet: string;
  score: number;
}

/** One searchable object: what a hit on it reports, and the text it is found by. */
interface SearchNode {
  kind: SearchSchemaKind;
  ref: string;
  label: string;
  candidates: Candidate[];
  /** For a column, the name of its table or view. Only the word search reads it. */
  relation?: string;
}

/** A query (or one word of it) with its precompiled case-insensitive matcher. */
interface Term {
  matcher: RegExp;
  lower: string;
}

function toTerm(text: string): Term {
  return { matcher: new RegExp(escapeRegExp(text), 'iu'), lower: text.toLowerCase() };
}

/** The distinct words of a query, or null when it is not a query the word search
 *  takes. `\s` covers the ideographic space (U+3000). Two words are the same when
 *  the matcher of one matches the whole of the other: comparing lower-cased
 *  copies would disagree with the search about characters such as U+0130, and the
 *  result would then depend on the order of the words. */
function toWords(query: string): Term[] | null {
  const words: Term[] = [];
  for (const text of query.split(/\s+/)) {
    if (text === '') continue;
    if (text.length > MAX_WORD_LENGTH) return null;
    if (words.some((w) => w.matcher.exec(text)?.[0].length === text.length)) continue;
    if (words.length === MAX_WORDS) return null;
    words.push(toTerm(text));
  }
  return words.length < 2 ? null : words;
}

/** Locate a term (a precompiled case-insensitive matcher) in `flat` and
 *  score the match quality: whole-field equality > prefix > word-boundary
 *  start > mid-word. The index refers to the ORIGINAL `flat` (matching on a
 *  lower-cased copy would drift for characters whose lowercase changes length,
 *  e.g. U+0130), so the snippet slice and the boundary char stay aligned. */
function findMatch(
  term: Term,
  flat: string,
): { index: number; length: number; bonus: number } | null {
  const m = term.matcher.exec(flat);
  if (m === null) return null;
  const index = m.index;
  let bonus = 0;
  if (flat.toLowerCase() === term.lower) bonus = 5;
  else if (index === 0) bonus = 3;
  else if (!WORD_CHAR.test(flat[index - 1] ?? '')) bonus = 1;
  return { index, length: m[0].length, bonus };
}

function makeSnippet(
  field: SearchSchemaMatchedField,
  flat: string,
  index: number,
  matchLen: number,
): string {
  if (!LONG_FIELDS.has(field)) return flat;
  const start = Math.max(0, index - SNIPPET_PAD);
  const end = Math.min(flat.length, index + matchLen + SNIPPET_PAD);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

/** A candidate's text as it is searched: prose has its whitespace collapsed. */
function flatten(c: Candidate): string {
  return LONG_FIELDS.has(c.field) ? c.text.replace(/\s+/g, ' ').trim() : c.text.trim();
}

/** The single best-scoring field among a node's candidates (one hit per node). */
function matchPhrase(query: Term, node: SearchNode): Match | null {
  let best: Match | null = null;
  for (const c of node.candidates) {
    const flat = flatten(c);
    if (!flat) continue;
    const found = findMatch(query, flat);
    if (!found) continue;
    const score = FIELD_WEIGHT[c.field] + found.bonus;
    if (best === null || score > best.score) {
      best = { field: c.field, snippet: makeSnippet(c.field, flat, found.index, found.length), score };
    }
  }
  return best;
}

/** Match a node that contains every word, in any order and in any of its fields.
 *  A column also counts the words in the name of its table or view, so
 *  "orders status" finds `orders.status`; at least one word must be the column's
 *  own, or every column of `order_items` would answer "order items".
 *
 *  The score is the sum of each word's best field. The field reported is the one
 *  that contains the most of the words (then the higher-scoring one), because
 *  that is the one that shows why the object matched. */
function matchAllWords(words: Term[], node: SearchNode): Match | null {
  const fields = node.candidates.map((c) => ({
    field: c.field,
    flat: flatten(c),
    words: 0,
    score: 0,
    at: null as { index: number; length: number } | null,
  }));
  let score = 0;
  for (const word of words) {
    let best = 0;
    if (node.relation !== undefined) {
      const found = findMatch(word, node.relation);
      if (found) best = RELATION_WEIGHT + found.bonus;
    }
    for (const f of fields) {
      const found = findMatch(word, f.flat);
      if (!found) continue;
      const fieldScore = FIELD_WEIGHT[f.field] + found.bonus;
      f.words += 1;
      f.score += fieldScore;
      if (f.at === null || found.index < f.at.index) f.at = found;
      if (fieldScore > best) best = fieldScore;
    }
    // Every weight is positive, so 0 means the word was not found.
    if (best === 0) return null;
    score += best;
  }
  let shown: (typeof fields)[number] | null = null;
  for (const f of fields) {
    if (f.at === null) continue;
    if (
      shown === null ||
      f.words > shown.words ||
      (f.words === shown.words && f.score > shown.score)
    ) {
      shown = f;
    }
  }
  if (shown === null || shown.at === null) return null;
  return {
    field: shown.field,
    snippet: makeSnippet(shown.field, shown.flat, shown.at.index, shown.at.length),
    score,
  };
}

/** Searchable fields of a column, shared by table and view columns. */
function columnCandidates(col: ColumnContext): Candidate[] {
  const cands: Candidate[] = [
    { field: 'name', text: col.name },
    { field: 'label', text: col.label },
  ];
  if (col.description) cands.push({ field: 'description', text: col.description });
  if (col.aiDescription) cands.push({ field: 'aiDescription', text: col.aiDescription });
  for (const p of col.policy ?? []) cands.push({ field: 'policy', text: p });
  for (const v of col.enumValues ?? []) cands.push({ field: 'enumValue', text: v });
  return cands;
}

export function searchSchema(input: SearchSchemaInput, ctx: SchemaContext): SearchSchemaOutput {
  let parsed: SearchSchemaInput;
  try {
    parsed = searchSchemaInputSchema.parse(input);
  } catch (err) {
    // Turn a validation failure into an actionable, leak-safe message (built
    // only from fixed text) so an agent can self-correct, rather than letting
    // the raw ZodError fall through to the dispatcher's generic "tool failed".
    if (err instanceof ZodError) {
      throw new McpToolError(
        'search_schema: invalid arguments. Requires a non-empty "query" string; ' +
          'optional "schema" (string), "kinds" (a non-empty array of ' +
          'table|column|view|function|enum), and "limit" (a positive integer).',
      );
    }
    throw err;
  }
  const limit = Math.min(parsed.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const kindFilter = parsed.kinds ? new Set<SearchSchemaKind>(parsed.kinds) : null;

  const wantKind = (k: SearchSchemaKind): boolean => kindFilter === null || kindFilter.has(k);
  const inSchema = (s: string): boolean => parsed.schema === undefined || s === parsed.schema;

  const nodes: SearchNode[] = [];
  const push = (
    kind: SearchSchemaKind,
    ref: string,
    label: string,
    candidates: Candidate[],
    relation?: string,
  ): void => {
    nodes.push({ kind, ref, label, candidates, relation });
  };

  // Tables and their columns.
  if (wantKind('table') || wantKind('column')) {
    for (const t of ctx.tables) {
      if (!inSchema(t.schema)) continue;
      if (wantKind('table')) {
        const cands: Candidate[] = [
          { field: 'name', text: t.name },
          { field: 'label', text: t.label },
        ];
        if (t.description) cands.push({ field: 'description', text: t.description });
        if (t.aiDescription) cands.push({ field: 'aiDescription', text: t.aiDescription });
        for (const p of t.policy ?? []) cands.push({ field: 'policy', text: p });
        push('table', t.qualifiedName, t.label, cands);
      }
      if (wantKind('column')) {
        for (const col of t.columns) {
          push('column', `${t.qualifiedName}.${col.name}`, col.label, columnCandidates(col), t.name);
        }
      }
    }
  }

  // Views and their columns. A view's `purpose` is reported under `description`.
  if (wantKind('view') || wantKind('column')) {
    for (const v of ctx.views) {
      if (!inSchema(v.schema)) continue;
      if (wantKind('view')) {
        const cands: Candidate[] = [
          { field: 'name', text: v.name },
          { field: 'label', text: v.label },
        ];
        if (v.description) cands.push({ field: 'description', text: v.description });
        if (v.purpose) cands.push({ field: 'description', text: v.purpose });
        if (v.aiDescription) cands.push({ field: 'aiDescription', text: v.aiDescription });
        for (const p of v.policy ?? []) cands.push({ field: 'policy', text: p });
        push('view', v.qualifiedName, v.label, cands);
      }
      if (wantKind('column')) {
        for (const col of v.columns) {
          push('column', `${v.qualifiedName}.${col.name}`, col.label, columnCandidates(col), v.name);
        }
      }
    }
  }

  // Exposed RPC functions.
  if (wantKind('function')) {
    for (const fn of ctx.functions ?? []) {
      if (!inSchema(fn.schema)) continue;
      const cands: Candidate[] = [
        { field: 'name', text: fn.name },
        { field: 'label', text: fn.label },
      ];
      if (fn.description) cands.push({ field: 'description', text: fn.description });
      if (fn.aiDescription) cands.push({ field: 'aiDescription', text: fn.aiDescription });
      for (const p of fn.policy ?? []) cands.push({ field: 'policy', text: p });
      push('function', fn.qualifiedName, fn.label, cands);
    }
  }

  // Enum types (name, description, and members).
  if (wantKind('enum')) {
    for (const e of ctx.enums) {
      if (!inSchema(e.schema)) continue;
      const cands: Candidate[] = [{ field: 'name', text: e.name }];
      if (e.description) cands.push({ field: 'description', text: e.description });
      for (const v of e.values) cands.push({ field: 'enumValue', text: v });
      push('enum', `${e.schema}.${e.name}`, e.name, cands);
    }
  }

  const collect = (match: (node: SearchNode) => Match | null): SearchSchemaHit[] => {
    const found: SearchSchemaHit[] = [];
    for (const node of nodes) {
      const m = match(node);
      if (m) {
        found.push({
          kind: node.kind,
          ref: node.ref,
          label: node.label,
          matchedField: m.field,
          snippet: m.snippet,
          score: m.score,
        });
      }
    }
    return found;
  };

  // The whole query first, as one substring. Only when nothing at all contains
  // it (within the requested schema and kinds) does a multi-word query fall back
  // to the objects containing every word: a query that finds something as a
  // phrase keeps exactly those hits. Each matcher is compiled once per search,
  // not per candidate, which bounds the regex cost on large schemas.
  const phrase = toTerm(parsed.query);
  let matchedBy: SearchSchemaMatchedBy = 'phrase';
  let hits = collect((node) => matchPhrase(phrase, node));
  if (hits.length === 0) {
    const words = toWords(parsed.query);
    if (words !== null) {
      matchedBy = 'words';
      hits = collect((node) => matchAllWords(words, node));
    }
  }

  // Rank: score desc, then ref then kind ascending for a stable, deterministic
  // order (two objects can share neither ref nor kind, so this is a total order).
  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0) ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0),
  );

  return {
    query: parsed.query,
    matchedBy,
    truncated: hits.length > limit,
    hits: hits.slice(0, limit),
  };
}
