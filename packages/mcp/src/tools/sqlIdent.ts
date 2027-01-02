import { quoteIdent } from '@kozou/core';

// The keywords that PostgreSQL does not class as unreserved, from
// src/include/parser/kwlist.h. The list is the same in PostgreSQL 17 to 19, and
// PostgreSQL 16 has no others. A name that is a keyword only in some version is
// quoted for all: to quote a lower-case name changes nothing.
const KEYWORDS: ReadonlySet<string> = new Set(
  `
  all analyse analyze and any array as asc asymmetric authorization between bigint binary
  bit boolean both case cast char character check coalesce collate collation column
  concurrently constraint create cross current_catalog current_date current_role
  current_schema current_time current_timestamp current_user dec decimal default deferrable
  desc distinct do else end except exists extract false fetch float for foreign freeze from
  full grant greatest group grouping having ilike in initially inner inout int integer
  intersect interval into is isnull join json json_array json_arrayagg json_exists
  json_object json_objectagg json_query json_scalar json_serialize json_table json_value
  lateral leading least left like limit localtime localtimestamp merge_action national
  natural nchar none normalize not notnull null nullif numeric offset on only or order out
  outer overlaps overlay placing position precision primary real references returning right
  row select session_user setof similar smallint some substring symmetric system_user table
  tablesample then time timestamp to trailing treat trim true union unique user using values
  varchar variadic verbose when where window with xmlattributes xmlconcat xmlelement
  xmlexists xmlforest xmlnamespaces xmlparse xmlpi xmlroot xmlserialize xmltable
  `
    .trim()
    .split(/\s+/),
);

/** An identifier as `quote_ident` of PostgreSQL 17 to 19 writes it: quoted when
 *  it has a character other than a-z, 0-9 and `_`, starts with a digit, or is one
 *  of the keywords above. This is for SQL that an agent reads; `quoteIdent`,
 *  which always quotes, is for SQL that Kozou runs. */
export function sqlIdent(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) && !KEYWORDS.has(name) ? name : quoteIdent(name);
}
