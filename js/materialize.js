// Side effects applied when a resource is created/updated in the fake
// cluster: spawning Pods for a Deployment/Job, computing a fake ClusterIP
// and Endpoints for a Service, tracking Deployment rollout history, etc.
// This is what makes `kubectl get pods` show something plausible after
// `kubectl apply -f deployment.yaml` without a real scheduler.

import { templateHash, randSuffix } from './clusterStore.js';

export function cloneDeep(o) {
  return o === undefined ? o : JSON.parse(JSON.stringify(o));
}

function fakeIP(seed, base) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return `${base}.${(h >> 8) % 256}.${h % 256}`;
}

export function fakePodIP(name) {
  return fakeIP(name, '10.244');
}

export function fakeClusterIP(name) {
  return fakeIP(name, '10.96');
}

function resolveEnvValue(ref, store, ns) {
  if (ref.value !== undefined) return ref.value;
  if (ref.valueFrom) {
    const vf = ref.valueFrom;
    if (vf.configMapKeyRef) {
      const cm = store.get(ns, 'ConfigMap', vf.configMapKeyRef.name);
      return cm && cm.data ? cm.data[vf.configMapKeyRef.key] : undefined;
    }
    if (vf.secretKeyRef) {
      const sec = store.get(ns, 'Secret', vf.secretKeyRef.name);
      return sec && sec.data ? decodeB64(sec.data[vf.secretKeyRef.key]) : undefined;
    }
    if (vf.fieldRef) return `(fieldRef:${vf.fieldRef.fieldPath})`;
  }
  return undefined;
}

export function encodeB64(s) {
  try { return btoa(unescape(encodeURIComponent(String(s)))); } catch { return String(s); }
}
export function decodeB64(s) {
  try { return decodeURIComponent(escape(atob(s))); } catch { return s; }
}

export function resolveContainerEnv(container, store, ns) {
  const out = {};
  (container.envFrom || []).forEach((src) => {
    const prefix = src.prefix || '';
    if (src.configMapRef) {
      const cm = store.get(ns, 'ConfigMap', src.configMapRef.name);
      if (cm && cm.data) Object.entries(cm.data).forEach(([k, v]) => { out[prefix + k] = v; });
    }
    if (src.secretRef) {
      const sec = store.get(ns, 'Secret', src.secretRef.name);
      if (sec && sec.data) Object.entries(sec.data).forEach(([k, v]) => { out[prefix + k] = decodeB64(v); });
    }
  });
  (container.env || []).forEach((e) => {
    out[e.name] = resolveEnvValue(e, store, ns);
  });
  return out;
}

export function buildMountedFiles(pod, store) {
  const ns = pod.metadata.namespace;
  const volumes = {};
  (pod.spec.volumes || []).forEach((v) => { volumes[v.name] = v; });
  const files = {};
  (pod.spec.containers || []).forEach((c) => {
    (c.volumeMounts || []).forEach((vm) => {
      const vol = volumes[vm.name];
      if (!vol) return;
      let data = null;
      let isSecret = false;
      if (vol.configMap) {
        const cm = store.get(ns, 'ConfigMap', vol.configMap.name);
        data = cm && cm.data;
      } else if (vol.secret) {
        const sec = store.get(ns, 'Secret', vol.secret.secretName);
        isSecret = true;
        data = sec && sec.data;
      }
      if (!data) return;
      Object.entries(data).forEach(([k, v]) => {
        files[`${vm.mountPath.replace(/\/$/, '')}/${k}`] = isSecret ? decodeB64(v) : v;
      });
    });
  });
  return files;
}

function defaultLogsFor(container) {
  if (!container) return '';
  const img = (container.image || '').toLowerCase();
  if (img.includes('nginx')) return '/docker-entrypoint.sh: Configuration complete; ready for start up\n' +
    `${new Date().toISOString()} [notice] nginx/1.25.0 start worker processes`;
  if (img.includes('busybox') || img.includes('alpine')) return '(no output yet)';
  return `Starting ${container.name}...`;
}

export function materializePod(doc, store, { owner } = {}) {
  const resource = cloneDeep(doc);
  resource.kind = 'Pod';
  resource.metadata.namespace = resource.metadata.namespace || store.currentNamespace;
  if (owner) resource.metadata.ownerRefs = [...(resource.metadata.ownerRefs || []), owner];
  const containers = resource.spec.containers || [];
  const simulateCrash = (resource.metadata.annotations && resource.metadata.annotations['mock.ckad/simulate'] === 'crashloop') ||
    containers.some((c) => [...(c.command || []), ...(c.args || [])].some((tok) => typeof tok === 'string' && /\bech\b/.test(tok)));
  resource.status = resource.status || {};
  resource.status.podIP = fakePodIP(resource.metadata.name);
  resource.status.hostIP = '192.168.49.2';
  resource.status.startTime = store.now();
  if (simulateCrash) {
    resource.status.phase = 'Running';
    resource.status.containerStatuses = containers.map((c, i) => ({
      name: c.name,
      ready: false,
      restartCount: 5,
      image: c.image,
      state: i === 0
        ? { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 2m40s restarting failed container' } }
        : { running: { startedAt: store.now() } },
    }));
    store.event(resource.metadata.namespace, 'Pod', resource.metadata.name, 'BackOff',
      `Back-off restarting failed container ${containers[0]?.name} in pod ${resource.metadata.name}`, 'Warning');
  } else {
    resource.status.phase = 'Running';
    resource.status.containerStatuses = containers.map((c) => ({
      name: c.name,
      ready: true,
      restartCount: 0,
      image: c.image,
      state: { running: { startedAt: store.now() } },
    }));
  }
  resource._mountedFiles = buildMountedFiles(resource, store);
  resource._logs = {};
  containers.forEach((c) => { resource._logs[c.name] = defaultLogsFor(c); });
  store.put(resource);
  store.event(resource.metadata.namespace, 'Pod', resource.metadata.name, 'Scheduled',
    `Successfully assigned ${resource.metadata.namespace}/${resource.metadata.name} to node-worker-1`);
  return resource;
}

function reconcileReplicaCount(store, deployment) {
  const ns = deployment.metadata.namespace;
  const desired = deployment.spec.replicas == null ? 1 : deployment.spec.replicas;
  const pods = store.childPods('ReplicaSet', deployment._rsName, ns);
  if (pods.length < desired) {
    for (let i = pods.length; i < desired; i++) {
      const podDoc = {
        kind: 'Pod',
        metadata: {
          name: `${deployment._rsName}-${randSuffix()}`,
          namespace: ns,
          labels: cloneDeep(deployment.spec.template.metadata.labels || {}),
        },
        spec: cloneDeep(deployment.spec.template.spec),
      };
      materializePod(podDoc, store, { owner: { kind: 'ReplicaSet', name: deployment._rsName } });
    }
  } else if (pods.length > desired) {
    pods.slice(desired).forEach((p) => store.delete(ns, 'Pod', p.metadata.name));
  }
  deployment.status = {
    replicas: desired, readyReplicas: desired, updatedReplicas: desired, availableReplicas: desired,
  };
  const rs = store.get(ns, 'ReplicaSet', deployment._rsName);
  if (rs) {
    rs.spec.replicas = desired;
    rs.status = { replicas: desired, readyReplicas: desired };
    store.put(rs);
  }
  store.put(deployment);
}

export function materializeDeployment(doc, store, { changeCause } = {}) {
  const ns = doc.metadata.namespace || store.currentNamespace;
  doc.metadata.namespace = ns;
  const name = doc.metadata.name;
  const existing = store.get(ns, 'Deployment', name);
  doc.spec.replicas = doc.spec.replicas == null ? 1 : doc.spec.replicas;
  const hash = templateHash(doc.spec.template);
  const resource = cloneDeep(doc);
  resource.kind = 'Deployment';

  if (existing && existing._currentHash === hash) {
    resource._history = existing._history;
    resource._currentHash = existing._currentHash;
    resource._rsName = existing._rsName;
    resource.status = existing.status;
    store.put(resource);
    reconcileReplicaCount(store, resource);
    return resource;
  }

  const revision = (existing && existing._history ? existing._history.length : 0) + 1;
  const rsName = `${name}-${hash}`;
  resource._history = existing && existing._history ? [...existing._history] : [];
  resource._history.push({
    revision,
    hash,
    images: (doc.spec.template.spec.containers || []).map((c) => `${c.name}=${c.image}`).join(', '),
    changeCause: changeCause || '<none>',
  });
  resource._currentHash = hash;
  resource._rsName = rsName;

  if (existing && existing._rsName) {
    store.childPods('ReplicaSet', existing._rsName, ns).forEach((p) => store.delete(ns, 'Pod', p.metadata.name));
    const oldRs = store.get(ns, 'ReplicaSet', existing._rsName);
    if (oldRs) {
      oldRs.spec.replicas = 0;
      oldRs.status = { replicas: 0, readyReplicas: 0 };
      store.put(oldRs);
    }
  }

  store.put({
    kind: 'ReplicaSet',
    metadata: {
      name: rsName,
      namespace: ns,
      labels: { ...(doc.spec.template.metadata.labels || {}), 'pod-template-hash': hash },
      ownerRefs: [{ kind: 'Deployment', name }],
    },
    spec: { replicas: doc.spec.replicas, template: doc.spec.template },
    status: { replicas: doc.spec.replicas, readyReplicas: doc.spec.replicas },
  });

  resource.status = {
    replicas: doc.spec.replicas, readyReplicas: doc.spec.replicas,
    updatedReplicas: doc.spec.replicas, availableReplicas: doc.spec.replicas,
  };
  store.put(resource);

  for (let i = 0; i < doc.spec.replicas; i++) {
    const podDoc = {
      kind: 'Pod',
      metadata: {
        name: `${rsName}-${randSuffix()}`,
        namespace: ns,
        labels: { ...cloneDeep(doc.spec.template.metadata.labels || {}), 'pod-template-hash': hash },
        annotations: cloneDeep(doc.spec.template.metadata.annotations || {}),
      },
      spec: cloneDeep(doc.spec.template.spec),
    };
    materializePod(podDoc, store, { owner: { kind: 'ReplicaSet', name: rsName } });
  }
  return resource;
}

export function scaleDeployment(store, ns, name, replicas) {
  const d = store.get(ns, 'Deployment', name);
  if (!d) throw new Error(`deployments.apps "${name}" not found`);
  d.spec.replicas = replicas;
  reconcileReplicaCount(store, d);
  return d;
}

export function materializeJob(doc, store) {
  const ns = doc.metadata.namespace || store.currentNamespace;
  doc.metadata.namespace = ns;
  const name = doc.metadata.name;
  const completions = doc.spec.completions == null ? 1 : doc.spec.completions;
  const resource = cloneDeep(doc);
  resource.kind = 'Job';
  resource.status = { succeeded: completions, completionTime: store.now(), startTime: store.now() };
  store.put(resource);
  for (let i = 0; i < completions; i++) {
    const podDoc = {
      kind: 'Pod',
      metadata: {
        name: `${name}-${randSuffix()}`,
        namespace: ns,
        labels: { ...cloneDeep(doc.spec.template.metadata?.labels || {}), 'job-name': name },
      },
      spec: cloneDeep(doc.spec.template.spec),
    };
    podDoc.spec.restartPolicy = podDoc.spec.restartPolicy || 'Never';
    const p = materializePod(podDoc, store, { owner: { kind: 'Job', name } });
    p.status.phase = 'Succeeded';
    p.status.containerStatuses.forEach((cs) => {
      cs.ready = false;
      cs.state = { terminated: { reason: 'Completed', exitCode: 0 } };
    });
    store.put(p);
  }
  return resource;
}

export function materializeCronJob(doc, store) {
  const ns = doc.metadata.namespace || store.currentNamespace;
  doc.metadata.namespace = ns;
  const resource = cloneDeep(doc);
  resource.kind = 'CronJob';
  resource.status = { lastScheduleTime: null, active: [] };
  store.put(resource);
  return resource;
}

export function runJobFromCronJob(store, ns, cronName, jobName) {
  const cj = store.get(ns, 'CronJob', cronName);
  if (!cj) throw new Error(`cronjobs.batch "${cronName}" not found`);
  const jobDoc = {
    kind: 'Job',
    metadata: { name: jobName, namespace: ns, labels: {} },
    spec: cloneDeep(cj.spec.jobTemplate.spec),
  };
  return materializeJob(jobDoc, store);
}

export function materializeService(doc, store) {
  const ns = doc.metadata.namespace || store.currentNamespace;
  doc.metadata.namespace = ns;
  const name = doc.metadata.name;
  const existing = store.get(ns, 'Service', name);
  const resource = cloneDeep(doc);
  resource.kind = 'Service';
  resource.spec.type = resource.spec.type || 'ClusterIP';
  resource.spec.clusterIP = (existing && existing.spec.clusterIP) || fakeClusterIP(`${ns}/${name}`);
  store.put(resource);
  return resource;
}

export function endpointsFor(store, svc) {
  const ns = svc.metadata.namespace;
  const pods = store.list('Pod', { namespace: ns }).filter((p) => matchesSelector(p.metadata.labels, svc.spec.selector));
  const ports = svc.spec.ports || [];
  return pods.map((p) => ({
    pod: p.metadata.name,
    ip: p.status.podIP,
    ports: ports.map((pt) => pt.targetPort || pt.port),
  }));
}

function matchesSelector(labels, selector) {
  if (!selector) return false;
  labels = labels || {};
  return Object.entries(selector).every(([k, v]) => labels[k] === v);
}

export function materializeHpa(doc, store) {
  const ns = doc.metadata.namespace || store.currentNamespace;
  doc.metadata.namespace = ns;
  const resource = cloneDeep(doc);
  resource.kind = 'HorizontalPodAutoscaler';
  const targetName = resource.spec.scaleTargetRef && resource.spec.scaleTargetRef.name;
  const target = targetName && store.get(ns, resource.spec.scaleTargetRef.kind || 'Deployment', targetName);
  const current = target ? (target.spec.replicas || 1) : (resource.spec.minReplicas || 1);
  resource.status = { currentReplicas: current, desiredReplicas: current };
  store.put(resource);
  return resource;
}

// Generic fallback for kinds with no special side effects (ConfigMap,
// Secret, Namespace, Ingress, NetworkPolicy, ServiceAccount, Role,
// RoleBinding, PersistentVolume, PersistentVolumeClaim, ...).
export function materializeGeneric(doc, store) {
  const ns = doc.metadata.namespace || store.currentNamespace;
  if (store.hasNamespace || true) {
    if (doc.kind !== 'Namespace' && doc.kind !== 'Node' && doc.kind !== 'PersistentVolume' &&
      doc.kind !== 'ClusterRole' && doc.kind !== 'ClusterRoleBinding') {
      doc.metadata.namespace = ns;
    }
  }
  const resource = cloneDeep(doc);
  if (resource.kind === 'Namespace') store.ensureNamespace(resource.metadata.name);
  if (resource.kind === 'PersistentVolumeClaim') {
    resource.status = resource.status || { phase: 'Bound' };
    resource.spec.volumeName = resource.spec.volumeName || `pv-${resource.metadata.name}`;
  }
  if (resource.kind === 'PersistentVolume') {
    resource.status = resource.status || { phase: 'Available' };
  }
  store.put(resource);
  return resource;
}

const MATERIALIZERS = {
  Pod: materializePod,
  Deployment: materializeDeployment,
  Job: materializeJob,
  CronJob: materializeCronJob,
  Service: materializeService,
  HorizontalPodAutoscaler: materializeHpa,
};

export function materialize(doc, store, opts) {
  const fn = MATERIALIZERS[doc.kind] || materializeGeneric;
  return fn(doc, store, opts);
}

export function deleteCascade(store, ns, kind, name) {
  if (kind === 'Deployment') {
    const d = store.get(ns, 'Deployment', name);
    if (d && d._rsName) {
      store.childPods('ReplicaSet', d._rsName, ns).forEach((p) => store.delete(ns, 'Pod', p.metadata.name));
      store.delete(ns, 'ReplicaSet', d._rsName);
    }
  }
  if (kind === 'Job') {
    store.childPods('Job', name, ns).forEach((p) => store.delete(ns, 'Pod', p.metadata.name));
  }
  return store.delete(ns, kind, name);
}
