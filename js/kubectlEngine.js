import { parseYamlAll } from './yamlParser.js';
import { yamlStringify } from './yamlStringify.js';
import { normalizeKind, isClusterScoped, parseSelector, matchesLabels, randSuffix } from './clusterStore.js';
import {
  materialize, materializeGeneric, cloneDeep, scaleDeployment, encodeB64, decodeB64,
  resolveContainerEnv, runJobFromCronJob, endpointsFor, deleteCascade,
} from './materialize.js';

// ---------- tokenizing & flag parsing ----------

// Shell-like tokenizer: splits on unquoted whitespace and strips quote
// characters wherever they appear (not only when they wrap an entire
// token), so e.g. --rule="host/=svc:80" or -p '{"a":1}' tokenize correctly.
function tokenize(line) {
  const tokens = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inSingle) {
      if (c === "'") inSingle = false; else cur += c;
      continue;
    }
    if (inDouble) {
      if (c === '"') inDouble = false; else cur += c;
      continue;
    }
    if (c === "'") { inSingle = true; started = true; continue; }
    if (c === '"') { inDouble = true; started = true; continue; }
    if (/\s/.test(c)) {
      if (started) { tokens.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) tokens.push(cur);
  return tokens;
}

const REPEATABLE = new Set(['from-literal', 'from-file']);
const SHORT_MAP = { n: 'namespace', o: 'output', l: 'selector', f: 'filename', c: 'container' };
const SHORT_BOOL = new Set(['A', 'w']);
const LONG_BOOL = new Set([
  'all-namespaces', 'show-labels', 'force', 'record', 'overwrite', 'watch', 'no-headers',
  'wide', 'previous', 'dry-run-only', 'cascade-orphan',
]);

function addFlag(flags, key, val) {
  if (REPEATABLE.has(key)) {
    (flags[key] = flags[key] || []).push(val);
  } else {
    flags[key] = val;
  }
}

function parseArgs(tokens) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') {
      flags.rest = tokens.slice(i + 1);
      break;
    }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      if (eq !== -1) {
        addFlag(flags, t.slice(2, eq), t.slice(eq + 1));
      } else {
        const key = t.slice(2);
        const next = tokens[i + 1];
        if (LONG_BOOL.has(key) || next === undefined || next.startsWith('-')) {
          addFlag(flags, key, true);
        } else {
          addFlag(flags, key, next);
          i++;
        }
      }
    } else if (t.length > 1 && t[0] === '-' && !/^-\d/.test(t)) {
      const short = t[1];
      const mapped = SHORT_MAP[short] || short;
      const rest = t.slice(2);
      if (rest) {
        addFlag(flags, mapped, rest.startsWith('=') ? rest.slice(1) : rest);
      } else if (SHORT_BOOL.has(short)) {
        addFlag(flags, mapped, true);
      } else {
        const next = tokens[i + 1];
        if (next === undefined || next.startsWith('-')) addFlag(flags, mapped, true);
        else { addFlag(flags, mapped, next); i++; }
      }
    } else {
      positional.push(t);
    }
  }
  if (flags['all-namespaces']) flags['all-namespaces'] = true;
  return { flags, positional };
}

function splitKindName(tok) {
  if (tok.includes('/')) {
    const [k, n] = tok.split('/');
    return { kind: normalizeKind(k), name: n };
  }
  return { kind: normalizeKind(tok), name: undefined };
}

// ---------- formatting helpers ----------

function pad(s, w) {
  s = String(s);
  return s.length >= w ? s + '  ' : s + ' '.repeat(w - s.length + 2);
}

function table(headers, rows) {
  if (rows.length === 0) return headers.join('\t');
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (cols) => cols.map((c, i) => pad(c, widths[i])).join('').replace(/\s+$/, '');
  return [line(headers), ...rows.map(line)].join('\n');
}

function age(resource) {
  const ts = resource.metadata.creationTimestamp;
  if (!ts) return '<unknown>';
  const s = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? (s % 60) + 's' : ''}`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d`;
}

function labelsStr(labels) {
  const entries = Object.entries(labels || {});
  return entries.length ? entries.map(([k, v]) => `${k}=${v}`).join(',') : '<none>';
}

class KubectlError extends Error {}

function notFound(kind, name, ns) {
  const group = { Deployment: 'deployments.apps', ReplicaSet: 'replicasets.apps', Pod: 'pods', Service: 'services', ConfigMap: 'configmaps', Secret: 'secrets', Job: 'jobs.batch', CronJob: 'cronjobs.batch' }[kind] || (kind.toLowerCase() + 's');
  throw new KubectlError(`Error from server (NotFound): ${group} "${name}" not found`);
}

// ---------- get ----------

const GET_COLUMNS = {
  Pod: {
    headers: ['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE'],
    row: (r) => {
      const cs = r.status.containerStatuses || [];
      const ready = cs.filter((c) => c.ready).length;
      let status = r.status.phase;
      const waiting = cs.find((c) => c.state && c.state.waiting);
      if (waiting) status = waiting.state.waiting.reason;
      const terminated = cs.find((c) => c.state && c.state.terminated);
      if (terminated && r.status.phase !== 'Succeeded') status = terminated.state.terminated.reason;
      return [r.metadata.name, `${ready}/${cs.length}`, status, Math.max(...cs.map((c) => c.restartCount || 0), 0), age(r)];
    },
  },
  Deployment: {
    headers: ['NAME', 'READY', 'UP-TO-DATE', 'AVAILABLE', 'AGE'],
    row: (r) => [r.metadata.name, `${r.status.readyReplicas || 0}/${r.spec.replicas}`, r.status.updatedReplicas || 0, r.status.availableReplicas || 0, age(r)],
  },
  ReplicaSet: {
    headers: ['NAME', 'DESIRED', 'CURRENT', 'READY', 'AGE'],
    row: (r) => [r.metadata.name, r.spec.replicas, r.spec.replicas, r.status.readyReplicas || 0, age(r)],
  },
  Service: {
    headers: ['NAME', 'TYPE', 'CLUSTER-IP', 'EXTERNAL-IP', 'PORT(S)', 'AGE'],
    row: (r) => [r.metadata.name, r.spec.type, r.spec.clusterIP || '<none>', r.spec.type === 'LoadBalancer' ? '<pending>' : '<none>',
      (r.spec.ports || []).map((p) => `${p.port}${p.nodePort ? ':' + p.nodePort : ''}/${p.protocol || 'TCP'}`).join(',') || '<none>', age(r)],
  },
  ConfigMap: {
    headers: ['NAME', 'DATA', 'AGE'],
    row: (r) => [r.metadata.name, Object.keys(r.data || {}).length, age(r)],
  },
  Secret: {
    headers: ['NAME', 'TYPE', 'DATA', 'AGE'],
    row: (r) => [r.metadata.name, r.type || 'Opaque', Object.keys(r.data || {}).length, age(r)],
  },
  Namespace: {
    headers: ['NAME', 'STATUS', 'AGE'],
    row: (r) => [r.metadata.name, r.status?.phase || 'Active', age(r)],
  },
  Job: {
    headers: ['NAME', 'COMPLETIONS', 'DURATION', 'AGE'],
    row: (r) => [r.metadata.name, `${r.status.succeeded || 0}/${r.spec.completions == null ? 1 : r.spec.completions}`, '1s', age(r)],
  },
  CronJob: {
    headers: ['NAME', 'SCHEDULE', 'SUSPEND', 'ACTIVE', 'LAST SCHEDULE', 'AGE'],
    row: (r) => [r.metadata.name, r.spec.schedule, r.spec.suspend ? 'True' : 'False', (r.status.active || []).length, r.status.lastScheduleTime || '<none>', age(r)],
  },
  Node: {
    headers: ['NAME', 'STATUS', 'ROLES', 'AGE', 'VERSION'],
    row: (r) => [r.metadata.name, 'Ready', r.metadata.labels['node-role.kubernetes.io/control-plane'] !== undefined ? 'control-plane' : '<none>', age(r), r.status.nodeInfo.kubeletVersion],
  },
  PersistentVolume: {
    headers: ['NAME', 'CAPACITY', 'ACCESS MODES', 'RECLAIM POLICY', 'STATUS', 'CLAIM', 'STORAGECLASS', 'AGE'],
    row: (r) => [r.metadata.name, r.spec.capacity?.storage || '-', (r.spec.accessModes || []).join(','), r.spec.persistentVolumeReclaimPolicy || 'Retain', r.status?.phase || 'Available', r.spec.claimRef ? `${r.spec.claimRef.namespace}/${r.spec.claimRef.name}` : '', r.spec.storageClassName || '', age(r)],
  },
  PersistentVolumeClaim: {
    headers: ['NAME', 'STATUS', 'VOLUME', 'CAPACITY', 'ACCESS MODES', 'STORAGECLASS', 'AGE'],
    row: (r) => [r.metadata.name, r.status?.phase || 'Pending', r.spec.volumeName || '', r.spec.resources?.requests?.storage || '-', (r.spec.accessModes || []).join(','), r.spec.storageClassName || '', age(r)],
  },
  Ingress: {
    headers: ['NAME', 'CLASS', 'HOSTS', 'ADDRESS', 'PORTS', 'AGE'],
    row: (r) => [r.metadata.name, r.spec.ingressClassName || '<none>', (r.spec.rules || []).map((x) => x.host || '*').join(',') || '*', '', '80', age(r)],
  },
  NetworkPolicy: {
    headers: ['NAME', 'POD-SELECTOR', 'AGE'],
    row: (r) => [r.metadata.name, labelsStr(r.spec.podSelector?.matchLabels), age(r)],
  },
  ServiceAccount: {
    headers: ['NAME', 'SECRETS', 'AGE'],
    row: (r) => [r.metadata.name, 0, age(r)],
  },
  Role: { headers: ['NAME', 'AGE'], row: (r) => [r.metadata.name, age(r)] },
  RoleBinding: { headers: ['NAME', 'ROLE', 'AGE'], row: (r) => [r.metadata.name, `${r.roleRef?.kind}/${r.roleRef?.name}`, age(r)] },
  HorizontalPodAutoscaler: {
    headers: ['NAME', 'REFERENCE', 'TARGETS', 'MINPODS', 'MAXPODS', 'REPLICAS', 'AGE'],
    row: (r) => [r.metadata.name, `${r.spec.scaleTargetRef.kind}/${r.spec.scaleTargetRef.name}`, `${r.spec.targetCPUUtilizationPercentage || '?'}%`, r.spec.minReplicas || 1, r.spec.maxReplicas, r.status.currentReplicas, age(r)],
  },
};

function describeGetRows(store, kind, opts) {
  const rows = store.list(kind, opts);
  const def = GET_COLUMNS[kind] || { headers: ['NAME', 'AGE'], row: (r) => [r.metadata.name, age(r)] };
  return { def, rows };
}

function cmdGet(ctx, flags, positional) {
  if (positional.length === 0) throw new KubectlError('error: you must specify the type of resource to get');
  const first = positional[0];
  const opts = { namespace: flags.namespace, allNamespaces: !!flags['all-namespaces'], labelSelector: flags.selector };

  if (first.includes('/')) {
    const { kind, name } = splitKindName(first);
    const r = ctx.store.get(flags.namespace || ctx.store.currentNamespace, kind, name) ||
      (isClusterScoped(kind) ? ctx.store.get(undefined, kind, name) : undefined);
    if (!r) notFound(kind, name, opts.namespace);
    return outputSingle(r, flags);
  }

  const kinds = first === 'all'
    ? ['Pod', 'Service', 'Deployment', 'ReplicaSet', 'Job']
    : first.split(',').map(normalizeKind);
  const names = positional.slice(1);

  const sections = kinds.map((kind) => {
    let rows = store_list(ctx.store, kind, opts);
    if (names.length) rows = rows.filter((r) => names.includes(r.metadata.name));
    if (names.length && rows.length === 0) notFound(kind, names[0], opts.namespace);
    return { kind, rows };
  });

  if (flags.output === 'yaml' || flags.output === 'json') {
    const all = sections.flatMap((s) => s.rows);
    if (all.length === 0) throw new KubectlError(`Error from server (NotFound): ${kinds[0].toLowerCase()}s not found`);
    const payload = all.length === 1 && names.length === 1 ? stripInternal(all[0]) : { apiVersion: 'v1', kind: 'List', items: all.map(stripInternal) };
    return flags.output === 'json' ? JSON.stringify(payload, null, 2) : yamlStringify(payload);
  }

  const blocks = sections.map(({ kind, rows }) => {
    const def = GET_COLUMNS[kind] || { headers: ['NAME', 'AGE'], row: (r) => [r.metadata.name, age(r)] };
    let headers = [...def.headers];
    if (opts.allNamespaces) headers = ['NAMESPACE', ...headers];
    if (flags['show-labels']) headers = [...headers, 'LABELS'];
    const tableRows = rows.map((r) => {
      let row = def.row(r);
      if (opts.allNamespaces) row = [r.metadata.namespace || '-', ...row];
      if (flags['show-labels']) row = [...row, labelsStr(r.metadata.labels)];
      return row;
    });
    if (rows.length === 0) return `No resources found in ${opts.namespace || ctx.store.currentNamespace} namespace.`;
    return table(headers, tableRows);
  });
  return blocks.join('\n\n');
}

function store_list(store, kind, opts) {
  return store.list(kind, opts);
}

function stripInternal(r) {
  const clone = cloneDeep(r);
  delete clone._mountedFiles;
  delete clone._logs;
  delete clone._history;
  delete clone._currentHash;
  delete clone._rsName;
  return clone;
}

function outputSingle(r, flags) {
  if (flags.output === 'yaml') return yamlStringify(stripInternal(r));
  if (flags.output === 'json') return JSON.stringify(stripInternal(r), null, 2);
  const def = GET_COLUMNS[r.kind] || { headers: ['NAME', 'AGE'], row: (x) => [x.metadata.name, age(x)] };
  return table(def.headers, [def.row(r)]);
}

// ---------- describe ----------

function kv(label, value) {
  return `${label}:${' '.repeat(Math.max(1, 22 - label.length))}${value}`;
}

function describeEvents(store, kind, name, ns) {
  const evs = store.events.filter((e) => e.kind === kind && e.name === name && (ns === undefined || e.ns === ns));
  if (!evs.length) return 'Events:           <none>';
  const header = table(['Type', 'Reason', 'Age', 'From', 'Message'], evs.map((e) => [e.type, e.reason, age({ metadata: { creationTimestamp: e.time } }), 'mock-controller', e.message]));
  return 'Events:\n  ' + header.replace(/\n/g, '\n  ');
}

function describeContainers(containers, statuses) {
  const showRuntime = statuses !== null;
  return containers.map((c) => {
    const st = (statuses || []).find((s) => s.name === c.name) || {};
    const stateKey = st.state ? Object.keys(st.state)[0] : 'running';
    const lines = [
      `  ${c.name}:`,
      `    Image:          ${c.image}`,
      `    Port:           ${(c.ports || []).map((p) => p.containerPort).join(',') || '<none>'}`,
    ];
    if (showRuntime) {
      lines.push(`    State:          ${stateKey}`);
      lines.push(`    Ready:          ${st.ready ? 'True' : 'False'}`);
      lines.push(`    Restart Count:  ${st.restartCount || 0}`);
    }
    if (c.command) lines.push(`    Command:\n      ${c.command.join(' ')}`);
    if (c.resources && (c.resources.limits || c.resources.requests)) {
      lines.push('    Limits:');
      Object.entries(c.resources.limits || {}).forEach(([k, v]) => lines.push(`      ${k}:  ${v}`));
      lines.push('    Requests:');
      Object.entries(c.resources.requests || {}).forEach(([k, v]) => lines.push(`      ${k}:  ${v}`));
    }
    if (c.livenessProbe) lines.push(`    Liveness:   ${probeStr(c.livenessProbe)}`);
    if (c.readinessProbe) lines.push(`    Readiness:  ${probeStr(c.readinessProbe)}`);
    if (c.env && c.env.length) {
      lines.push('    Environment:');
      c.env.forEach((e) => lines.push(`      ${e.name}:  ${e.value !== undefined ? e.value : envFromRefStr(e.valueFrom)}`));
    }
    if (c.envFrom && c.envFrom.length) {
      lines.push('    Environment Variables from:');
      c.envFrom.forEach((s) => lines.push(`      ${(s.configMapRef || s.secretRef).name}  ${s.configMapRef ? 'ConfigMap' : 'Secret'}`));
    }
    if (c.volumeMounts && c.volumeMounts.length) {
      lines.push('    Mounts:');
      c.volumeMounts.forEach((vm) => lines.push(`      ${vm.mountPath} from ${vm.name}${vm.readOnly ? ' (ro)' : ' (rw)'}`));
    }
    return lines.join('\n');
  }).join('\n');
}

function probeStr(p) {
  if (p.httpGet) return `http-get http://:${p.httpGet.port}${p.httpGet.path || '/'} delay=${p.initialDelaySeconds || 0}s period=${p.periodSeconds || 10}s`;
  if (p.exec) return `exec [${(p.exec.command || []).join(' ')}] delay=${p.initialDelaySeconds || 0}s period=${p.periodSeconds || 10}s`;
  if (p.tcpSocket) return `tcp-socket :${p.tcpSocket.port} delay=${p.initialDelaySeconds || 0}s period=${p.periodSeconds || 10}s`;
  return 'configured';
}

function envFromRefStr(vf) {
  if (!vf) return '';
  if (vf.configMapKeyRef) return `<set to the key '${vf.configMapKeyRef.key}' of config map '${vf.configMapKeyRef.name}'>`;
  if (vf.secretKeyRef) return `<set to the key '${vf.secretKeyRef.key}' in secret '${vf.secretKeyRef.name}'>`;
  if (vf.fieldRef) return `(${vf.fieldRef.fieldPath})`;
  return '';
}

function cmdDescribe(ctx, flags, positional) {
  if (positional.length === 0) throw new KubectlError('error: You must specify the type of resource to describe');
  let kind, name;
  if (positional[0].includes('/')) ({ kind, name } = splitKindName(positional[0]));
  else { kind = normalizeKind(positional[0]); name = positional[1]; }
  const ns = flags.namespace || ctx.store.currentNamespace;
  const matches = name ? [ctx.store.get(isClusterScoped(kind) ? undefined : ns, kind, name)].filter(Boolean)
    : ctx.store.list(kind, { namespace: ns });
  if (!matches.length) notFound(kind, name || '', ns);
  return matches.map((r) => describeOne(ctx.store, r)).join('\n\n\n');
}

function describeOne(store, r) {
  const lines = [];
  lines.push(kv('Name', r.metadata.name));
  if (!isClusterScoped(r.kind)) lines.push(kv('Namespace', r.metadata.namespace));
  lines.push(kv('Labels', labelsStr(r.metadata.labels)));
  lines.push(kv('Annotations', labelsStr(r.metadata.annotations)));

  if (r.kind === 'Pod') {
    lines.push(kv('Status', r.status.phase));
    lines.push(kv('IP', r.status.podIP));
    lines.push(kv('Node', 'node-worker-1/192.168.49.2'));
    lines.push('Containers:');
    lines.push(describeContainers(r.spec.containers || [], r.status.containerStatuses));
    if (r.spec.initContainers && r.spec.initContainers.length) {
      lines.push('Init Containers:');
      lines.push(describeContainers(r.spec.initContainers, null));
    }
    if (r.spec.volumes && r.spec.volumes.length) {
      lines.push('Volumes:');
      r.spec.volumes.forEach((v) => {
        const type = v.configMap ? `ConfigMap (${v.configMap.name})` : v.secret ? `Secret (${v.secret.secretName})` : v.emptyDir ? 'EmptyDir' : v.persistentVolumeClaim ? `PVC (${v.persistentVolumeClaim.claimName})` : 'Other';
        lines.push(`  ${v.name}:\n    Type:  ${type}`);
      });
    }
  } else if (r.kind === 'Deployment') {
    lines.push(kv('Replicas', `${r.spec.replicas} desired | ${r.status.updatedReplicas} updated | ${r.status.replicas} total | ${r.status.readyReplicas} available`));
    lines.push(kv('StrategyType', r.spec.strategy?.type || 'RollingUpdate'));
    lines.push(kv('Selector', labelsStr(r.spec.selector?.matchLabels)));
    lines.push('Pod Template:');
    lines.push('  Containers:');
    lines.push(describeContainers(r.spec.template.spec.containers || [], null));
    lines.push(kv('NewReplicaSet', r._rsName));
  } else if (r.kind === 'Service') {
    lines.push(kv('Type', r.spec.type));
    lines.push(kv('IP', r.spec.clusterIP));
    lines.push(kv('Selector', labelsStr(r.spec.selector)));
    (r.spec.ports || []).forEach((p) => {
      lines.push(kv('Port', `${p.name || ''}  ${p.port}/${p.protocol || 'TCP'}`));
      lines.push(kv('TargetPort', `${p.targetPort || p.port}/${p.protocol || 'TCP'}`));
    });
    const eps = endpointsFor(store, r);
    lines.push(kv('Endpoints', eps.length ? eps.map((e) => `${e.ip}:${e.ports[0]}`).join(',') : '<none>'));
  } else if (r.kind === 'ConfigMap') {
    lines.push('Data');
    lines.push('====');
    Object.entries(r.data || {}).forEach(([k, v]) => lines.push(`${k}:\n----\n${v}\n`));
  } else if (r.kind === 'Secret') {
    lines.push(kv('Type', r.type || 'Opaque'));
    lines.push('Data');
    lines.push('====');
    Object.entries(r.data || {}).forEach(([k, v]) => lines.push(`${k}:  ${decodeB64(v).length} bytes`));
  } else if (r.kind === 'Job') {
    lines.push(kv('Completions', r.spec.completions == null ? 1 : r.spec.completions));
    lines.push(kv('Parallelism', r.spec.parallelism || 1));
    lines.push(kv('Pod Template', ''));
    lines.push(describeContainers(r.spec.template.spec.containers || [], null));
  } else if (r.kind === 'CronJob') {
    lines.push(kv('Schedule', r.spec.schedule));
    lines.push(kv('Suspend', r.spec.suspend ? 'True' : 'False'));
  } else if (r.kind === 'NetworkPolicy') {
    lines.push(kv('Spec', ''));
    lines.push(yamlStringify(r.spec));
  } else {
    lines.push(yamlStringify(r.spec || {}));
  }
  lines.push(describeEvents(store, r.kind, r.metadata.name, r.metadata.namespace));
  return lines.join('\n');
}

// ---------- apply / create (declarative) ----------

function applyDocs(ctx, text, { mode, ns, changeCause }) {
  const docs = parseYamlAll(text).filter(Boolean);
  if (!docs.length) throw new KubectlError('error: no objects passed to apply');
  const lines = [];
  docs.forEach((doc) => {
    if (!doc.kind || !doc.metadata || !doc.metadata.name) {
      throw new KubectlError('error: manifest missing kind/metadata.name');
    }
    doc.metadata.namespace = doc.metadata.namespace || ns || ctx.store.currentNamespace;
    if (!isClusterScoped(doc.kind)) ctx.store.ensureNamespace(doc.metadata.namespace);
    const existed = ctx.store.exists(isClusterScoped(doc.kind) ? undefined : doc.metadata.namespace, doc.kind, doc.metadata.name);
    if (mode === 'create' && existed) {
      const group = doc.kind.toLowerCase() + 's';
      throw new KubectlError(`Error from server (AlreadyExists): error when creating: ${group} "${doc.metadata.name}" already exists`);
    }
    materialize(doc, ctx.store, { changeCause });
    const label = `${doc.kind.toLowerCase()}.${apiGroupFor(doc.kind)}/${doc.metadata.name}`.replace('.v1/', '/');
    lines.push(`${shortRef(doc)} ${existed ? 'configured' : 'created'}`);
  });
  return lines.join('\n');
}

function apiGroupFor() { return 'v1'; }
function shortRef(doc) { return `${doc.kind.toLowerCase()}/${doc.metadata.name}`; }

// ---------- verb implementations ----------

function cmdCreate(ctx, flags, positional) {
  if (flags.filename) {
    const content = flags.filename === '-' ? ctx.stdinContent : ctx.fs.read(flags.filename);
    if (content === undefined) throw new KubectlError(`error: the path "${flags.filename}" does not exist`);
    if (flags['dry-run']) {
      const docs = parseYamlAll(content);
      return docs.map((d) => `${shortRef(d)} created (dry run)`).join('\n');
    }
    return applyDocs(ctx, content, { mode: 'create', ns: flags.namespace });
  }
  const sub = positional[0];
  const ns = flags.namespace || ctx.store.currentNamespace;
  if (sub === 'namespace' || sub === 'ns') {
    ctx.store.ensureNamespace(positional[1]);
    return `namespace/${positional[1]} created`;
  }
  if (sub === 'configmap' || sub === 'cm') {
    const name = positional[1];
    const data = {};
    (flags['from-literal'] || []).forEach((kv) => { const i = kv.indexOf('='); data[kv.slice(0, i)] = kv.slice(i + 1); });
    const doc = { kind: 'ConfigMap', metadata: { name, namespace: ns }, data };
    return maybeDryRun(ctx, flags, doc, () => { materializeGeneric(doc, ctx.store); return `configmap/${name} created`; });
  }
  if (sub === 'secret') {
    const type = positional[1]; // generic | tls | docker-registry
    const name = positional[2];
    const data = {};
    (flags['from-literal'] || []).forEach((kv) => { const i = kv.indexOf('='); data[kv.slice(0, i)] = encodeB64(kv.slice(i + 1)); });
    const doc = { kind: 'Secret', metadata: { name, namespace: ns }, type: flags.type || 'Opaque', data };
    return maybeDryRun(ctx, flags, doc, () => { materializeGeneric(doc, ctx.store); return `secret/${name} created`; });
  }
  if (sub === 'deployment' || sub === 'deploy') {
    const name = positional[1];
    const doc = buildDeploymentDoc(name, ns, flags);
    return maybeDryRun(ctx, flags, doc, () => { materialize(doc, ctx.store); return `deployment.apps/${name} created`; });
  }
  if (sub === 'job') {
    const name = positional[1];
    if (flags.from && flags.from.startsWith('cronjob/')) {
      runJobFromCronJob(ctx.store, ns, flags.from.split('/')[1], name);
      return `job.batch/${name} created`;
    }
    const doc = {
      kind: 'Job',
      metadata: { name, namespace: ns },
      spec: { completions: 1, template: { metadata: { labels: { 'job-name': name } }, spec: { restartPolicy: 'Never', containers: [{ name, image: flags.image, args: flags.rest }] } } },
    };
    return maybeDryRun(ctx, flags, doc, () => { materialize(doc, ctx.store); return `job.batch/${name} created`; });
  }
  if (sub === 'cronjob' || sub === 'cj') {
    const name = positional[1];
    const doc = {
      kind: 'CronJob',
      metadata: { name, namespace: ns },
      spec: {
        schedule: flags.schedule,
        jobTemplate: { spec: { template: { metadata: { labels: {} }, spec: { restartPolicy: 'OnFailure', containers: [{ name, image: flags.image, args: flags.rest }] } } } },
      },
    };
    return maybeDryRun(ctx, flags, doc, () => { materialize(doc, ctx.store); return `cronjob.batch/${name} created`; });
  }
  if (sub === 'serviceaccount' || sub === 'sa') {
    const name = positional[1];
    const doc = { kind: 'ServiceAccount', metadata: { name, namespace: ns } };
    return maybeDryRun(ctx, flags, doc, () => { materializeGeneric(doc, ctx.store); return `serviceaccount/${name} created`; });
  }
  if (sub === 'role') {
    const name = positional[1];
    const doc = {
      kind: 'Role',
      metadata: { name, namespace: ns },
      rules: [{ apiGroups: [''], resources: (flags.resource || '').split(','), verbs: (flags.verb || '').split(',') }],
    };
    return maybeDryRun(ctx, flags, doc, () => { materializeGeneric(doc, ctx.store); return `role.rbac.authorization.k8s.io/${name} created`; });
  }
  if (sub === 'rolebinding') {
    const name = positional[1];
    let subjects = [];
    if (flags.serviceaccount) {
      const [sns, sname] = flags.serviceaccount.includes(':') ? flags.serviceaccount.split(':') : [ns, flags.serviceaccount];
      subjects.push({ kind: 'ServiceAccount', name: sname, namespace: sns });
    }
    if (flags.user) subjects.push({ kind: 'User', name: flags.user });
    const doc = {
      kind: 'RoleBinding',
      metadata: { name, namespace: ns },
      roleRef: { kind: flags['clusterrole'] ? 'ClusterRole' : 'Role', name: flags.role || flags.clusterrole, apiGroup: 'rbac.authorization.k8s.io' },
      subjects,
    };
    return maybeDryRun(ctx, flags, doc, () => { materializeGeneric(doc, ctx.store); return `rolebinding.rbac.authorization.k8s.io/${name} created`; });
  }
  if (sub === 'ingress') {
    const name = positional[1];
    const [hostPath, svcPort] = (flags.rule || '').split('=');
    const [host, pth] = hostPath.includes('/') ? [hostPath.slice(0, hostPath.indexOf('/')), hostPath.slice(hostPath.indexOf('/'))] : [hostPath, '/'];
    const [svcName, port] = (svcPort || '').split(':');
    const doc = {
      kind: 'Ingress',
      metadata: { name, namespace: ns },
      spec: {
        ingressClassName: flags.class,
        rules: [{ host: host || undefined, http: { paths: [{ path: pth || '/', pathType: 'Prefix', backend: { service: { name: svcName, port: { number: Number(port) || 80 } } } }] } }],
      },
    };
    return maybeDryRun(ctx, flags, doc, () => { materializeGeneric(doc, ctx.store); return `ingress.networking.k8s.io/${name} created`; });
  }
  throw new KubectlError(`error: unsupported "kubectl create ${sub}" in this simulator — try writing a manifest and using "kubectl apply -f <file>" instead`);
}

function maybeDryRun(ctx, flags, doc, commit) {
  if (flags['dry-run']) {
    if (flags.output === 'yaml') return yamlStringify(stripInternal(doc));
    if (flags.output === 'json') return JSON.stringify(stripInternal(doc), null, 2);
    return `${shortRef(doc)} created (dry run)`;
  }
  return commit();
}

function buildDeploymentDoc(name, ns, flags) {
  const container = { name, image: flags.image };
  if (flags.port) container.ports = [{ containerPort: Number(flags.port) }];
  return {
    kind: 'Deployment',
    metadata: { name, namespace: ns, labels: { app: name } },
    spec: {
      replicas: flags.replicas ? Number(flags.replicas) : 1,
      selector: { matchLabels: { app: name } },
      template: { metadata: { labels: { app: name } }, spec: { containers: [container] } },
    },
  };
}

function cmdApply(ctx, flags) {
  if (!flags.filename) throw new KubectlError('error: must specify -f');
  const content = flags.filename === '-' ? ctx.stdinContent : ctx.fs.read(flags.filename);
  if (content === undefined) throw new KubectlError(`error: the path "${flags.filename}" does not exist`);
  if (flags['dry-run']) {
    const docs = parseYamlAll(content);
    if (flags.output === 'yaml') return docs.map((d) => yamlStringify(d)).join('---\n');
    return docs.map((d) => `${shortRef(d)} configured (dry run)`).join('\n');
  }
  return applyDocs(ctx, content, { mode: 'apply', ns: flags.namespace, changeCause: flags.rest && flags.rest.join(' ') });
}

function cmdRun(ctx, flags, positional) {
  const name = positional[0];
  const ns = flags.namespace || ctx.store.currentNamespace;
  const container = { name, image: flags.image };
  if (flags.rest && flags.rest.length) container.command = flags.rest;
  if (flags.port) container.ports = [{ containerPort: Number(flags.port) }];
  if (flags.env) {
    const list = Array.isArray(flags.env) ? flags.env : [flags.env];
    container.env = list.map((e) => { const i = e.indexOf('='); return { name: e.slice(0, i), value: e.slice(i + 1) }; });
  }
  const labels = flags.labels ? Object.fromEntries(flags.labels.split(',').map((p) => p.split('='))) : { run: name };
  const doc = {
    kind: 'Pod',
    metadata: { name, namespace: ns, labels },
    spec: { containers: [container], restartPolicy: flags.restart || 'Always' },
  };
  return maybeDryRun(ctx, flags, doc, () => { materialize(doc, ctx.store); return `pod/${name} created`; });
}

function cmdExpose(ctx, flags, positional) {
  const { kind, name } = splitKindName(positional[0] + (positional[1] ? '/' + positional[1] : ''));
  const ns = flags.namespace || ctx.store.currentNamespace;
  const target = ctx.store.get(ns, kind, name || positional[1]);
  if (!target) notFound(kind, name || positional[1], ns);
  const selector = kind === 'Deployment' ? target.spec.template.metadata.labels : target.metadata.labels;
  const svcName = flags.name || target.metadata.name;
  const port = Number(flags.port);
  const doc = {
    kind: 'Service',
    metadata: { name: svcName, namespace: ns },
    spec: { type: flags.type || 'ClusterIP', selector, ports: [{ port, targetPort: flags['target-port'] ? Number(flags['target-port']) : port, protocol: 'TCP' }] },
  };
  return maybeDryRun(ctx, flags, doc, () => { materialize(doc, ctx.store); return `service/${svcName} exposed`; });
}

function cmdScale(ctx, flags, positional) {
  const { kind, name } = splitKindName(positional[0]);
  const target = name || positional[1];
  const ns = flags.namespace || ctx.store.currentNamespace;
  scaleDeployment(ctx.store, ns, target, Number(flags.replicas));
  return `${kind.toLowerCase()}.apps/${target} scaled`;
}

function cmdDelete(ctx, flags, positional) {
  const ns = flags.namespace || ctx.store.currentNamespace;
  if (flags.filename) {
    const content = ctx.fs.read(flags.filename);
    if (content === undefined) throw new KubectlError(`error: the path "${flags.filename}" does not exist`);
    const docs = parseYamlAll(content);
    return docs.map((d) => {
      deleteCascade(ctx.store, d.metadata.namespace || ns, d.kind, d.metadata.name);
      return `${d.kind.toLowerCase()} "${d.metadata.name}" deleted`;
    }).join('\n');
  }
  const { kind, name } = splitKindName(positional[0]);
  if (name || positional[1]) {
    const target = name || positional[1];
    const existed = deleteCascade(ctx.store, isClusterScoped(kind) ? undefined : ns, kind, target);
    if (!existed) notFound(kind, target, ns);
    return `${kind.toLowerCase()} "${target}" deleted`;
  }
  if (flags.selector) {
    const rows = ctx.store.list(kind, { namespace: ns, labelSelector: flags.selector });
    rows.forEach((r) => deleteCascade(ctx.store, ns, kind, r.metadata.name));
    return rows.map((r) => `${kind.toLowerCase()} "${r.metadata.name}" deleted`).join('\n') || 'No resources found';
  }
  if (flags.all) {
    const rows = ctx.store.list(kind, { namespace: ns });
    rows.forEach((r) => deleteCascade(ctx.store, ns, kind, r.metadata.name));
    return rows.map((r) => `${kind.toLowerCase()} "${r.metadata.name}" deleted`).join('\n') || 'No resources found';
  }
  throw new KubectlError('error: resource(s) were provided, but no name was specified');
}

function cmdLabelAnnotate(ctx, flags, positional, field) {
  const { kind, name } = splitKindName(positional[0]);
  const target = name || positional[1];
  const pairs = positional.slice(name ? 1 : 2);
  const ns = flags.namespace || ctx.store.currentNamespace;
  const r = ctx.store.get(isClusterScoped(kind) ? undefined : ns, kind, target);
  if (!r) notFound(kind, target, ns);
  r.metadata[field] = r.metadata[field] || {};
  pairs.forEach((p) => {
    if (p.endsWith('-')) { delete r.metadata[field][p.slice(0, -1)]; return; }
    const i = p.indexOf('=');
    const k = p.slice(0, i), v = p.slice(i + 1);
    if (r.metadata[field][k] !== undefined && !flags.overwrite) {
      throw new KubectlError(`error: '${k}' already has a value, and --overwrite is false`);
    }
    r.metadata[field][k] = v;
  });
  ctx.store.put(r);
  return `${kind.toLowerCase()}/${target} ${field}`.replace('label', 'labeled').replace('annotation', 'annotated');
}

function cmdLogs(ctx, flags, positional) {
  const name = positional[0];
  const ns = flags.namespace || ctx.store.currentNamespace;
  const pod = ctx.store.get(ns, 'Pod', name);
  if (!pod) notFound('Pod', name, ns);
  const containerName = flags.container || (pod.spec.containers[0] && pod.spec.containers[0].name);
  let text = (pod._logs && pod._logs[containerName]) || '';
  if (flags.tail) text = text.split('\n').slice(-Number(flags.tail)).join('\n');
  return text || '(no logs yet)';
}

function cmdExec(ctx, flags, positional) {
  const name = positional[0];
  const ns = flags.namespace || ctx.store.currentNamespace;
  const pod = ctx.store.get(ns, 'Pod', name);
  if (!pod) notFound('Pod', name, ns);
  const containerName = flags.container || (pod.spec.containers[0] && pod.spec.containers[0].name);
  const container = (pod.spec.containers || []).find((c) => c.name === containerName);
  const cmdParts = flags.rest || [];
  if (cmdParts.length === 0) throw new KubectlError('error: you must specify at least one command for the container');
  const [bin, ...args] = cmdParts;
  if (bin === 'env' || bin === 'printenv') {
    const env = resolveContainerEnv(container, ctx.store, ns);
    return Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') || '(no env vars)';
  }
  if (bin === 'cat' && args[0]) {
    const content = pod._mountedFiles && pod._mountedFiles[args[0]];
    if (content === undefined) return `cat: ${args[0]}: No such file or directory`;
    return content;
  }
  if (bin === 'ls') {
    const dir = (args[0] || '/').replace(/\/$/, '');
    const names = Object.keys(pod._mountedFiles || {}).filter((p) => p.startsWith(dir + '/')).map((p) => p.slice(dir.length + 1));
    return names.join('\n') || '';
  }
  if (bin === 'hostname') return pod.metadata.name;
  if (bin === 'whoami' || bin === 'id') {
    const uid = pod.spec.securityContext?.runAsUser ?? container.securityContext?.runAsUser ?? 0;
    return bin === 'id' ? `uid=${uid} gid=${uid}` : (uid === 0 ? 'root' : `uid${uid}`);
  }
  return '';
}

function cmdRollout(ctx, flags, positional) {
  const sub = positional[0];
  const { kind, name } = splitKindName(positional[1] || '');
  const ns = flags.namespace || ctx.store.currentNamespace;
  const d = ctx.store.get(ns, 'Deployment', name);
  if (!d) notFound('Deployment', name, ns);
  if (sub === 'status') return `deployment "${name}" successfully rolled out`;
  if (sub === 'history') {
    if (flags.revision) {
      const h = d._history.find((x) => x.revision === Number(flags.revision));
      return h ? `Pod Template:\n  Containers:\n   (image: ${h.images})` : `revision ${flags.revision} not found`;
    }
    return 'REVISION  CHANGE-CAUSE\n' + d._history.map((h) => `${h.revision}         ${h.changeCause || '<none>'}`).join('\n');
  }
  if (sub === 'undo') {
    const toRev = flags['to-revision'] ? Number(flags['to-revision']) : d._history[d._history.length - 2]?.revision;
    const target = d._history.find((h) => h.revision === toRev);
    if (!target) throw new KubectlError('error: no rollout history found');
    // Re-create a deployment doc using the target's recorded template by
    // pulling it off the (still-retained, scaled-to-0) ReplicaSet.
    const rs = ctx.store.get(ns, 'ReplicaSet', `${name}-${target.hash}`);
    const doc = cloneDeep(d);
    delete doc._history; delete doc._currentHash; delete doc._rsName;
    doc.spec.template = rs ? rs.spec.template : doc.spec.template;
    materialize(doc, ctx.store, { changeCause: `rollback to revision ${toRev}` });
    return `deployment.apps/${name} rolled back`;
  }
  if (sub === 'restart') {
    const doc = cloneDeep(d);
    doc.spec.template.metadata.annotations = { ...(doc.spec.template.metadata.annotations || {}), 'mock.ckad/restartedAt': String(Date.now()) };
    delete doc._history; delete doc._currentHash; delete doc._rsName;
    materialize(doc, ctx.store, { changeCause: 'restart' });
    return `deployment.apps/${name} restarted`;
  }
  throw new KubectlError(`error: unknown rollout subcommand "${sub}"`);
}

function cmdSet(ctx, flags, positional) {
  if (positional[0] !== 'image') throw new KubectlError('error: only "kubectl set image" is supported in this simulator');
  const { kind, name } = splitKindName(positional[1]);
  const ns = flags.namespace || ctx.store.currentNamespace;
  const d = ctx.store.get(ns, 'Deployment', name);
  if (!d) notFound('Deployment', name, ns);
  const doc = cloneDeep(d);
  delete doc._history; delete doc._currentHash; delete doc._rsName;
  positional.slice(2).forEach((pair) => {
    const i = pair.indexOf('=');
    const cname = pair.slice(0, i), image = pair.slice(i + 1);
    const c = doc.spec.template.spec.containers.find((x) => x.name === cname || cname === '*');
    if (c) c.image = image;
  });
  materialize(doc, ctx.store, { changeCause: flags.record ? `set image ${positional.slice(2).join(' ')}` : undefined });
  return `deployment.apps/${name} image updated`;
}

function jsonMergePatch(target, patch) {
  Object.entries(patch).forEach(([k, v]) => {
    if (v === null) {
      delete target[k];
    } else if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
      jsonMergePatch(target[k], v);
    } else {
      target[k] = v;
    }
  });
  return target;
}

function cmdPatch(ctx, flags, positional) {
  const { kind, name } = splitKindName(positional[0]);
  const target = name || positional[1];
  const ns = flags.namespace || ctx.store.currentNamespace;
  const r = ctx.store.get(isClusterScoped(kind) ? undefined : ns, kind, target);
  if (!r) notFound(kind, target, ns);
  const patchStr = flags.patch || flags.p;
  if (!patchStr) throw new KubectlError('error: Must specify -p to patch');
  let patch;
  try { patch = JSON.parse(patchStr); } catch (e) { throw new KubectlError(`error: unable to parse "${patchStr}": ${e.message}`); }
  const doc = cloneDeep(r);
  jsonMergePatch(doc, patch);
  if (r.kind === 'Deployment') {
    delete doc._history; delete doc._currentHash; delete doc._rsName;
    materialize(doc, ctx.store, {});
  } else {
    ctx.store.put(doc);
  }
  return `${kind.toLowerCase()}.${kind === 'Deployment' ? 'apps' : 'v1'}/${target} patched`;
}

function cmdExplain() {
  return 'KIND:     (resource)\nFIELD:    (field)\n\nDESCRIPTION:\n     This mock simulator does not include the full API field reference.\n     Refer to the official Kubernetes API docs for field-level details.';
}

function cmdTop(ctx, flags, positional) {
  if (positional[0] === 'nodes') {
    return table(['NAME', 'CPU(cores)', 'CPU%', 'MEMORY(bytes)', 'MEMORY%'], ctx.store.list('Node', {}).map((n) => [n.metadata.name, '120m', '6%', '512Mi', '13%']));
  }
  const ns = flags.namespace || ctx.store.currentNamespace;
  return table(['NAME', 'CPU(cores)', 'MEMORY(bytes)'], ctx.store.list('Pod', { namespace: ns, allNamespaces: !!flags['all-namespaces'] }).map((p) => [p.metadata.name, '5m', '16Mi']));
}

function cmdGetEvents(ctx, flags) {
  const ns = flags.namespace || ctx.store.currentNamespace;
  const evs = ctx.store.events.filter((e) => flags['all-namespaces'] || e.ns === ns);
  if (!evs.length) return 'No resources found.';
  return table(['LAST SEEN', 'TYPE', 'REASON', 'OBJECT', 'MESSAGE'], evs.map((e) => [age({ metadata: { creationTimestamp: e.time } }), e.type, e.reason, `${e.kind.toLowerCase()}/${e.name}`, e.message]));
}

// ---------- engine ----------

export class KubectlEngine {
  constructor(store, fs) {
    this.store = store;
    this.fs = fs;
  }

  applyManifestText(text, opts = {}) {
    return applyDocs({ store: this.store, fs: this.fs }, text, { mode: opts.mode || 'apply', ns: opts.namespace });
  }

  runLine(rawLine, stdinContent) {
    let tokens = tokenize(rawLine.trim());
    if (tokens[0] === 'kubectl' || tokens[0] === 'k') tokens = tokens.slice(1);
    else return this.runShellBuiltin(tokens, rawLine);

    if (tokens.length === 0) return { output: '' };
    const verb = tokens[0];
    const { flags, positional } = parseArgs(tokens.slice(1));
    const ctx = { store: this.store, fs: this.fs, stdinContent };
    try {
      let output;
      switch (verb) {
        case 'get': output = positional[0] === 'events' ? cmdGetEvents(ctx, flags) : cmdGet(ctx, flags, positional); break;
        case 'describe': output = cmdDescribe(ctx, flags, positional); break;
        case 'create': output = cmdCreate(ctx, flags, positional); break;
        case 'apply': output = cmdApply(ctx, flags); break;
        case 'run': output = cmdRun(ctx, flags, positional); break;
        case 'expose': output = cmdExpose(ctx, flags, positional); break;
        case 'scale': case 'autoscale': output = verb === 'scale' ? cmdScale(ctx, flags, positional) : cmdAutoscale(ctx, flags, positional); break;
        case 'delete': output = cmdDelete(ctx, flags, positional); break;
        case 'label': output = cmdLabelAnnotate(ctx, flags, positional, 'labels'); break;
        case 'annotate': output = cmdLabelAnnotate(ctx, flags, positional, 'annotations'); break;
        case 'logs': output = cmdLogs(ctx, flags, positional); break;
        case 'exec': output = cmdExec(ctx, flags, positional); break;
        case 'rollout': output = cmdRollout(ctx, flags, positional); break;
        case 'set': output = cmdSet(ctx, flags, positional); break;
        case 'patch': output = cmdPatch(ctx, flags, positional); break;
        case 'explain': output = cmdExplain(); break;
        case 'top': output = cmdTop(ctx, flags, positional); break;
        case 'config': output = cmdConfig(ctx, flags, positional); break;
        case 'cluster-info': output = 'Kubernetes control plane is running at https://127.0.0.1:6443 (mock)'; break;
        case 'version': output = 'Client Version: v1.30.2 (mock)\nServer Version: v1.30.2 (mock)'; break;
        case 'api-resources': output = Object.keys(GET_COLUMNS).join('\n'); break;
        case 'edit': return this.beginEdit(flags, positional);
        case 'cp': output = `(mock) copied`; break;
        case 'diff': output = ''; break;
        default: throw new KubectlError(`error: unknown command "${verb}" for "kubectl"`);
      }
      return { output };
    } catch (e) {
      if (e instanceof KubectlError) return { output: e.message, isError: true };
      return { output: `error: ${e.message}`, isError: true };
    }
  }

  beginEdit(flags, positional) {
    const { kind, name } = splitKindName(positional[0]);
    const target = name || positional[1];
    const ns = flags.namespace || this.store.currentNamespace;
    const r = this.store.get(isClusterScoped(kind) ? undefined : ns, kind, target);
    if (!r) return { output: `Error from server (NotFound): ${kind.toLowerCase()}s "${target}" not found`, isError: true };
    const initialContent = yamlStringify(stripInternal(r));
    const engine = this;
    return {
      edit: {
        filename: `${kind.toLowerCase()}-${target}.yaml`,
        initialContent,
        commit: (newText) => {
          try {
            const docs = parseYamlAll(newText);
            if (!docs.length) return { output: 'edit cancelled, no change made.', isError: false };
            const doc = docs[0];
            doc.metadata.namespace = doc.metadata.namespace || ns;
            materialize(doc, engine.store);
            return { output: `${kind.toLowerCase()}/${target} edited` };
          } catch (e) {
            return { output: `error parsing edited content: ${e.message}`, isError: true };
          }
        },
      },
    };
  }

  runShellBuiltin(tokens, rawLine) {
    const [bin, ...args] = tokens;
    if (bin === undefined) return { output: '' };
    if (bin === 'cat' && args[0]) {
      const c = this.fs.read(args[0]);
      return { output: c === undefined ? `cat: ${args[0]}: No such file or directory` : c, isError: c === undefined };
    }
    if (bin === 'ls') return { output: this.fs.list().join('\n') };
    if (bin === 'touch' && args[0]) { this.fs.write(args[0], this.fs.read(args[0]) || ''); return { output: '' }; }
    if (bin === 'pwd') return { output: '/root' };
    if (bin === 'echo') return { output: args.join(' ') };
    if (bin === 'clear') return { output: '', clear: true };
    if (bin === 'vi' || bin === 'nano' || bin === 'vim') {
      const filename = args[0] || 'noname.yaml';
      const initialContent = this.fs.read(filename) || '';
      const fsRef = this.fs;
      return { edit: { filename, initialContent, commit: (newText) => { fsRef.write(filename, newText); return { output: `"${filename}" saved` }; } } };
    }
    return { output: `zsh: command not found: ${bin}`, isError: true };
  }
}

function cmdAutoscale(ctx, flags, positional) {
  const { kind, name } = splitKindName(positional[0]);
  const target = name || positional[1];
  const ns = flags.namespace || ctx.store.currentNamespace;
  const doc = {
    kind: 'HorizontalPodAutoscaler',
    metadata: { name: target, namespace: ns },
    spec: { scaleTargetRef: { kind, name: target }, minReplicas: Number(flags.min) || 1, maxReplicas: Number(flags.max) || 1, targetCPUUtilizationPercentage: Number(flags['cpu-percent']) || 80 },
  };
  materialize(doc, ctx.store);
  return `horizontalpodautoscaler.autoscaling/${target} autoscaled`;
}

function cmdConfig(ctx, flags, positional) {
  if (positional[0] === 'current-context') return 'ckad-mock';
  if (positional[0] === 'view') return 'apiVersion: v1\nclusters: []\ncontexts: []\ncurrent-context: ckad-mock\nkind: Config';
  if (positional[0] === 'set-context' && positional.includes('--current')) return 'Context "ckad-mock" modified.';
  return '';
}
