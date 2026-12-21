// Minimal YAML subset parser tailored for Kubernetes manifests.
// Supports: nested mappings, sequences (both "- " indented-further and
// same-indent styles), scalars (quoted/number/bool/null), block scalars
// ("|" literal and ">" folded), multi-document files separated by "---",
// and inline "# comment" stripping outside of block scalars/quotes.
// It is intentionally not a full YAML 1.2 implementation.

function indentOf(line) {
  const m = line.match(/^ */);
  return m[0].length;
}

function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i).replace(/\s+$/, '');
      }
    }
  }
  return line;
}

function parseFlowScalar(s) {
  const v = s.trim();
  if (v === '') return null;
  return parseScalar(v);
}

// Tiny recursive-descent parser for flow-style "[a, b]" / "{k: v}" values,
// e.g. `command: ["sh", "-c", "sleep 3600"]`.
function parseFlow(s, pos) {
  while (pos < s.length && /\s/.test(s[pos])) pos++;
  const c = s[pos];
  if (c === '[') {
    pos++;
    const items = [];
    while (true) {
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      if (s[pos] === ']') { pos++; break; }
      const [val, next] = parseFlowToken(s, pos);
      items.push(val);
      pos = next;
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      if (s[pos] === ',') { pos++; continue; }
      if (s[pos] === ']') { pos++; break; }
      break;
    }
    return [items, pos];
  }
  if (c === '{') {
    pos++;
    const obj = {};
    while (true) {
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      if (s[pos] === '}') { pos++; break; }
      const [rawKey, afterKey] = parseFlowToken(s, pos, true);
      pos = afterKey;
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      if (s[pos] === ':') pos++;
      const [val, afterVal] = parseFlowToken(s, pos);
      obj[String(rawKey)] = val;
      pos = afterVal;
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      if (s[pos] === ',') { pos++; continue; }
      if (s[pos] === '}') { pos++; break; }
      break;
    }
    return [obj, pos];
  }
  return parseFlowToken(s, pos);
}

function parseFlowToken(s, pos, stopAtColon) {
  while (pos < s.length && /\s/.test(s[pos])) pos++;
  const c = s[pos];
  if (c === '[' || c === '{') return parseFlow(s, pos);
  if (c === '"' || c === "'") {
    const quote = c;
    let j = pos + 1;
    let out = '';
    while (j < s.length && s[j] !== quote) {
      if (quote === '"' && s[j] === '\\' && j + 1 < s.length) {
        out += s[j + 1];
        j += 2;
        continue;
      }
      out += s[j];
      j++;
    }
    return [out, j + 1];
  }
  let j = pos;
  while (j < s.length && s[j] !== ',' && s[j] !== ']' && s[j] !== '}' && !(stopAtColon && s[j] === ':')) j++;
  return [parseFlowScalar(s.slice(pos, j)), j];
}

function parseScalar(raw) {
  let v = raw.trim();
  if (v === '') return null;
  if (v[0] === '[' || v[0] === '{') {
    const [val] = parseFlow(v, 0);
    return val;
  }
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    const quote = v[0];
    let inner = v.slice(1, -1);
    if (quote === '"') {
      inner = inner
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    } else {
      inner = inner.replace(/''/g, "'");
    }
    return inner;
  }
  if (v === 'null' || v === '~' || v === 'Null' || v === 'NULL') return null;
  if (v === 'true' || v === 'True' || v === 'TRUE') return true;
  if (v === 'false' || v === 'False' || v === 'FALSE') return false;
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  if (/^-?\d+\.\d+$/.test(v)) return parseFloat(v);
  // Strip a (now-safe) inline comment that stripInlineComment might have missed
  // for flow-style brackets like {} / [] — not supported, return as-is.
  return v;
}

function findColonSplit(trimmed) {
  // Find the first ": " not inside quotes, or a trailing ':'.
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === ':' && !inSingle && !inDouble) {
      if (i + 1 >= trimmed.length) return i; // trailing colon
      if (trimmed[i + 1] === ' ') return i;
    }
  }
  return -1;
}

class YamlCursor {
  constructor(lines) {
    this.lines = lines;
    this.i = 0;
  }
  peek() {
    return this.i < this.lines.length ? this.lines[this.i] : null;
  }
  isBoundary(line) {
    return line.trim() === '---' || line.trim() === '...';
  }
  // Skip blank lines and full-line comments at the top level of parsing.
  skipNoise() {
    while (this.i < this.lines.length) {
      const line = this.lines[this.i];
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('#')) {
        this.i++;
        continue;
      }
      break;
    }
  }

  readBlockScalar(baseIndent, folded) {
    const out = [];
    let blockIndent = null;
    while (this.i < this.lines.length) {
      const line = this.lines[this.i];
      if (line.trim() === '') {
        out.push('');
        this.i++;
        continue;
      }
      const li = indentOf(line);
      if (li <= baseIndent) break;
      if (blockIndent === null) blockIndent = li;
      out.push(line.slice(blockIndent));
      this.i++;
    }
    while (out.length && out[out.length - 1] === '') out.pop();
    return folded ? out.join(' ') : out.join('\n');
  }

  parseBlock(indent) {
    this.skipNoise();
    const line = this.peek();
    if (line === null || this.isBoundary(line)) return null;
    const li = indentOf(line);
    if (li < indent) return null;
    const trimmed = stripInlineComment(line.slice(li)).trimEnd();
    if (trimmed.startsWith('- ') || trimmed === '-') {
      return this.parseSequence(li);
    }
    return this.parseMapping(li);
  }

  parseSequence(indent) {
    const items = [];
    while (true) {
      this.skipNoise();
      const line = this.peek();
      if (line === null || this.isBoundary(line)) break;
      const li = indentOf(line);
      if (li !== indent) break;
      const raw = stripInlineComment(line).trimEnd();
      const content = raw.slice(li);
      if (!(content.startsWith('- ') || content === '-')) break;
      const rest = content === '-' ? '' : content.slice(2);
      const dashContentIndent = li + (content.length - content.slice(2).length); // = li+2
      if (rest.trim() === '') {
        this.i++;
        const next = this.peek();
        if (next !== null && indentOf(next) > li) {
          items.push(this.parseBlock(indentOf(next)));
        } else {
          items.push(null);
        }
        continue;
      }
      const colonIdx = findColonSplit(rest);
      if (colonIdx === -1) {
        // Plain scalar sequence item.
        items.push(parseScalar(rest));
        this.i++;
      } else {
        // Mapping sequence item: synthesize first key/value, then continue
        // consuming following lines indented at dashContentIndent as the
        // same mapping.
        this.i++;
        const obj = {};
        this.consumeMappingLine(obj, rest, dashContentIndent);
        this.continueMapping(obj, dashContentIndent);
        items.push(obj);
      }
    }
    return items;
  }

  parseMapping(indent) {
    const obj = {};
    this.continueMapping(obj, indent);
    return obj;
  }

  continueMapping(obj, indent) {
    while (true) {
      this.skipNoise();
      const line = this.peek();
      if (line === null || this.isBoundary(line)) break;
      const li = indentOf(line);
      if (li !== indent) break;
      const raw = stripInlineComment(line).trimEnd();
      const content = raw.slice(li);
      if (content.startsWith('- ') || content === '-') break; // belongs to a sequence, not this mapping
      this.i++;
      this.consumeMappingLine(obj, content, indent);
    }
  }

  // Handles one "key: value" (or "key:" with nested block) line already
  // stripped of its leading indent. `this.i` must already point PAST this
  // line (caller advances before calling, except for the synthesized
  // sequence-item first line where caller also advances first).
  consumeMappingLine(obj, content, indent) {
    const colonIdx = findColonSplit(content);
    if (colonIdx === -1) {
      return; // malformed line; ignore
    }
    const key = content.slice(0, colonIdx).trim();
    const valuePart = content.slice(colonIdx + 1).trim();
    if (valuePart === '') {
      const next = this.peek();
      if (next !== null && !this.isBoundary(next) && next.trim() !== '') {
        const nextLi = indentOf(next);
        const nextTrim = next.slice(nextLi);
        if (nextLi > indent) {
          obj[key] = this.parseBlock(nextLi);
          return;
        }
        if (nextLi === indent && (nextTrim.startsWith('- ') || nextTrim === '-')) {
          obj[key] = this.parseSequence(nextLi);
          return;
        }
      }
      obj[key] = null;
    } else if (valuePart === '|' || valuePart === '|-' || valuePart === '|+') {
      obj[key] = this.readBlockScalar(indent, false);
    } else if (valuePart === '>' || valuePart === '>-' || valuePart === '>+') {
      obj[key] = this.readBlockScalar(indent, true);
    } else {
      obj[key] = parseScalar(valuePart);
    }
  }
}

export function parseYamlAll(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const cursor = new YamlCursor(lines);
  const docs = [];
  while (true) {
    cursor.skipNoise();
    while (cursor.peek() !== null && cursor.isBoundary(cursor.peek())) {
      cursor.i++;
      cursor.skipNoise();
    }
    if (cursor.peek() === null) break;
    const indent = indentOf(cursor.peek());
    const value = cursor.parseBlock(indent);
    if (value !== null) docs.push(value);
  }
  return docs;
}

export function parseYaml(text) {
  const docs = parseYamlAll(text);
  return docs.length ? docs[0] : null;
}
