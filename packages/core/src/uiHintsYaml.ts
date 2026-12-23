// Parses the text of a UI hints file without ever repeating it.
//
// Hints are not secret, but `uiHints.path` can point at the wrong file, such as
// kozou.config.yaml, which holds `database.url` and the JWT secret. The `yaml`
// package quotes the source in what it reports: an excerpt of the offending
// line and often the line above it, the name of an alias, or a mapping key. So
// none of its text is passed on. A problem found while parsing is named by its
// error code; one found while converting to plain values has no code, and is
// described by a fixed sentence.

import {
  isAlias,
  isCollection,
  isNode,
  isPair,
  isScalar,
  LineCounter,
  parseDocument,
  type Document,
  type Node,
} from 'yaml';

export type UIHintsYamlIssue = { path: string; message: string; line?: number };

export type UIHintsYaml =
  | { ok: true; value: unknown }
  /** `summary` is safe to print, like everything in `issues`. */
  | { ok: false; summary: string; issues: UIHintsYamlIssue[] };

const UNRESOLVED_ALIAS =
  'an alias (`*name`) has no anchor (`&name`) before it ' +
  '(quote the value if it is meant to start with "*")';
const STRINGIFIED_KEY =
  'a mapping key that is not a plain value (such as a mapping or list) will be turned into a string ' +
  '(quote the value if it is meant to start with "{" or "[")';

// `yaml` throws these without a code. Its text is compared with these openings
// and never shown, so one it rewords falls back to the general sentence.
const CONVERSION_PROBLEMS: [opening: string, problem: string][] = [
  ['Unresolved alias', UNRESOLVED_ALIAS],
  ['Excessive alias count', 'the aliases (`*name`) expand to too many values'],
  ['Merge sources must be', 'the value of a merge key (`<<`) is not a mapping or a list of mappings'],
  ['Ordered maps must not', 'an ordered map (`!!omap`) contains the same key more than once'],
  ['Maximum call stack size', 'the YAML is nested too deeply'],
];

/** @param fileLabel names the file in a warning. */
export function parseUIHintsYaml(content: string, fileLabel: string): UIHintsYaml {
  const lineCounter = new LineCounter();
  const place = (offset: number | undefined): { at: string; line?: number } => {
    if (offset === undefined || offset < 0) return { at: '' };
    const { line, col } = lineCounter.linePos(offset);
    return { at: ` at line ${line}, column ${col}`, line };
  };

  let watched: Watched | undefined;
  try {
    // `logLevel: 'error'` stops toJS() from emitting its own warning, which
    // quotes the key. Not 'silent': that also hides a second document.
    const doc = parseDocument(content, { prettyErrors: false, lineCounter, logLevel: 'error' });
    if (doc.errors.length > 0) {
      const issues = doc.errors.map((e) => {
        const { at, line } = place(e.pos[0]);
        return { path: '<yaml>', message: `${e.code}${at}`, line };
      });
      return { ok: false, summary: `${issues.length} issue(s)`, issues };
    }
    watched = watch(doc);
    return { ok: true, value: doc.toJS() };
  } catch (thrown) {
    const text = thrown instanceof Error ? thrown.message : '';
    const problem =
      CONVERSION_PROBLEMS.find(([opening]) => text.startsWith(opening))?.[1] ??
      'the YAML could not be turned into values';
    const alias = problem === UNRESOLVED_ALIAS ? watched?.unresolvedAlias : undefined;
    const { at, line } = place(alias?.range?.[0]);
    const message = `${problem}${at}`;
    return { ok: false, summary: message, issues: [{ path: '<yaml>', message, line }] };
  } finally {
    const key = watched?.stringifiedKey;
    if (key !== undefined) {
      process.emitWarning(`${STRINGIFIED_KEY}${place(key.range?.[0]).at} of ${fileLabel}`, {
        type: 'YAMLWarning',
      });
    }
  }
}

type Watched = {
  /** The first alias with no anchor before it. */
  unresolvedAlias?: Node;
  /** Set by `doc.toJS()`: the first key it turned into a string. */
  stringifiedKey?: Node;
};

/**
 * Find where the two problems `doc.toJS()` reports with no position are.
 *
 * Which keys become strings depends on the map they are in and on what an alias
 * stands for, so rather than repeat the rule this notes the key whose
 * `toString()` the conversion calls, which it does for that purpose only.
 */
function watch(doc: Document.Parsed): Watched {
  const watched: Watched = {};
  const anchors = new Set<string>();
  const keys: Node[] = [];
  for (const item of nodesOf(doc)) {
    if (isAlias(item)) {
      if (!anchors.has(item.source)) watched.unresolvedAlias ??= item;
    } else if ((isScalar(item) || isCollection(item)) && item.anchor !== undefined) {
      anchors.add(item.anchor);
    } else if (isPair(item) && isNode(item.key)) {
      if (!isScalar(item.key) || typeof item.key.value === 'object') keys.push(item.key);
    }
  }
  for (const key of keys) {
    key.toString = (...args: unknown[]): string => {
      // Only the first call matters. The rest go straight to the package, so
      // however deep a key is nested, this adds one call to the stack. A key
      // nested as deep as the stack only just allows can be refused for it.
      for (const other of keys) Reflect.deleteProperty(other, 'toString');
      const text = (key.toString as (...args: unknown[]) => string)(...args);
      watched.stringifiedKey = key; // Not reached if the conversion fails here.
      return text;
    };
  }
  return watched;
}

// Every node and pair, in the order they are written. Not `visit()`, which
// recurses: a file nested as deep as `yaml` can still convert must not run out
// of stack here instead.
function* nodesOf(doc: Document.Parsed): Generator<unknown> {
  const pending: unknown[] = [doc.contents];
  while (pending.length > 0) {
    const item = pending.pop();
    yield item;
    if (isPair(item)) {
      pending.push(item.value, item.key);
    } else if (isCollection(item)) {
      for (let i = item.items.length - 1; i >= 0; i--) pending.push(item.items[i]);
    }
  }
}
