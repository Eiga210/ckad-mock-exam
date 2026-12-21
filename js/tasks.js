import { materialize, cloneDeep, encodeB64, decodeB64 } from './materialize.js';
import { matchesLabels } from './clusterStore.js';

function cnt(spec, name) {
  return (spec.containers || []).find((c) => c.name === name) || (spec.containers || [])[0];
}

function check(label, ok) {
  return { label, ok: !!ok };
}

// ---------------- Domain 1: Application Design and Build (20%) ----------------

const t1 = {
  id: 'adb-1',
  domain: 'Application Design and Build',
  points: 7,
  title: '多容器 Pod 與共用 Volume',
  prompt: `在 namespace "default" 建立一個名為 "shared-logs" 的 Pod,內含兩個容器：
  1. "writer"：image busybox，持續寫入時間戳記到 /var/log/app.log
     （例如 command: sh -c "while true; do date >> /var/log/app.log; sleep 1; done"）
  2. "reader"：image busybox，command 任意的長駐指令（例如 sleep 3600）
  兩個容器都要掛載同一個名為 "logs" 的 emptyDir volume 到路徑 /var/log。`,
  seed() {},
  validate(store) {
    const p = store.get('default', 'Pod', 'shared-logs');
    const checks = [];
    checks.push(check('Pod "shared-logs" 存在', !!p));
    if (!p) return { checks };
    const writer = cnt(p.spec, 'writer');
    const reader = cnt(p.spec, 'reader');
    checks.push(check('包含容器 writer 與 reader', p.spec.containers.length >= 2 && writer && reader));
    const vol = (p.spec.volumes || []).find((v) => v.emptyDir !== undefined);
    checks.push(check('定義了一個 emptyDir volume', !!vol));
    const wMount = writer && (writer.volumeMounts || []).find((m) => m.name === vol?.name && m.mountPath === '/var/log');
    const rMount = reader && (reader.volumeMounts || []).find((m) => m.name === vol?.name && m.mountPath === '/var/log');
    checks.push(check('writer 與 reader 都掛載該 volume 到 /var/log', !!wMount && !!rMount));
    return { checks };
  },
  solution: `apiVersion: v1
kind: Pod
metadata:
  name: shared-logs
spec:
  volumes:
  - name: logs
    emptyDir: {}
  containers:
  - name: writer
    image: busybox
    command: ["sh", "-c", "while true; do date >> /var/log/app.log; sleep 1; done"]
    volumeMounts:
    - name: logs
      mountPath: /var/log
  - name: reader
    image: busybox
    command: ["sh", "-c", "sleep 3600"]
    volumeMounts:
    - name: logs
      mountPath: /var/log
      readOnly: true`,
};

const t2 = {
  id: 'adb-2',
  domain: 'Application Design and Build',
  points: 7,
  title: '一次性批次 Job',
  prompt: `建立一個名為 "batch-echo" 的 Job：
  - image: busybox
  - 容器印出字串 "Processing batch"（例如 command: sh -c "echo Processing batch"）
  - spec.completions 設為 3（需成功完成 3 次）
  - restartPolicy 設為 Never`,
  seed() {},
  validate(store) {
    const j = store.get('default', 'Job', 'batch-echo');
    const checks = [];
    checks.push(check('Job "batch-echo" 存在', !!j));
    if (!j) return { checks };
    checks.push(check('completions 設為 3', j.spec.completions === 3));
    checks.push(check('restartPolicy 為 Never', j.spec.template.spec.restartPolicy === 'Never'));
    const c = cnt(j.spec.template.spec, undefined);
    checks.push(check('容器 image 為 busybox', !!c && /busybox/.test(c.image)));
    return { checks };
  },
  solution: `apiVersion: batch/v1
kind: Job
metadata:
  name: batch-echo
spec:
  completions: 3
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: batch-echo
        image: busybox
        command: ["sh", "-c", "echo Processing batch"]`,
};

const t3 = {
  id: 'adb-3',
  domain: 'Application Design and Build',
  points: 6,
  title: 'CronJob 排程任務',
  prompt: `建立一個名為 "heartbeat" 的 CronJob：
  - schedule 為每 5 分鐘一次："*/5 * * * *"
  - image: busybox，印出字串 "heartbeat"
  - 建立後請將它暫停：spec.suspend 設為 true`,
  seed() {},
  validate(store) {
    const cj = store.get('default', 'CronJob', 'heartbeat');
    const checks = [];
    checks.push(check('CronJob "heartbeat" 存在', !!cj));
    if (!cj) return { checks };
    checks.push(check('schedule 為 "*/5 * * * *"', cj.spec.schedule === '*/5 * * * *'));
    checks.push(check('suspend 為 true', cj.spec.suspend === true));
    const c = cnt(cj.spec.jobTemplate.spec.template.spec, undefined);
    checks.push(check('容器 image 為 busybox', !!c && /busybox/.test(c.image)));
    return { checks };
  },
  solution: `apiVersion: batch/v1
kind: CronJob
metadata:
  name: heartbeat
spec:
  schedule: "*/5 * * * *"
  suspend: true
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
          - name: heartbeat
            image: busybox
            command: ["sh", "-c", "echo heartbeat"]`,
};

// ---------------- Domain 2: Application Deployment (20%) ----------------

const t4 = {
  id: 'ad-1',
  domain: 'Application Deployment',
  points: 7,
  title: 'Deployment 滾動升級',
  prompt: `建立一個名為 "web" 的 Deployment：image nginx:1.25，replicas=3。
  建立成功後，將它的 image 升級為 nginx:1.26（可用 "kubectl set image" 或修改 manifest 後重新 apply），
  並確認 rollout 完成（"kubectl rollout status deployment/web"）。`,
  seed() {},
  validate(store) {
    const d = store.get('default', 'Deployment', 'web');
    const checks = [];
    checks.push(check('Deployment "web" 存在', !!d));
    if (!d) return { checks };
    checks.push(check('replicas 為 3', d.spec.replicas === 3));
    const c = cnt(d.spec.template.spec, undefined);
    checks.push(check('容器 image 已更新為 nginx:1.26', !!c && c.image === 'nginx:1.26'));
    checks.push(check('發生過一次 rollout（image 變更歷史 >= 2）', (d._history || []).length >= 2));
    return { checks };
  },
  solution: `kubectl create deployment web --image=nginx:1.25 --replicas=3
kubectl set image deployment/web web=nginx:1.26
kubectl rollout status deployment/web`,
};

const t5 = {
  id: 'ad-2',
  domain: 'Application Deployment',
  points: 6,
  title: '調整 Deployment 副本數',
  prompt: `Deployment "api"（namespace default）已存在，目前 replicas=2。請將它 scale 到 5 個副本。`,
  seed(store) {
    const doc = {
      kind: 'Deployment',
      metadata: { name: 'api', namespace: 'default', labels: { app: 'api' } },
      spec: { replicas: 2, selector: { matchLabels: { app: 'api' } }, template: { metadata: { labels: { app: 'api' } }, spec: { containers: [{ name: 'api', image: 'httpd:2.4' }] } } },
    };
    materialize(doc, store);
  },
  validate(store) {
    const d = store.get('default', 'Deployment', 'api');
    const checks = [];
    checks.push(check('Deployment "api" 存在', !!d));
    if (!d) return { checks };
    checks.push(check('spec.replicas 為 5', d.spec.replicas === 5));
    const pods = store.childPods('ReplicaSet', d._rsName, 'default');
    checks.push(check('實際 Pod 數量為 5', pods.length === 5));
    return { checks };
  },
  solution: `kubectl scale deployment/api --replicas=5`,
};

const t6 = {
  id: 'ad-3',
  domain: 'Application Deployment',
  points: 7,
  title: 'Service 切換流量（Blue/Green）',
  prompt: `已存在兩組 Deployment："app-blue"（labels: app=app, version=blue）與 "app-green"（labels: app=app, version=green），
  以及一個 Service "app-svc"，目前 selector 指向 version=blue。
  請修改 Service "app-svc" 的 selector，把流量切換到 version=green。`,
  seed(store) {
    ['blue', 'green'].forEach((ver) => {
      materialize({
        kind: 'Deployment',
        metadata: { name: `app-${ver}`, namespace: 'default', labels: { app: 'app', version: ver } },
        spec: { replicas: 2, selector: { matchLabels: { app: 'app', version: ver } }, template: { metadata: { labels: { app: 'app', version: ver } }, spec: { containers: [{ name: 'app', image: `demo:${ver}` }] } } },
      }, store);
    });
    materialize({
      kind: 'Service',
      metadata: { name: 'app-svc', namespace: 'default' },
      spec: { selector: { app: 'app', version: 'blue' }, ports: [{ port: 80, targetPort: 8080 }] },
    }, store);
  },
  validate(store) {
    const s = store.get('default', 'Service', 'app-svc');
    const checks = [];
    checks.push(check('Service "app-svc" 存在', !!s));
    if (!s) return { checks };
    checks.push(check('selector.version 已改為 "green"', s.spec.selector && s.spec.selector.version === 'green'));
    return { checks };
  },
  solution: `kubectl patch service app-svc -p '{"spec":{"selector":{"app":"app","version":"green"}}}'
# 或 kubectl edit service app-svc`,
};

// ---------------- Domain 3: Application Observability and Maintenance (15%) ----------------

const t7 = {
  id: 'obs-1',
  domain: 'Application Observability and Maintenance',
  points: 5,
  title: '設定健康檢查探針',
  prompt: `Deployment "probe-demo"（namespace default，image nginx）已存在但沒有探針。
  請為其容器加上：
  - readinessProbe: httpGet path=/ port=80, initialDelaySeconds=5, periodSeconds=10
  - livenessProbe: httpGet path=/ port=80, initialDelaySeconds=5, periodSeconds=10`,
  seed(store) {
    materialize({
      kind: 'Deployment',
      metadata: { name: 'probe-demo', namespace: 'default', labels: { app: 'probe-demo' } },
      spec: { replicas: 1, selector: { matchLabels: { app: 'probe-demo' } }, template: { metadata: { labels: { app: 'probe-demo' } }, spec: { containers: [{ name: 'nginx', image: 'nginx:1.25' }] } } },
    }, store);
  },
  validate(store) {
    const d = store.get('default', 'Deployment', 'probe-demo');
    const checks = [];
    checks.push(check('Deployment "probe-demo" 存在', !!d));
    if (!d) return { checks };
    const c = cnt(d.spec.template.spec, 'nginx');
    const lp = c && c.livenessProbe && c.livenessProbe.httpGet;
    const rp = c && c.readinessProbe && c.readinessProbe.httpGet;
    checks.push(check('livenessProbe.httpGet 設定正確（path=/, port=80）', !!lp && String(lp.path) === '/' && Number(lp.port) === 80));
    checks.push(check('readinessProbe.httpGet 設定正確（path=/, port=80）', !!rp && String(rp.path) === '/' && Number(rp.port) === 80));
    return { checks };
  },
  solution: `containers:
- name: nginx
  image: nginx:1.25
  readinessProbe:
    httpGet: {path: /, port: 80}
    initialDelaySeconds: 5
    periodSeconds: 10
  livenessProbe:
    httpGet: {path: /, port: 80}
    initialDelaySeconds: 5
    periodSeconds: 10
# kubectl edit deployment probe-demo 或修改 YAML 後 kubectl apply -f`,
};

const t8 = {
  id: 'obs-2',
  domain: 'Application Observability and Maintenance',
  points: 5,
  title: '設定資源requests/limits',
  prompt: `Deployment "limited"（namespace default，image nginx）已存在但沒有設定資源。
  請為其容器設定：
  - requests: cpu=100m, memory=64Mi
  - limits: cpu=250m, memory=128Mi`,
  seed(store) {
    materialize({
      kind: 'Deployment',
      metadata: { name: 'limited', namespace: 'default', labels: { app: 'limited' } },
      spec: { replicas: 1, selector: { matchLabels: { app: 'limited' } }, template: { metadata: { labels: { app: 'limited' } }, spec: { containers: [{ name: 'nginx', image: 'nginx:1.25' }] } } },
    }, store);
  },
  validate(store) {
    const d = store.get('default', 'Deployment', 'limited');
    const checks = [];
    checks.push(check('Deployment "limited" 存在', !!d));
    if (!d) return { checks };
    const c = cnt(d.spec.template.spec, 'nginx');
    const req = c && c.resources && c.resources.requests;
    const lim = c && c.resources && c.resources.limits;
    checks.push(check('requests.cpu=100m, requests.memory=64Mi', !!req && String(req.cpu) === '100m' && String(req.memory) === '64Mi'));
    checks.push(check('limits.cpu=250m, limits.memory=128Mi', !!lim && String(lim.cpu) === '250m' && String(lim.memory) === '128Mi'));
    return { checks };
  },
  solution: `resources:
  requests: {cpu: 100m, memory: 64Mi}
  limits: {cpu: 250m, memory: 128Mi}`,
};

const t9 = {
  id: 'obs-3',
  domain: 'Application Observability and Maintenance',
  points: 5,
  title: '排查 CrashLoopBackOff',
  prompt: `Deployment "broken"（namespace default）的 Pod 目前處於 CrashLoopBackOff 狀態。
  請使用 "kubectl describe pod" / "kubectl logs" 找出根因，並修正讓 Pod 恢復 Running。
  提示：檢查容器的 command 是否有打錯字。`,
  seed(store) {
    const doc = {
      kind: 'Deployment',
      metadata: { name: 'broken', namespace: 'default', labels: { app: 'broken' } },
      spec: { replicas: 1, selector: { matchLabels: { app: 'broken' } }, template: { metadata: { labels: { app: 'broken' } }, spec: { containers: [{ name: 'app', image: 'busybox', command: ['sh', '-c', 'ech hello; sleep 3600'] }] } } },
    };
    const d = materialize(doc, store);
    store.childPods('ReplicaSet', d._rsName, 'default').forEach((p) => {
      p._logs[p.spec.containers[0].name] = 'sh: ech: not found\n';
      store.put(p);
    });
  },
  validate(store) {
    const d = store.get('default', 'Deployment', 'broken');
    const checks = [];
    checks.push(check('Deployment "broken" 存在', !!d));
    if (!d) return { checks };
    const pods = store.childPods('ReplicaSet', d._rsName, 'default');
    const healthy = pods.length > 0 && pods.every((p) => (p.status.containerStatuses || []).every((cs) => cs.ready));
    checks.push(check('修正後所有 Pod 皆為 Running 且 Ready', healthy));
    return { checks };
  },
  solution: `kubectl set image deployment/broken app=busybox --dry-run=client
# 實際上需修正 command：
kubectl edit deployment broken
# 把 "ech hello" 改成 "echo hello"`,
};

// ---------------- Domain 4: Application Environment, Configuration and Security (25%) ----------------

const t10 = {
  id: 'cfg-1',
  domain: 'Application Environment, Configuration and Security',
  points: 7,
  title: 'ConfigMap 掛載為 Volume',
  prompt: `建立一個 ConfigMap "app-config"，內含 key "app.properties"，值為：
    color=blue
    size=large
  接著建立 Pod "config-consumer"，image busybox，command "sh -c sleep 3600"，
  將此 ConfigMap 掛載到容器路徑 /etc/config。`,
  seed() {},
  validate(store) {
    const checks = [];
    const cm = store.get('default', 'ConfigMap', 'app-config');
    checks.push(check('ConfigMap "app-config" 存在', !!cm));
    if (cm) {
      checks.push(check('data["app.properties"] 內容包含 color=blue 與 size=large',
        !!cm.data && /color=blue/.test(cm.data['app.properties'] || '') && /size=large/.test(cm.data['app.properties'] || '')));
    }
    const p = store.get('default', 'Pod', 'config-consumer');
    checks.push(check('Pod "config-consumer" 存在', !!p));
    if (p) {
      const vol = (p.spec.volumes || []).find((v) => v.configMap && v.configMap.name === 'app-config');
      checks.push(check('Pod 定義了引用 app-config 的 volume', !!vol));
      const c = cnt(p.spec, undefined);
      const mount = c && vol && (c.volumeMounts || []).find((m) => m.name === vol.name && m.mountPath === '/etc/config');
      checks.push(check('容器將該 volume 掛載到 /etc/config', !!mount));
    }
    return { checks };
  },
  solution: `apiVersion: v1
kind: ConfigMap
metadata:
  name: app-config
data:
  app.properties: |
    color=blue
    size=large
---
apiVersion: v1
kind: Pod
metadata:
  name: config-consumer
spec:
  volumes:
  - name: cfg
    configMap:
      name: app-config
  containers:
  - name: app
    image: busybox
    command: ["sh", "-c", "sleep 3600"]
    volumeMounts:
    - name: cfg
      mountPath: /etc/config`,
};

const t11 = {
  id: 'cfg-2',
  domain: 'Application Environment, Configuration and Security',
  points: 6,
  title: 'Secret 注入為環境變數',
  prompt: `建立一個 generic Secret "db-secret"，包含 username=admin、password=S3cr3t!。
  接著建立 Pod "db-client"，image busybox，command "sh -c sleep 3600"，
  將該 Secret 的兩個 key 分別以環境變數 DB_USERNAME、DB_PASSWORD 注入容器。`,
  seed() {},
  validate(store) {
    const checks = [];
    const sec = store.get('default', 'Secret', 'db-secret');
    checks.push(check('Secret "db-secret" 存在', !!sec));
    if (sec) {
      checks.push(check('username=admin, password=S3cr3t!',
        decodeB64(sec.data?.username) === 'admin' && decodeB64(sec.data?.password) === 'S3cr3t!'));
    }
    const p = store.get('default', 'Pod', 'db-client');
    checks.push(check('Pod "db-client" 存在', !!p));
    if (p) {
      const c = cnt(p.spec, undefined);
      const envU = c && (c.env || []).find((e) => e.name === 'DB_USERNAME');
      const envP = c && (c.env || []).find((e) => e.name === 'DB_PASSWORD');
      checks.push(check('DB_USERNAME 來自 secretKeyRef(db-secret, username)',
        !!envU && envU.valueFrom?.secretKeyRef?.name === 'db-secret' && envU.valueFrom?.secretKeyRef?.key === 'username'));
      checks.push(check('DB_PASSWORD 來自 secretKeyRef(db-secret, password)',
        !!envP && envP.valueFrom?.secretKeyRef?.name === 'db-secret' && envP.valueFrom?.secretKeyRef?.key === 'password'));
    }
    return { checks };
  },
  solution: `kubectl create secret generic db-secret --from-literal=username=admin --from-literal=password=S3cr3t!
---
apiVersion: v1
kind: Pod
metadata:
  name: db-client
spec:
  containers:
  - name: app
    image: busybox
    command: ["sh", "-c", "sleep 3600"]
    env:
    - name: DB_USERNAME
      valueFrom: {secretKeyRef: {name: db-secret, key: username}}
    - name: DB_PASSWORD
      valueFrom: {secretKeyRef: {name: db-secret, key: password}}`,
};

const t12 = {
  id: 'cfg-3',
  domain: 'Application Environment, Configuration and Security',
  points: 6,
  title: 'ServiceAccount 與 RBAC',
  prompt: `1. 建立 ServiceAccount "pod-reader-sa"
  2. 建立 Role "pod-reader"：允許對 resource "pods" 執行 get、list、watch
  3. 建立 RoleBinding "pod-reader-binding"：把 Role "pod-reader" 綁定給 ServiceAccount "pod-reader-sa"
  4. 建立 Pod "sa-test"（image busybox, command sleep 3600），並指定 spec.serviceAccountName 為 "pod-reader-sa"`,
  seed() {},
  validate(store) {
    const checks = [];
    const sa = store.get('default', 'ServiceAccount', 'pod-reader-sa');
    checks.push(check('ServiceAccount "pod-reader-sa" 存在', !!sa));
    const role = store.get('default', 'Role', 'pod-reader');
    const roleOk = !!role && (role.rules || []).some((r) => (r.resources || []).includes('pods') &&
      ['get', 'list', 'watch'].every((v) => (r.verbs || []).includes(v)));
    checks.push(check('Role "pod-reader" 允許 get/list/watch pods', roleOk));
    const rb = store.get('default', 'RoleBinding', 'pod-reader-binding');
    const rbOk = !!rb && rb.roleRef?.name === 'pod-reader' &&
      (rb.subjects || []).some((s) => s.kind === 'ServiceAccount' && s.name === 'pod-reader-sa');
    checks.push(check('RoleBinding 綁定 pod-reader -> pod-reader-sa', rbOk));
    const p = store.get('default', 'Pod', 'sa-test');
    checks.push(check('Pod "sa-test" 使用該 ServiceAccount', !!p && p.spec.serviceAccountName === 'pod-reader-sa'));
    return { checks };
  },
  solution: `kubectl create serviceaccount pod-reader-sa
kubectl create role pod-reader --verb=get,list,watch --resource=pods
kubectl create rolebinding pod-reader-binding --role=pod-reader --serviceaccount=default:pod-reader-sa
kubectl run sa-test --image=busybox --restart=Never --command -- sh -c "sleep 3600"
kubectl edit pod sa-test   # 加上 spec.serviceAccountName: pod-reader-sa`,
};

const t13 = {
  id: 'cfg-4',
  domain: 'Application Environment, Configuration and Security',
  points: 6,
  title: 'SecurityContext 設定',
  prompt: `建立 Pod "secure-pod"，image busybox，command "sh -c sleep 3600"：
  - Pod 層級 securityContext：runAsNonRoot=true, runAsUser=1000
  - 容器層級 securityContext：allowPrivilegeEscalation=false`,
  seed() {},
  validate(store) {
    const checks = [];
    const p = store.get('default', 'Pod', 'secure-pod');
    checks.push(check('Pod "secure-pod" 存在', !!p));
    if (p) {
      const sc = p.spec.securityContext || {};
      checks.push(check('Pod securityContext: runAsNonRoot=true, runAsUser=1000', sc.runAsNonRoot === true && Number(sc.runAsUser) === 1000));
      const c = cnt(p.spec, undefined);
      checks.push(check('容器 securityContext: allowPrivilegeEscalation=false', c && c.securityContext && c.securityContext.allowPrivilegeEscalation === false));
    }
    return { checks };
  },
  solution: `apiVersion: v1
kind: Pod
metadata:
  name: secure-pod
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
  containers:
  - name: app
    image: busybox
    command: ["sh", "-c", "sleep 3600"]
    securityContext:
      allowPrivilegeEscalation: false`,
};

// ---------------- Domain 5: Services and Networking (20%) ----------------

const t14 = {
  id: 'net-1',
  domain: 'Services and Networking',
  points: 7,
  title: '建立 ClusterIP Service',
  prompt: `Deployment "catalog"（labels app=catalog，容器 containerPort 8080）已存在。
  請建立一個 Service "catalog-svc"，type 為 ClusterIP，把 port 80 轉送到 Pod 的 containerPort 8080。`,
  seed(store) {
    materialize({
      kind: 'Deployment',
      metadata: { name: 'catalog', namespace: 'default', labels: { app: 'catalog' } },
      spec: { replicas: 2, selector: { matchLabels: { app: 'catalog' } }, template: { metadata: { labels: { app: 'catalog' } }, spec: { containers: [{ name: 'catalog', image: 'nginx:1.25', ports: [{ containerPort: 8080 }] }] } } },
    }, store);
  },
  validate(store) {
    const checks = [];
    const s = store.get('default', 'Service', 'catalog-svc');
    checks.push(check('Service "catalog-svc" 存在', !!s));
    if (s) {
      checks.push(check('type 為 ClusterIP', (s.spec.type || 'ClusterIP') === 'ClusterIP'));
      checks.push(check('selector 對應 app=catalog', matchesLabels({ app: 'catalog' }, s.spec.selector)));
      const port = (s.spec.ports || []).find((p) => Number(p.port) === 80);
      checks.push(check('port 80 -> targetPort 8080', !!port && Number(port.targetPort) === 8080));
    }
    return { checks };
  },
  solution: `kubectl expose deployment catalog --name=catalog-svc --port=80 --target-port=8080`,
};

const t15 = {
  id: 'net-2',
  domain: 'Services and Networking',
  points: 7,
  title: '建立 Ingress',
  prompt: `Service "web-svc"（port 80）已存在。請建立一個 Ingress "web-ingress"：
  - ingressClassName: nginx
  - host: shop.example.com
  - path: / (pathType Prefix)，導向 service "web-svc" port 80`,
  seed(store) {
    materialize({
      kind: 'Deployment',
      metadata: { name: 'web', namespace: 'default', labels: { app: 'web' } },
      spec: { replicas: 2, selector: { matchLabels: { app: 'web' } }, template: { metadata: { labels: { app: 'web' } }, spec: { containers: [{ name: 'web', image: 'nginx:1.25', ports: [{ containerPort: 80 }] }] } } },
    }, store);
    materialize({
      kind: 'Service',
      metadata: { name: 'web-svc', namespace: 'default' },
      spec: { selector: { app: 'web' }, ports: [{ port: 80, targetPort: 80 }] },
    }, store);
  },
  validate(store) {
    const checks = [];
    const ing = store.get('default', 'Ingress', 'web-ingress');
    checks.push(check('Ingress "web-ingress" 存在', !!ing));
    if (ing) {
      checks.push(check('ingressClassName 為 nginx', ing.spec.ingressClassName === 'nginx'));
      const rule = (ing.spec.rules || [])[0];
      checks.push(check('host 為 shop.example.com', !!rule && rule.host === 'shop.example.com'));
      const path = rule && rule.http && rule.http.paths && rule.http.paths[0];
      checks.push(check('path "/" 導向 service web-svc port 80', !!path && path.path === '/' &&
        path.backend?.service?.name === 'web-svc' && Number(path.backend?.service?.port?.number) === 80));
    }
    return { checks };
  },
  solution: `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web-ingress
spec:
  ingressClassName: nginx
  rules:
  - host: shop.example.com
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: web-svc
            port: {number: 80}`,
};

const t16 = {
  id: 'net-3',
  domain: 'Services and Networking',
  points: 6,
  title: '建立 NetworkPolicy',
  prompt: `叢集中已有帶有 label role=db 與 role=api 的 Pod。
  請建立一個 NetworkPolicy "db-netpol"：
  - 套用在 label role=db 的 Pod 上
  - 只允許來自帶有 label role=api 的 Pod、對 TCP port 5432 的 ingress 流量`,
  seed(store) {
    materialize({ kind: 'Pod', metadata: { name: 'database-0', namespace: 'default', labels: { role: 'db' } }, spec: { containers: [{ name: 'db', image: 'postgres:16' }] } }, store);
    materialize({ kind: 'Pod', metadata: { name: 'api-0', namespace: 'default', labels: { role: 'api' } }, spec: { containers: [{ name: 'api', image: 'nginx:1.25' }] } }, store);
  },
  validate(store) {
    const checks = [];
    const np = store.get('default', 'NetworkPolicy', 'db-netpol');
    checks.push(check('NetworkPolicy "db-netpol" 存在', !!np));
    if (np) {
      checks.push(check('podSelector 選到 role=db', matchesLabels({ role: 'db' }, np.spec.podSelector?.matchLabels)));
      checks.push(check('policyTypes 包含 Ingress', (np.spec.policyTypes || []).includes('Ingress')));
      const fromSel = np.spec.ingress?.[0]?.from?.[0]?.podSelector?.matchLabels;
      checks.push(check('只允許來自 role=api 的流量', matchesLabels({ role: 'api' }, fromSel)));
      const port = np.spec.ingress?.[0]?.ports?.[0];
      checks.push(check('限制在 TCP port 5432', !!port && Number(port.port) === 5432 && (port.protocol || 'TCP') === 'TCP'));
    }
    return { checks };
  },
  solution: `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: db-netpol
spec:
  podSelector:
    matchLabels: {role: db}
  policyTypes: [Ingress]
  ingress:
  - from:
    - podSelector:
        matchLabels: {role: api}
    ports:
    - protocol: TCP
      port: 5432`,
};

export const TASKS = [t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, t11, t12, t13, t14, t15, t16];

export const DOMAINS = [
  { name: 'Application Design and Build', weight: 20 },
  { name: 'Application Deployment', weight: 20 },
  { name: 'Application Observability and Maintenance', weight: 15 },
  { name: 'Application Environment, Configuration and Security', weight: 25 },
  { name: 'Services and Networking', weight: 20 },
];
