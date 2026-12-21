// In-memory fake Kubernetes cluster used by the kubectl command engine.
// This is NOT a real control plane: there is no scheduler loop or real
// container runtime. Side effects (creating Pods for a Deployment, binding
// a PVC to a PV, computing a fake ClusterIP, ...) are performed synchronously
// at the moment a resource is created/updated so that `kubectl get/describe`
// immediately reflects a plausible end-state for practice purposes.

const KIND_ALIASES = {
  po: 'Pod', pod: 'Pod', pods: 'Pod',
  deploy: 'Deployment', deployment: 'Deployment', deployments: 'Deployment',
  rs: 'ReplicaSet', replicaset: 'ReplicaSet', replicasets: 'ReplicaSet',
  svc: 'Service', service: 'Service', services: 'Service',
  cm: 'ConfigMap', configmap: 'ConfigMap', configmaps: 'ConfigMap',
  secret: 'Secret', secrets: 'Secret',
  ns: 'Namespace', namespace: 'Namespace', namespaces: 'Namespace',
  job: 'Job', jobs: 'Job',
  cj: 'CronJob', cronjob: 'CronJob', cronjobs: 'CronJob',
  pv: 'PersistentVolume', persistentvolume: 'PersistentVolume', persistentvolumes: 'PersistentVolume',
  pvc: 'PersistentVolumeClaim', persistentvolumeclaim: 'PersistentVolumeClaim', persistentvolumeclaims: 'PersistentVolumeClaim',
  ing: 'Ingress', ingress: 'Ingress', ingresses: 'Ingress',
  netpol: 'NetworkPolicy', networkpolicy: 'NetworkPolicy', networkpolicies: 'NetworkPolicy',
  sa: 'ServiceAccount', serviceaccount: 'ServiceAccount', serviceaccounts: 'ServiceAccount',
  role: 'Role', roles: 'Role',
  rolebinding: 'RoleBinding', rolebindings: 'RoleBinding',
  clusterrole: 'ClusterRole', clusterroles: 'ClusterRole',
  clusterrolebinding: 'ClusterRoleBinding', clusterrolebindings: 'ClusterRoleBinding',
  hpa: 'HorizontalPodAutoscaler', horizontalpodautoscaler: 'HorizontalPodAutoscaler', horizontalpodautoscalers: 'HorizontalPodAutoscaler',
  node: 'Node', nodes: 'Node',
  ep: 'Endpoints', endpoints: 'Endpoints',
  ds: 'DaemonSet', daemonset: 'DaemonSet', daemonsets: 'DaemonSet',
  sts: 'StatefulSet', statefulset: 'StatefulSet', statefulsets: 'StatefulSet',
  limitrange: 'LimitRange', limitranges: 'LimitRange',
  resourcequota: 'ResourceQuota', resourcequotas: 'ResourceQuota', quota: 'ResourceQuota',
};

export function normalizeKind(k) {
  if (!k) return k;
  const lower = k.toLowerCase();
  return KIND_ALIASES[lower] || k[0].toUpperCase() + k.slice(1);
}

const CLUSTER_SCOPED = new Set([
  'Namespace', 'Node', 'PersistentVolume', 'ClusterRole', 'ClusterRoleBinding',
]);

export function isClusterScoped(kind) {
  return CLUSTER_SCOPED.has(kind);
}

function djb2(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = (h * 33) ^ str.charCodeAt(i);
  }
  return (h >>> 0).toString(36);
}

export function templateHash(obj) {
  return djb2(JSON.stringify(obj)).slice(0, 8);
}

const B36 = 'bcdfghjklmnpqrstvwxz0123456789';
export function randSuffix(len = 5) {
  let out = '';
  for (let i = 0; i < len; i++) out += B36[Math.floor(Math.random() * B36.length)];
  return out;
}

export function parseSelector(sel) {
  const out = {};
  if (!sel) return out;
  sel.split(',').forEach((pair) => {
    const [k, v] = pair.split('=');
    if (k) out[k.trim()] = (v || '').trim();
  });
  return out;
}

export function matchesLabels(labels, selector) {
  labels = labels || {};
  const keys = Object.keys(selector || {});
  if (keys.length === 0) return false;
  return keys.every((k) => labels[k] === selector[k]);
}

export class ClusterStore {
  constructor() {
    this.namespaces = new Map();
    ['default', 'kube-system', 'kube-public', 'kube-node-lease'].forEach((n) => this.ensureNamespace(n));
    this.resources = new Map();
    this.currentNamespace = 'default';
    this.events = [];
    this._seedNodes();
    this._uidCounter = 1;
  }

  ensureNamespace(name) {
    if (!this.namespaces.has(name)) {
      this.namespaces.set(name, { kind: 'Namespace', metadata: { name, creationTimestamp: this.now() }, status: { phase: 'Active' } });
    }
  }

  hasNamespace(name) {
    return this.namespaces.has(name);
  }

  now() {
    return new Date().toISOString();
  }

  nextUid() {
    return `uid-${this._uidCounter++}`;
  }

  event(ns, kind, name, reason, message, type = 'Normal') {
    this.events.push({ ns, kind, name, reason, message, type, time: this.now() });
  }

  key(ns, kind, name) {
    const scope = isClusterScoped(kind) ? '_cluster_' : ns;
    return `${scope}/${kind}/${name}`;
  }

  get(ns, kind, name) {
    kind = normalizeKind(kind);
    return this.resources.get(this.key(ns, kind, name));
  }

  exists(ns, kind, name) {
    return !!this.get(ns, kind, name);
  }

  put(resource) {
    const kind = resource.kind;
    const ns = isClusterScoped(kind) ? undefined : (resource.metadata.namespace || 'default');
    if (ns) resource.metadata.namespace = ns;
    if (!resource.metadata.uid) resource.metadata.uid = this.nextUid();
    if (!resource.metadata.creationTimestamp) resource.metadata.creationTimestamp = this.now();
    this.resources.set(this.key(ns, kind, resource.metadata.name), resource);
    return resource;
  }

  delete(ns, kind, name) {
    kind = normalizeKind(kind);
    const k = this.key(ns, kind, name);
    const existed = this.resources.has(k);
    this.resources.delete(k);
    return existed;
  }

  list(kind, { namespace, allNamespaces, labelSelector, fieldSelector } = {}) {
    kind = normalizeKind(kind);
    const sel = typeof labelSelector === 'string' ? parseSelector(labelSelector) : labelSelector;
    let out = [];
    for (const r of this.resources.values()) {
      if (r.kind !== kind) continue;
      if (!isClusterScoped(kind) && !allNamespaces) {
        if ((r.metadata.namespace || 'default') !== (namespace || this.currentNamespace)) continue;
      }
      if (sel && Object.keys(sel).length && !matchesLabels(r.metadata.labels, sel)) continue;
      out.push(r);
    }
    if (fieldSelector) {
      Object.entries(parseSelector(fieldSelector)).forEach(([path, val]) => {
        out = out.filter((r) => getPath(r, path) === val);
      });
    }
    out.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
    return out;
  }

  listAllKinds({ namespace, allNamespaces } = {}) {
    let out = [];
    for (const r of this.resources.values()) {
      if (!isClusterScoped(r.kind) && !allNamespaces) {
        if ((r.metadata.namespace || 'default') !== (namespace || this.currentNamespace)) continue;
      }
      out.push(r);
    }
    return out;
  }

  childPods(ownerKind, ownerName, ns) {
    return this.list('Pod', { namespace: ns, allNamespaces: !ns }).filter(
      (p) => (p.metadata.ownerRefs || []).some((o) => o.kind === ownerKind && o.name === ownerName)
    );
  }

  _seedNodes() {
    ['node-control-plane', 'node-worker-1', 'node-worker-2'].forEach((name, i) => {
      this.put({
        kind: 'Node',
        metadata: { name, labels: { 'kubernetes.io/hostname': name, ...(i === 0 ? { 'node-role.kubernetes.io/control-plane': '' } : {}) } },
        status: { conditions: [{ type: 'Ready', status: 'True' }], nodeInfo: { kubeletVersion: 'v1.30.2' } },
      });
    });
  }
}

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
