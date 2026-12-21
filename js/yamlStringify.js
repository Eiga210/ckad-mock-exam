// Dumps a plain JS object back into Kubernetes-flavored YAML text (list
// items are printed at the same indent as their parent key, matching the
// style our own yamlParser.js accepts). Used for `-o yaml`, `--dry-run`
// output and the `kubectl edit` buffer.

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function dumpScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '') return '""';
  if (/^[A-Za-z0-9_][\w.\-\/:]*$/.test(s) && !/^(true|false|null|~)$/i.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) {
    return s;
  }
  if (s.includes('\n')) {
    return null; // signal: caller should render as a block scalar
  }
  return JSON.stringify(s);
}

function dumpBlockScalar(key, s, pad) {
  const lines = s.split('\n');
  let out = `${pad}${key}: |\n`;
  lines.forEach((l) => { out += `${pad}  ${l}\n`; });
  return out;
}

function dumpValue(key, value, indent, out) {
  const pad = '  '.repeat(indent);
  if (value === undefined) return;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push(`${pad}${key}: []`);
      return;
    }
    out.push(`${pad}${key}:`);
    value.forEach((item) => dumpArrayItem(item, indent, out));
    return;
  }
  if (isPlainObject(value)) {
    if (Object.keys(value).length === 0) {
      out.push(`${pad}${key}: {}`);
      return;
    }
    out.push(`${pad}${key}:`);
    dumpMapping(value, indent + 1, out);
    return;
  }
  if (typeof value === 'string' && value.includes('\n')) {
    out.push(dumpBlockScalar(key, value, pad).replace(/\n$/, ''));
    return;
  }
  out.push(`${pad}${key}: ${dumpScalar(value)}`);
}

function dumpArrayItem(item, indent, out) {
  const pad = '  '.repeat(indent);
  if (isPlainObject(item)) {
    const entries = Object.entries(item).filter(([, v]) => v !== undefined);
    if (entries.length === 0) {
      out.push(`${pad}- {}`);
      return;
    }
    const sub = [];
    dumpMapping(item, indent + 1, sub);
    out.push(`${pad}- ${sub[0].slice((indent + 1) * 2)}`);
    for (let i = 1; i < sub.length; i++) out.push(sub[i]);
    return;
  }
  if (Array.isArray(item)) {
    out.push(`${pad}-`);
    dumpArrayItem(item, indent + 1, out); // rare: nested list-of-lists
    return;
  }
  out.push(`${pad}- ${dumpScalar(item)}`);
}

function dumpMapping(obj, indent, out) {
  Object.entries(obj).forEach(([k, v]) => dumpValue(k, v, indent, out));
}

export function yamlStringify(value) {
  const out = [];
  if (isPlainObject(value)) dumpMapping(value, 0, out);
  else out.push(dumpScalar(value));
  return out.join('\n') + '\n';
}
