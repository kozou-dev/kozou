// `uiHints.path` can point at the wrong file, such as kozou.config.yaml, which
// holds the database password and the JWT secret. So nothing reported about a
// YAML mistake in a hints file may repeat what it says. In most inputs here the
// marker is where the `yaml` package's own message, or the excerpt it appends,
// would quote it.

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { KozouUIHintsError, loadUIHints } from '../src/loadUIHints.js';
import { parseUIHintsYaml } from '../src/uiHintsYaml.js';

const MARK = 'Zq7KxW';
const FILE = 'wrong-file.yaml';
const DB = `database:\n  url: "postgres://u:${MARK}@db:5432/app"\n`;
// The value starts at line 5, column 13.
const secret = (value: string): string => `${DB}auth:\n  jwt:\n    secret: ${value}\n`;

type Outcome = { error?: KozouUIHintsError; warnings: string[]; reported: string };

// `reported` is all that a logger could print: hidden fields and nested errors
// of what was thrown, and every argument of each warning. The path of the
// temporary folder is replaced: the error carries it, and its random name can
// contain two characters of the marker in a row.
async function load(content: string): Promise<Outcome> {
  const dir = await mkdtemp(join(tmpdir(), 'kozou-ui-hints-'));
  const file = join(dir, FILE);
  await writeFile(file, content, 'utf8');
  const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
  const error = await loadUIHints(file).then(
    () => undefined,
    (e: unknown) => e as KozouUIHintsError,
  );
  const warnings = spy.mock.calls.map(([message]) => String(message));
  const reported = inspect([error, spy.mock.calls], {
    showHidden: true,
    depth: Infinity,
  }).replaceAll(dir, '<dir>');
  spy.mockRestore();
  return { error, warnings, reported };
}

// Any two characters of the marker in a row, since a message can quote only the
// start of a value. Stack frames are left out: they hold the checkout's path.
function expectNoneOfTheFile(reported: string): void {
  const text = reported.replaceAll(/^\s*at .*$/gm, '');
  for (let i = 0; i + 2 <= MARK.length; i++) expect(text).not.toContain(MARK.slice(i, i + 2));
}

afterEach(() => {
  vi.restoreAllMocks();
});

const PARSE_ERRORS: [label: string, content: string, message: string, line: number][] = [
  ['a repeated key', `${DB}  url: ${MARK}\n`, 'DUPLICATE_KEY at line 3, column 3', 3],
  ['a mistake on the line after a secret', `${DB}database: {}\n`, 'DUPLICATE_KEY at line 3, column 1', 3],
  ['an escape sequence', secret(`"\\x${MARK}"`), 'BAD_DQ_ESCAPE at line 5, column 14', 5],
  ['an unknown tag handle', secret(`!${MARK}!x v`), 'TAG_RESOLVE_FAILED at line 5, column 13', 5],
  ['a second document', `${DB}---\n${DB}`, 'MULTIPLE_DOCS at line 3, column 1', 3],
];

const ALIAS = 'an alias (`*name`) has no anchor (`&name`) before it';
const KEY = 'a mapping key that is not a plain value';

// Found by `yaml` only while converting to values. It throws the alias's name,
// and the others with no name but no place either.
const CONVERSION_ERRORS: [label: string, content: string, says: string, line?: number][] = [
  ['an alias with no anchor', secret(`*${MARK}`), ALIAS, 5],
  ['an alias before its anchor', `x: 1\ny: *${MARK}\nz: &${MARK} 2\n`, ALIAS, 2],
  ['aliases that expand too far', `x: [&a ${MARK}${', *a'.repeat(101)}]`, 'the aliases (`*name`) expand to too many values'],
  ['a merge key whose value is not a mapping', `!!merge <<: ${MARK}\n`, 'the value of a merge key (`<<`) is not a mapping'],
  ['an ordered map with a repeated key', `x: !!omap [ { &k ${MARK}: 1 }, { *k : 2 } ]\n`, 'an ordered map (`!!omap`) contains the same key'],
  ['a key with no text form', `%YAML 1.1\n---\n? !!timestamp ${MARK}: !!set\n`, 'the YAML could not be turned into values'],
];

const WARNINGS: [label: string, content: string, at: string][] = [
  ['an unquoted {{ template }}', secret(`{{ ${MARK} }}`), 'line 5, column 14'],
  ['an alias to a list, used as a key', `${DB}x: &${MARK} [1]\ny: { *${MARK} : 2 }\n`, 'line 4, column 6'],
  ['a binary value used as a key', `{ !!binary ${MARK}== : 1 }\n`, 'line 1, column 12'],
  // A set and an ordered map keep a list as it is; only the last key counts.
  [
    'a list as a key, after lists in a set and an ordered map',
    `a: !!set { ? [${MARK}] }\nb: !!omap [ { [${MARK}]: 1 } ]\nc: { [${MARK}]: 1 }\n`,
    'line 3, column 6',
  ],
];

describe('a UI hints file that is not usable YAML', () => {
  it.each(PARSE_ERRORS)('reports %s by code and place, not the text', async (_label, content, message, line) => {
    const { error, reported } = await load(content);
    expect(error).toBeInstanceOf(KozouUIHintsError);
    expect(error?.message).toBe(`YAML parse error (${FILE}): 1 issue(s)`);
    expect(error?.issues).toEqual([{ path: '<yaml>', message, line }]);
    expectNoneOfTheFile(reported);
  });

  it('reports every mistake, not only the first', async () => {
    const { error, reported } = await load(`a: ${MARK}\na: 1\na: 2\n`);
    expect(error?.message).toBe(`YAML parse error (${FILE}): 2 issue(s)`);
    expect(error?.issues.map((i) => i.line)).toEqual([2, 3]);
    expectNoneOfTheFile(reported);
  });

  it.each(CONVERSION_ERRORS)('refuses %s, saying what in the message', async (_label, content, says, line) => {
    const { error, reported } = await load(content);
    expect(error).toBeInstanceOf(KozouUIHintsError);
    const [issue] = error?.issues ?? [];
    expect(issue?.message).toContain(says);
    expect(issue?.line).toBe(line);
    if (line !== undefined) expect(issue?.message).toContain(` at line ${line}, column `);
    // The commands print the message alone, so it has to say it too.
    expect(error?.message).toBe(`YAML parse error (${FILE}): ${issue?.message}`);
    expect(error).not.toHaveProperty('cause');
    expectNoneOfTheFile(reported);
  });

  it.each(WARNINGS)('warns once about %s, saying where but not the text', async (_label, content, at) => {
    const { error, warnings, reported } = await load(content);
    expect(error).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(KEY);
    expect(warnings[0]?.endsWith(` at ${at} of ${FILE}`)).toBe(true);
    expectNoneOfTheFile(reported);
  });

  it('warns about a key it turned into a string before the alias it refuses', async () => {
    const { error, warnings, reported } = await load(`x: {{ ${MARK} }}\ny: *${MARK}\n`);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(KEY);
    expect(error?.issues[0]?.line).toBe(2);
    expectNoneOfTheFile(reported);
  });

  it.each<[label: string, content: string]>([
    ['a hints file', 'tables:\n  t:\n    label: T\n'],
    ['anchors and aliases', 'x: &a { k: [1, 2] }\ny: *a\n'],
    ...WARNINGS.map(([label, content]): [string, string] => [label, content]),
  ])('reads %s as yaml does', (_label, content) => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    expect(parseUIHintsYaml(content, FILE)).toEqual({
      ok: true,
      value: parse(content, { logLevel: 'error' }),
    });
  });
});
