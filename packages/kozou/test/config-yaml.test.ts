// The config file holds the database password and the JWT secret, so nothing
// reported about a YAML mistake in it may repeat what it says. In most inputs
// here the marker is where the `yaml` package's own message, or the excerpt it
// appends, would quote it; the rest are about what is said instead.

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { formatCliError } from '../src/cli-error.js';
import { KozouConfigError, loadConfig } from '../src/config.js';
import { parseConfigYaml } from '../src/config-yaml.js';

const MARK = 'Zq7KxW';
const FILE = '/srv/kozou.config.yaml';
const DB = `database:\n  url: "postgres://u:${MARK}@db:5432/app"\n`;
// The value starts at line 5, column 13.
const secret = (value: string): string => `${DB}auth:\n  jwt:\n    secret: ${value}\n`;

type Warning = { message: string; code: string | undefined };
type Outcome = { error?: Error; value?: unknown; warnings: Warning[]; reported: string };

// `reported` is all that a logger could print: hidden fields and nested errors
// of what was thrown, and every argument of each warning.
function run(content: string): Outcome {
  const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
  const outcome: { error?: Error; value?: unknown } = {};
  try {
    outcome.value = parseConfigYaml(content, FILE);
  } catch (err) {
    outcome.error = err as Error;
  }
  const warnings = spy.mock.calls.map(([message, options]) => ({
    message: String(message),
    code: (options as { code?: string } | undefined)?.code,
  }));
  const reported = inspect([outcome.error, spy.mock.calls], { showHidden: true, depth: Infinity });
  spy.mockRestore();
  return { ...outcome, warnings, reported };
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

const ERRORS: [label: string, content: string, says: string, at: string][] = [
  // The excerpt quotes the line, or the one above it.
  ['a repeated key', `${DB}  url: postgres://u:${MARK}@db/app\n`, 'appears more than once', 'line 3, column 3'],
  ['a mistake on the line after a secret', `${DB}database: {}\n`, 'appears more than once', 'line 3, column 1'],
  ['a missing closing quote', `database:\n  url: "postgres://u:${MARK}@db/app\n`, 'a closing quote', 'line 3, column 1'],
  ['a tab as indentation', `database:\n\turl: postgres://u:${MARK}@db/app\n`, 'a tab is used', 'line 2, column 1'],
  ['an unquoted value with ": "', secret(`${MARK}: x`), 'contains ": "', 'line 5, column 13'],
  ['an unquoted value starting with @', secret(`@${MARK}`), 'reserved character', 'line 5, column 13'],
  ['an unclosed brace', secret(`{${MARK}`), 'not closed', 'line 6, column 1'],
  ['text after a closing quote', secret(`"abc"${MARK}`), 'unexpected text', 'line 5, column 18'],
  ['a second document', `${DB}---\n${DB}`, 'more than one YAML document', 'line 3, column 1'],
  ['two anchors', secret(`&a &${MARK} v`), 'more than one anchor', 'line 5, column 16'],
  // The message itself quotes the file, with or without an excerpt.
  ['an escape sequence', secret(`"\\x${MARK}"`), 'escape sequence', 'line 5, column 14'],
  ['a value starting with |', secret(`|${MARK}`), 'unexpected text', 'line 5, column 14'],
  ['a value starting with *', secret(`*${MARK}`), 'has no anchor', 'line 5, column 13'],
  ['an unknown tag handle', secret(`!${MARK}!x v`), 'a tag (`!name`)', 'line 5, column 13'],
  ['a %YAML directive', `%YAML ${MARK}\n---\n${DB}`, '"%" directive', 'line 1, column 7'],
  // One code covers several mistakes, and the sentence has to be true of each.
  ['a missing closing bracket', `[1, ${MARK}`, 'a closing quote or bracket', 'line 1, column 11'],
  ['a directive with no "---" after it', `%YAML 1.2\n${DB}`, 'the "---" that ends', 'line 2, column 1'],
  ['a second document after "..."', `${DB}...\n${DB}`, '"---" or "..." line', 'line 4, column 1'],
  ['a tag its value does not fit', secret(`!!timestamp ${MARK}`), 'does not fit the value', 'line 5, column 13'],
  ['a short key far from its ":"', `"${MARK}"${' '.repeat(1024)}: 1\n`, 'from where the key starts', 'line 1, column 1'],
];

// Found by `yaml` only while converting to values, and thrown with no position.
const CONVERSION_ERRORS: [label: string, content: string, message: string][] = [
  [
    'aliases that expand too far',
    `x: [&a ${MARK}${', *a'.repeat(101)}]`,
    'the aliases (`*name`) expand to too many values',
  ],
  [
    'a merge key whose value is not a mapping',
    `!!merge <<: ${MARK}\n`,
    'the value of a merge key (`<<`) is not a mapping or a list of mappings',
  ],
  [
    'a merge key like that before an alias with no anchor',
    `!!merge <<: 1\ny: *${MARK}\n`,
    'the value of a merge key (`<<`) is not a mapping or a list of mappings',
  ],
  [
    'an ordered map with a repeated key',
    `x: !!omap [ { &k ${MARK}: 1 }, { *k : 2 } ]\n`,
    'an ordered map (`!!omap`) contains the same key more than once',
  ],
];

const WARNINGS: [label: string, content: string, says: string, at: string, code?: string][] = [
  ['an unknown tag before a secret', secret(`!vault ${MARK}`), 'a tag (`!name`)', 'line 5, column 13', 'TAG_RESOLVE_FAILED'],
  ['an unknown tag that is the secret', secret(`!${MARK}`), 'a tag (`!name`)', 'line 5, column 13', 'TAG_RESOLVE_FAILED'],
  ['an unknown directive', `%${MARK} x\n---\n${DB}`, '"%" directive', 'line 1, column 1', 'BAD_DIRECTIVE'],
  ['an anchor ending in ":"', secret(`&${MARK}: v`), 'ending in ":"', 'line 5, column 20', 'BAD_ALIAS'],
  // Reported by `yaml` only while converting to values, quoting the key.
  ['an unquoted {{ template }}', secret(`{{ ${MARK} }}`), 'a mapping key that is not a plain value', 'line 5, column 14'],
  ['an alias to a list, used as a key', `${DB}x: &${MARK} [1]\ny: { *${MARK} : 2 }\n`, 'a mapping key that is not a plain value', 'line 4, column 6'],
  ['a binary value used as a key', `{ !!binary ${MARK}== : 1 }\n`, 'a mapping key that is not a plain value', 'line 1, column 12'],
  // A set and an ordered map keep a list as it is; only the last key counts.
  [
    'a list as a key, after lists in a set and an ordered map',
    `a: !!set { ? [${MARK}] }\nb: !!omap [ { [${MARK}]: 1 } ]\nc: { [${MARK}]: 1 }\n`,
    'a mapping key that is not a plain value',
    'line 3, column 6',
  ],
];

describe('parseConfigYaml', () => {
  it.each(ERRORS)('refuses %s, saying what and where but not the text', (_label, content, says, at) => {
    const { error, reported } = run(content);
    expect(error).toBeDefined();
    expect(error?.message).toContain(says);
    expect(error?.message.slice(-` at ${at}`.length)).toBe(` at ${at}`);
    expect(error).not.toHaveProperty('cause');
    expectNoneOfTheFile(reported);
  });

  it.each(CONVERSION_ERRORS)('refuses %s, saying what', (_label, content, message) => {
    const { error, warnings, reported } = run(content);
    expect(error?.message).toBe(message);
    expect(error).not.toHaveProperty('cause');
    expect(warnings).toEqual([]);
    expectNoneOfTheFile(reported);
  });

  it('warns about a key it had to turn into a string before the alias it refuses', () => {
    const { error, warnings, reported } = run(`x: {{ ${MARK} }}\ny: *${MARK}\n`);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('a mapping key that is not a plain value');
    expect(error?.message).toContain('has no anchor');
    expect(error?.message).toContain(' at line 2, column 4');
    expectNoneOfTheFile(reported);
  });

  it('does not warn about a key it failed to turn into a string', () => {
    const { error, warnings } = run('%YAML 1.1\n---\n? !!timestamp k: !!set\n');
    expect(error?.message).toBe('the YAML could not be turned into values');
    expect(warnings.map((w) => w.code)).toEqual(['TAG_RESOLVE_FAILED', 'TAG_RESOLVE_FAILED']);
  });

  it('does not search the whole file again for each alias', () => {
    // 6,000 aliases over a file this size took seconds that way, and takes
    // milliseconds in one pass.
    const content = `x: [${Array(6000).fill('*missing').join(', ')}]\ny: [${'1, '.repeat(6000)}1]\n`;
    const started = performance.now();
    expect(run(content).error?.message).toContain(' at line 1, column 5');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it.each(WARNINGS)('warns about %s, saying what and where but not the text', (_label, content, says, at, code) => {
    const { error, warnings, reported } = run(content);
    expect(error).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain(says);
    const place = ` at ${at} of ${FILE}`;
    expect(warnings[0]?.message.slice(-place.length)).toBe(place);
    expect(warnings[0]?.code).toBe(code);
    expectNoneOfTheFile(reported);
  });

  it.each([
    ['an empty file', ''],
    ['only comments', '# nothing\n'],
    ['a plain config', DB],
    ['CRLF line endings', DB.replaceAll('\n', '\r\n')],
    ['anchors and aliases', `x: &a { k: [1, 2] }\ny: *a\n`],
    ['scalars of each type', 'a: 1\nb: true\nc: null\nd: 1.5\ne: "1"\nf: |\n  two\n  lines\n'],
  ])('reads %s as yaml does, with no warning', (_label, content) => {
    const { value, error, warnings } = run(content);
    expect(error).toBeUndefined();
    expect(value).toEqual(parse(content));
    expect(warnings).toEqual([]);
  });

  it.each(WARNINGS)('still reads the file as yaml does after warning about %s', (_label, content) => {
    expect(run(content).value).toEqual(parse(content, { logLevel: 'error' }));
  });
});

describe('loadConfig on a config file that is not valid YAML', () => {
  it('names the file, the place and the mistake, and nothing the file says', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'kozou-config-yaml-')), 'kozou.config.yaml');
    await writeFile(file, `${DB}  url: postgres://u:${MARK}@db/app\n`, 'utf8');
    const err = await loadConfig({ path: file, env: {} }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KozouConfigError);
    const detail = 'a mapping key appears more than once at line 3, column 3';
    expect((err as KozouConfigError).issues).toEqual([{ path: '<yaml>', message: detail }]);
    expect(formatCliError(err)).toBe(`Failed to parse kozou config: ${detail}\nloaded from: ${file}`);
  });
});
