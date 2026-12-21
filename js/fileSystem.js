// Virtual per-task "home directory" for the terminal, plus heredoc parsing
// so common CKAD exam idioms work, e.g.:
//   cat <<EOF > pod.yaml
//   ...
//   EOF
//   cat <<EOF | kubectl apply -f -
//   ...
//   EOF

export class VirtualFS {
  constructor(initialFiles = {}) {
    this.files = new Map(Object.entries(initialFiles));
  }
  write(name, content) {
    this.files.set(name, content);
  }
  read(name) {
    return this.files.get(name);
  }
  exists(name) {
    return this.files.has(name);
  }
  remove(name) {
    return this.files.delete(name);
  }
  list() {
    return [...this.files.keys()].sort();
  }
}

// Splits a (possibly multi-line, pasted) terminal submission into logical
// commands: plain lines, or heredoc blocks collapsed into one unit.
export function splitLogicalCommands(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }
    const m = line.match(/<<-?\s*(['"]?)([A-Za-z0-9_]+)\1/);
    if (m) {
      const tag = m[2];
      const body = [];
      i++;
      while (i < lines.length && lines[i].trim() !== tag) {
        body.push(lines[i]);
        i++;
      }
      i++; // skip the terminator line itself
      out.push({ type: 'heredoc', prefixLine: line, body: body.join('\n') });
    } else {
      out.push({ type: 'simple', line });
      i++;
    }
  }
  return out;
}

// Decides what a heredoc block should do: write to a file, or feed stdin
// into `kubectl apply/create -f -`.
export function interpretHeredoc(prefixLine) {
  if (/\|\s*kubectl\s+apply\s+-f\s+-/.test(prefixLine)) return { action: 'apply' };
  if (/\|\s*kubectl\s+create\s+-f\s+-/.test(prefixLine)) return { action: 'create' };
  const redirect = prefixLine.match(/>>?\s*([^\s|<>]+)/);
  if (redirect) return { action: 'write', filename: redirect[1], append: prefixLine.includes('>>') };
  return { action: 'write', filename: 'heredoc.yaml', append: false };
}

// Quote-aware split of a plain (non-heredoc) command line into the command
// itself and a trailing `> file` / `>> file` redirect, e.g.
//   kubectl run x --image=nginx --dry-run=client -o yaml > pod.yaml
export function stripRedirect(line) {
  let inSingle = false;
  let inDouble = false;
  let idx = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === '>' && !inSingle && !inDouble) idx = i;
  }
  if (idx === -1) return { command: line, redirect: null };
  const append = line[idx + 1] === '>';
  const filename = line.slice(idx + (append ? 2 : 1)).trim();
  if (!filename) return { command: line, redirect: null };
  return { command: line.slice(0, idx).trimEnd(), redirect: { filename, append } };
}
