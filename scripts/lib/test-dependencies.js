'use strict';

const { posix: path } = require('node:path');

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const RESOLUTION_SUFFIXES = ['.js', '.json', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];
const BACKEND_PATH = /^(?:(?:src|shared|engines|scripts|tests)\/|[^/]+$)/;
const GLOBAL_INPUTS = new Set([
  'package.json', 'package-lock.json', 'config.example.json', 'ecosystem.config.cjs',
  'scripts/test.js', 'scripts/lib/test-dependencies.js',
  'tests/quiet-console.js', 'tests/isolated-data-root.js', 'tests/skip-fsync.js',
]);

/** @typedef {{ kind: 'word' | 'string' | 'punctuation' | 'value', value: string }} Token */

const WORD = /#?[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/uy;
const NUMBER = /(?:\d[\w.]*|\.\d[\w.]*)/y;
const SPACE = /\s+/y;
const LINE = /[^\r\n\u2028\u2029]*/y;
const QUOTED = /"(?:[^"\\\r\n]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\r\n]|\\(?:\r\n|[\s\S]))*'/y;
const TEMPLATE_CHUNK = /(?:[^\\`$]|\$(?!\{)|\\(?:\r\n|[\s\S]))*/y;
const REGEX = /\/(?:\\[^\r\n\u2028\u2029]|\[(?:\\[^\r\n\u2028\u2029]|[^\]\\\r\n\u2028\u2029])*\]|[^/\\[\r\n\u2028\u2029])+\/[a-z]*/y;
const PUNCTUATION = /\?\.|\+\+|--|=>|\.\.\.|[^]/y;
const BEFORE_EXPRESSION = /^(?:return|throw|case|yield|await|delete|void|typeof|new|in|instanceof|else|do)$/;
const CONTROL = /^(?:if|while|for|with|switch|catch)$/;

function matchAt(pattern, text, offset) {
  pattern.lastIndex = offset;
  return pattern.exec(text)?.[0];
}

function decodeString(text) {
  const escapes = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  return text.replace(/\\(\r\n|[\r\n\u2028\u2029]|x[\da-f]{2}|u[\da-f]{4}|u\{[\da-f]+\}|[0-3][0-7]{0,2}|[4-7][0-7]?|[^])/gi,
    (_, escape) => {
      if (escape in escapes) return escapes[escape];
      if (/^[\r\n\u2028\u2029]/.test(escape)) return '';
      if (/^[0-7]/.test(escape)) return String.fromCharCode(parseInt(escape, 8));
      if (escape.length === 1) return escape;
      const point = parseInt(escape.slice(escape[1] === '{' ? 2 : 1), 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : escape;
    });
}

/** @returns {Token[]} */
function tokenize(text) {
  /** @type {Token[]} */
  const tokens = [];
  let offset = text.startsWith('#!') ? matchAt(LINE, text, 0).length : 0;

  // Each template substitution has its own lexical context. Braces inside
  // strings, comments and regexes never end a substitution.
  function scan(substitution = false) {
    const parens = [];
    const braces = [];
    const classHeads = [];
    let brackets = 0;
    let regexAllowed = true;
    let statement = !substitution;
    let functionIndex = -1;
    let functionExpression = false;
    let asyncStatement = false;
    let functionBody;
    let previousEnd = offset;
    while (offset < text.length) {
      const space = matchAt(SPACE, text, offset);
      if (space) { offset += space.length; continue; }
      if (text.startsWith('//', offset)) { offset += matchAt(LINE, text, offset).length; continue; }
      if (text.startsWith('/*', offset)) {
        const end = text.indexOf('*/', offset + 2);
        offset = end < 0 ? text.length : end + 2;
        continue;
      }
      if (substitution && text[offset] === '}' && !braces.length) { offset++; return; }

      const previous = tokens.at(-1);
      const beforePrevious = tokens.at(-2);
      const followsFunction = functionBody;
      functionBody = undefined;
      const lineBreak = /[\r\n\u2028\u2029]/.test(text.slice(previousEnd, offset));
      const atStatement = statement || (lineBreak && !regexAllowed);
      const declaration = atStatement || previous?.value === 'export' ||
        (previous?.value === 'default' && beforePrevious?.value === 'export');
      const quoted = matchAt(QUOTED, text, offset);
      const regex = regexAllowed && text[offset] === '/' && matchAt(REGEX, text, offset);
      const word = matchAt(WORD, text, offset);
      const number = matchAt(NUMBER, text, offset);
      const classHead = classHeads.at(-1);
      const depth = parens.length + braces.length + brackets;
      let classBody;
      // An extends expression may contain its own braces, including a nested class.
      if (classHead?.depth === depth && text[offset] === '{') classBody = classHeads.pop();
      else if (classHead?.index === tokens.length - 1 && !word) classHeads.pop();
      if (text[offset] === '`') {
        offset++;
        let chunk = matchAt(TEMPLATE_CHUNK, text, offset);
        offset += chunk.length;
        if (text[offset] === '`') {
          tokens.push({ kind: 'string', value: decodeString(chunk.replace(/\r\n?/g, '\n')) });
        } else {
          while (text.startsWith('${', offset)) {
            tokens.push({ kind: 'value', value: '' });
            offset += 2;
            scan(true);
            chunk = matchAt(TEMPLATE_CHUNK, text, offset);
            offset += chunk.length;
          }
          tokens.push({ kind: 'value', value: '' });
        }
        if (text[offset] === '`') offset++;
        regexAllowed = statement = false;
        previousEnd = offset;
        continue;
      }
      const value = quoted || regex || word || number || matchAt(PUNCTUATION, text, offset);
      offset += value.length;
      previousEnd = offset;
      if (quoted || regex || number) {
        tokens.push(quoted ? { kind: 'string', value: decodeString(quoted.slice(1, -1)) } : { kind: 'value', value: '' });
        regexAllowed = statement = false;
      } else if (word) {
        if (value === 'function' && !isMemberOperator(previous)) {
          functionIndex = tokens.length;
          functionExpression = !(declaration || (previous?.kind === 'word' && previous.value === 'async' && asyncStatement));
        }
        if (value === 'class' && !isMemberOperator(previous)) {
          classHeads.push({ index: tokens.length, depth, declaration });
        }
        asyncStatement = value === 'async' && declaration;
        tokens.push({ kind: 'word', value });
        regexAllowed = (BEFORE_EXPRESSION.test(value) || (value === 'of' && parens.at(-1)?.control === 'for')) &&
          !isMemberOperator(previous);
        statement = /^(?:else|do|try|finally)$/.test(value) && !isMemberOperator(previous);
      } else {
        tokens.push({ kind: 'punctuation', value });
        if (value === '(') {
          const control = previous?.kind === 'word' && CONTROL.test(previous.value) && !isMemberOperator(beforePrevious);
          const forAwait = previous?.value === 'await' && beforePrevious?.value === 'for';
          // A function head is function, an optional *, and an optional name.
          let head = tokens.length - 2;
          if (tokens[head]?.kind === 'word' && tokens[head].value !== 'function') head--;
          if (tokens[head]?.kind === 'punctuation' && tokens[head].value === '*') head--;
          const body = functionIndex >= 0 && head === functionIndex ? (functionExpression ? 'expression' : 'declaration') : undefined;
          parens.push({ control: control ? previous.value : forAwait ? 'for' : '', body });
        }
        const closed = value === ')' ? parens.pop() : undefined;
        functionBody = closed?.body;
        if (value === '[') brackets++;
        if (value === ']') brackets--;
        if (value === '{') {
          braces.push(classBody ? classBody.declaration : followsFunction ? followsFunction === 'declaration' :
            statement || (previous?.kind === 'punctuation' && previous.value === ')'));
        }
        const endsStatement = value === ')' ? Boolean(closed?.control) : value === '}' && braces.pop();
        regexAllowed = endsStatement || !/^(?:\)|\]|\}|\.|\?\.|\+\+|--)$/.test(value);
        statement = endsStatement || value === ';' ||
          (value === '{' && Boolean(classBody || followsFunction || previous?.value === '=>' || braces.at(-1)));
      }
    }
  }

  scan();
  return tokens;
}

function isMemberOperator(token) {
  return token?.kind === 'punctuation' && (token.value === '.' || token.value === '?.');
}

function localImports(file, text) {
  const tokens = tokenize(text);
  const imports = [];
  const paths = [];
  const is = (index, kind, value) => tokens[index]?.kind === kind && tokens[index].value === value;
  const punct = (index, value) => is(index, 'punctuation', value);
  const word = (index, value) => is(index, 'word', value);
  const skipOptional = index => punct(index, '?.') ? index + 1 : index;
  function addImport(index) {
    if (tokens[index]?.kind === 'string' && /^\.\.?\//.test(tokens[index].value)) imports.push(tokens[index].value);
  }
  function addCallImport(open) {
    if (punct(open + 2, ')') || punct(open + 2, ',')) addImport(open + 1);
  }
  function addFilePath(open) {
    if (!word(open + 1, '__dirname')) return;
    const parts = [];
    let index = open + 2;
    while (punct(index, ',') && !punct(index + 1, ')')) {
      const part = tokens[index + 1];
      if (part?.kind !== 'string' || path.isAbsolute(part.value)) return;
      parts.push(part.value);
      index += 2;
    }
    if (parts.length && (punct(index, ')') || (punct(index, ',') && punct(index + 1, ')')))) {
      paths.push(path.join(path.dirname(file), ...parts));
    }
  }

  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].kind !== 'word' || isMemberOperator(tokens[index - 1]) || word(index - 1, 'new')) continue;
    const next = index + 1;
    if (word(index, 'import') && punct(next, '(')) addCallImport(next);
    else if (word(index, 'require')) {
      const open = skipOptional(next);
      if (punct(open, '(')) addCallImport(open);
      if (punct(next, '.') || punct(next, '?.')) {
        const methodOpen = skipOptional(next + 2);
        if (word(next + 1, 'resolve') && punct(methodOpen, '(')) addCallImport(methodOpen);
      }
    } else if (word(index, 'path') && (punct(next, '.') || punct(next, '?.'))) {
      const open = skipOptional(next + 2);
      if (punct(open, '(') && (word(next + 1, 'join') || word(next + 1, 'resolve'))) addFilePath(open);
    } else if (word(index, 'import') || word(index, 'export')) {
      let cursor = next;
      if (word(index, 'import')) {
        if (tokens[cursor]?.kind === 'string') { addImport(cursor); continue; }
        if (tokens[cursor]?.kind === 'word') {
          cursor++;
          if (punct(cursor, ',')) cursor++;
        }
      }
      if (punct(cursor, '{')) {
        while (++cursor < tokens.length && !punct(cursor, '}')) {
          if (punct(cursor, '{') || punct(cursor, ';')) break;
        }
        if (!punct(cursor++, '}')) continue;
      } else if (punct(cursor, '*')) {
        cursor++;
        if (word(cursor, 'as') && tokens[cursor + 1]?.kind === 'word') cursor += 2;
      } else if (word(index, 'export')) continue;
      if (word(cursor, 'from')) addImport(cursor + 1);
    }
  }
  return { imports, paths };
}

function resolveLocal(from, specifier, files) {
  const target = path.normalize(path.join(path.dirname(from), specifier));
  return [target, ...RESOLUTION_SUFFIXES.map(ext => target + ext),
    ...RESOLUTION_SUFFIXES.map(ext => path.join(target, 'index' + ext))].find(file => files.has(file));
}

/**
 * Follow the reverse graph of static relative imports. Return no selection
 * when a backend input has unknown impact, even if another change has matches.
 * Inventory paths include deleted files so stale literal imports still resolve.
 */
function selectChangedTests(changed, testFiles, inventory, readText) {
  const tests = new Set(testFiles);
  const files = new Set(inventory);
  const reverse = new Map();
  const inputs = changed.filter(file => BACKEND_PATH.test(file) && (SOURCE_FILE.test(file) ||
    GLOBAL_INPUTS.has(file) || /^(?:scripts|tests|src|shared|engines)\//.test(file)));
  if (!inputs.length || inputs.some(file => GLOBAL_INPUTS.has(file))) return [];

  for (const file of files) {
    if (!SOURCE_FILE.test(file) || !BACKEND_PATH.test(file)) continue;
    const text = readText(file);
    if (text == null) continue;
    const { imports, paths } = localImports(file, text);
    const resolved = imports.map(specifier => resolveLocal(file, specifier, files));
    for (const dependency of [...resolved, ...paths]) {
      if (!files.has(dependency)) continue;
      if (!reverse.has(dependency)) reverse.set(dependency, new Set());
      reverse.get(dependency).add(file);
    }
  }

  const selected = new Set();
  for (const input of inputs) {
    const reachable = new Set([input]);
    let matched = false;
    for (const file of reachable) {
      if (tests.has(file)) {
        selected.add(file);
        matched = true;
      }
      for (const importer of reverse.get(file) || []) reachable.add(importer);
    }
    if (!matched) return [];
  }
  return [...selected].sort();
}

module.exports = { selectChangedTests };
