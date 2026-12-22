// Parses the text of kozou.config.yaml without ever repeating it.
//
// The file is where `database.url` and the JWT secret live, and the `yaml`
// package quotes the source in what it reports: an excerpt of the offending
// line (and often the line above it), and in several messages the tag, alias,
// directive or scalar itself. Its `parse()` also hands warnings straight to
// `process.emitWarning`, so they reach stderr without passing through this CLI
// at all. None of that text is passed on. A problem is described by a fixed
// sentence chosen from the error *code*, plus the line and column, so a message
// the package adds or rewords later cannot bring the file's contents back.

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
  type YAMLError,
} from 'yaml';

type YamlProblemCode = YAMLError['code'];

// Exhaustive over the codes `yaml` declares, so one added by an upgrade fails
// the type check instead of falling through to the generic sentence unnoticed.
const PROBLEMS: Record<YamlProblemCode, string> = {
  ALIAS_PROPS: 'an alias (`*name`) cannot have a tag or an anchor',
  BAD_ALIAS:
    'an anchor (`&name`) or alias (`*name`) has an empty name or one ending in ":" ' +
    '(quote the value if it is meant to start with "&" or "*")',
  BAD_COLLECTION_TYPE: 'a tag does not match the kind of value it is on',
  BAD_DIRECTIVE: 'a "%" directive is not valid or not supported',
  BAD_DQ_ESCAPE:
    'a double-quoted value contains an invalid escape sequence ' +
    '(write "\\\\" for a backslash, or use single quotes)',
  BAD_INDENT: 'the indentation is wrong, or a bracket or quoted value is not closed',
  BAD_PROP_ORDER: 'a tag or anchor is placed before the indicator it must follow',
  BAD_SCALAR_START: 'an unquoted value starts with a reserved character (quote the value)',
  BLOCK_AS_IMPLICIT_KEY:
    'a mapping or list starts where a plain value is expected ' +
    '(quote the value if it contains ": ")',
  BLOCK_IN_FLOW: 'an indented block is used inside brackets or braces',
  DUPLICATE_KEY: 'a mapping key appears more than once',
  IMPOSSIBLE: 'the YAML could not be read',
  KEY_OVER_1024_CHARS:
    'the ":" after a mapping key is more than 1024 characters from where the key starts',
  MISSING_CHAR:
    'something required is missing (such as a closing quote or bracket, a comma, ' +
    'a ":" after a key, a space, or the "---" that ends "%" directives)',
  MULTILINE_IMPLICIT_KEY: 'a mapping key spans more than one line, or its ":" is missing',
  MULTIPLE_ANCHORS: 'a value has more than one anchor',
  MULTIPLE_DOCS: 'the file contains more than one YAML document (a "---" or "..." line separates them)',
  MULTIPLE_TAGS: 'a value has more than one tag',
  NON_STRING_KEY: 'a mapping key is not a string',
  RESOURCE_EXHAUSTION: 'the YAML is nested too deeply',
  TAB_AS_INDENT: 'a tab is used for indentation (use spaces)',
  TAG_RESOLVE_FAILED:
    'a tag (`!name`) is not supported or does not fit the value it is on ' +
    '(quote the value if it is meant to start with "!")',
  UNEXPECTED_TOKEN:
    'there is unexpected text (quote the value if it contains characters special to YAML)',
};

const UNRESOLVED_ALIAS =
  'an alias (`*name`) has no anchor (`&name`) before it ' +
  '(quote the value if it is meant to start with "*")';
const STRINGIFIED_KEY =
  'a mapping key that is not a plain value (such as a mapping or list) will be turned into a string ' +
  '(quote the value if it is meant to start with "{" or "[")';
const UNREADABLE = 'the YAML could not be turned into values';

// `yaml` finds these only while converting to plain values, and throws them
// without a code. Its text is compared with these openings and never shown; one
// it rewords falls back to UNREADABLE.
const CONVERSION_PROBLEMS: [opening: string, problem: string][] = [
  ['Unresolved alias', UNRESOLVED_ALIAS],
  ['Excessive alias count', 'the aliases (`*name`) expand to too many values'],
  ['Merge sources must be', 'the value of a merge key (`<<`) is not a mapping or a list of mappings'],
  ['Ordered maps must not', 'an ordered map (`!!omap`) contains the same key more than once'],
  ['Maximum call stack size', PROBLEMS.RESOURCE_EXHAUSTION],
];

/** The config text is not usable YAML. The message carries no part of it. */
export class ConfigYamlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigYamlError';
  }
}

/**
 * Parse the config text into plain values, as `yaml`'s own `parse()` does: the
 * first error is thrown, and warnings go to `process.emitWarning`.
 *
 * @param filePath named in warnings. An error does not need it: the
 *   KozouConfigError it becomes carries the path.
 */
export function parseConfigYaml(content: string, filePath: string): unknown {
  const lineCounter = new LineCounter();
  const describe = (problem: string, offset: number | undefined): string => {
    if (offset === undefined || offset < 0) return problem;
    const { line, col } = lineCounter.linePos(offset);
    return `${problem} at line ${line}, column ${col}`;
  };
  const warn = (message: string, code?: string): void => {
    process.emitWarning(`${message} of ${filePath}`, { type: 'YAMLWarning', code });
  };

  let failure: string;
  let doc: Document.Parsed | undefined;
  try {
    // `logLevel: 'error'` stops toJS() from emitting its own warning, which
    // quotes the key. Not 'silent': that also hides a second document.
    doc = parseDocument(content, { prettyErrors: false, lineCounter, logLevel: 'error' });
    for (const warning of doc.warnings) {
      warn(describe(problemFor(warning.code), warning.pos[0]), warning.code);
    }
    const error = doc.errors[0];
    if (error === undefined) {
      const stringified = watchStringifiedKeys(doc);
      try {
        return doc.toJS();
      } finally {
        const key = stringified();
        if (key !== undefined) warn(describe(STRINGIFIED_KEY, key.range?.[0]));
      }
    }
    failure = describe(problemFor(error.code), error.pos[0]);
  } catch (thrown) {
    // What was thrown is dropped, not attached as `cause`: its message is text
    // from the package, and anything that prints the error whole prints causes.
    failure = conversionProblem(thrown);
    if (failure === UNRESOLVED_ALIAS && doc !== undefined) {
      failure = describe(failure, firstUnresolvedAlias(doc)?.range?.[0]);
    }
  }
  throw new ConfigYamlError(failure);
}

function problemFor(code: YamlProblemCode): string {
  // The fallback is for a `yaml` newer than the one these types came from.
  return (PROBLEMS as Partial<Record<string, string>>)[code] ?? PROBLEMS.IMPOSSIBLE;
}

function conversionProblem(thrown: unknown): string {
  const text = thrown instanceof Error ? thrown.message : '';
  return CONVERSION_PROBLEMS.find(([opening]) => text.startsWith(opening))?.[1] ?? UNREADABLE;
}

/**
 * Watch for the first key `doc.toJS()` turns into a string because its value is
 * not a plain one. Which keys those are depends on the map they are in and on what an
 * alias stands for, so rather than repeat the rule this notes the key whose
 * `toString()` the conversion calls, which it does for that purpose only.
 */
function watchStringifiedKeys(doc: Document.Parsed): () => Node | undefined {
  let first: Node | undefined;
  for (const item of nodesOf(doc)) {
    if (!isPair(item) || !isNode(item.key)) continue;
    const key = item.key;
    if (isScalar(key) && typeof key.value !== 'object') continue;
    const original = key.toString.bind(key) as (...args: unknown[]) => string;
    key.toString = (...args: unknown[]): string => {
      if (first !== undefined) return original(...args);
      first = key;
      try {
        return original(...args);
      } catch (err) {
        first = undefined; // The conversion fails here, so no string was made.
        throw err;
      }
    };
  }
  return () => first;
}

function firstUnresolvedAlias(doc: Document.Parsed): Node | undefined {
  const anchors = new Set<string>();
  for (const item of nodesOf(doc)) {
    if (isAlias(item)) {
      if (!anchors.has(item.source)) return item;
    } else if ((isScalar(item) || isCollection(item)) && item.anchor !== undefined) {
      anchors.add(item.anchor);
    }
  }
  return undefined;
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
