import { TASKS, DOMAINS } from './tasks.js';
import { ClusterStore } from './clusterStore.js';
import { VirtualFS } from './fileSystem.js';
import { KubectlEngine } from './kubectlEngine.js';
import { Terminal } from './terminal.js';

const $ = (sel) => document.querySelector(sel);

const state = {
  mode: 'full',
  durationMin: 90,
  selectedTasks: [],
  runtimes: new Map(), // taskId -> {store, fs, engine, terminal, container, flagged, lastResult}
  currentIndex: 0,
  timerEnd: null,
  timerHandle: null,
  finished: false,
};

// ---------- start screen ----------

function buildDomainCheckboxes() {
  const el = $('#domain-checkboxes');
  el.innerHTML = '';
  DOMAINS.forEach((d) => {
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = true;
    cb.dataset.domain = d.name;
    label.append(cb, document.createTextNode(` ${d.name} (${d.weight}%)`));
    el.appendChild(label);
  });
}

function loadHistory() {
  try { return JSON.parse(localStorage.getItem('ckad-mock-history') || '[]'); } catch { return []; }
}
function saveHistoryEntry(entry) {
  const h = loadHistory();
  h.unshift(entry);
  localStorage.setItem('ckad-mock-history', JSON.stringify(h.slice(0, 20)));
}
function renderHistory() {
  const h = loadHistory();
  const panel = $('#history-panel');
  if (!h.length) { panel.innerHTML = ''; return; }
  panel.innerHTML = '<h3 style="color:var(--accent);font-size:14px;margin:0 0 8px;">過去成績</h3>' +
    h.map((e) => `<div class="history-row"><span>${e.date}・${e.mode === 'full' ? '完整模擬考' : '分類練習'}</span><span>${e.scorePct}%</span></div>`).join('');
}

document.querySelectorAll('input[name="mode"]').forEach((r) => {
  r.addEventListener('change', () => {
    const mode = document.querySelector('input[name="mode"]:checked').value;
    $('#timer-group').hidden = mode !== 'full';
    $('#domain-group').hidden = mode !== 'practice';
  });
});

$('#btn-start').addEventListener('click', startExam);

function startExam() {
  state.mode = document.querySelector('input[name="mode"]:checked').value;
  state.durationMin = Number($('#select-duration').value);
  state.finished = false;

  if (state.mode === 'full') {
    state.selectedTasks = [...TASKS];
  } else {
    const activeDomains = new Set([...document.querySelectorAll('#domain-checkboxes input:checked')].map((cb) => cb.dataset.domain));
    state.selectedTasks = TASKS.filter((t) => activeDomains.has(t.domain));
    if (state.selectedTasks.length === 0) state.selectedTasks = [...TASKS];
  }

  state.runtimes = new Map();
  state.currentIndex = 0;
  const hosts = $('#terminal-hosts');
  hosts.innerHTML = '';

  state.selectedTasks.forEach((task, i) => {
    const store = new ClusterStore();
    const fs = new VirtualFS();
    try { task.seed(store, fs); } catch (e) { console.error('seed failed for', task.id, e); }
    const engine = new KubectlEngine(store, fs);
    const container = document.createElement('div');
    container.className = 'terminal-host';
    container.style.position = 'absolute';
    container.style.inset = '0';
    container.hidden = i !== 0;
    hosts.appendChild(container);
    const terminal = new Terminal(container, engine, fs, { prompt: 'candidate@ckad ~ $ ' });
    terminal.reset(`# 題目 ${i + 1}: ${task.title}\n# 輸入 kubectl 指令開始作答（支援 kubectl / k 別名、vi/nano、heredoc）`);
    state.runtimes.set(task.id, { store, fs, engine, terminal, container, flagged: false, lastResult: null });
  });

  buildSidebar();
  renderTask();

  $('#screen-start').hidden = true;
  $('#screen-result').hidden = true;
  $('#screen-exam').hidden = false;
  $('#exam-status').hidden = false;
  $('#btn-check').style.display = state.mode === 'practice' ? '' : 'none';
  $('#btn-solution').style.display = state.mode === 'practice' ? '' : 'none';

  if (state.mode === 'full') {
    state.timerEnd = Date.now() + state.durationMin * 60 * 1000;
    tickTimer();
    state.timerHandle = setInterval(tickTimer, 1000);
    $('#timer').hidden = false;
  } else {
    $('#timer').hidden = true;
    clearInterval(state.timerHandle);
  }
}

function tickTimer() {
  const remain = Math.max(0, state.timerEnd - Date.now());
  const m = Math.floor(remain / 60000);
  const s = Math.floor((remain % 60000) / 1000);
  const el = $('#timer');
  el.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  el.classList.toggle('low', remain < 5 * 60 * 1000);
  if (remain <= 0) {
    clearInterval(state.timerHandle);
    finishExam();
  }
}

// ---------- sidebar & task panel ----------

function buildSidebar() {
  const el = $('#task-sidebar');
  el.innerHTML = '';
  state.selectedTasks.forEach((task, i) => {
    const item = document.createElement('div');
    item.className = 'sidebar-item';
    item.dataset.index = i;
    item.innerHTML = `<span class="num">${i + 1}</span><span class="label">${escapeHtml(task.title)}</span><span class="flag-dot" hidden>★</span>`;
    item.addEventListener('click', () => { state.currentIndex = i; renderTask(); });
    el.appendChild(item);
  });
  highlightSidebar();
}

function highlightSidebar() {
  $('#task-sidebar').querySelectorAll('.sidebar-item').forEach((item, i) => {
    item.classList.toggle('active', i === state.currentIndex);
    const rt = state.runtimes.get(state.selectedTasks[i].id);
    item.querySelector('.flag-dot').hidden = !rt.flagged;
  });
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderTask() {
  const task = state.selectedTasks[state.currentIndex];
  const rt = state.runtimes.get(task.id);
  $('#task-title').textContent = `題目 ${state.currentIndex + 1} / ${state.selectedTasks.length}：${task.title}`;
  $('#task-domain').textContent = task.domain;
  $('#task-points').textContent = `${task.points} 分`;
  $('#task-prompt').textContent = task.prompt;
  $('#task-check-result').innerHTML = '';
  $('#task-solution').hidden = true;
  $('#task-solution').textContent = task.solution || '';
  $('#chk-flag').checked = rt.flagged;
  $('#task-progress').textContent = `題目 ${state.currentIndex + 1} / ${state.selectedTasks.length}`;

  [...$('#terminal-hosts').children].forEach((c, i) => { c.hidden = i !== state.currentIndex; });
  rt.terminal.focus();
  highlightSidebar();
}

$('#chk-flag').addEventListener('change', (e) => {
  const task = state.selectedTasks[state.currentIndex];
  state.runtimes.get(task.id).flagged = e.target.checked;
  highlightSidebar();
});

$('#btn-prev').addEventListener('click', () => {
  if (state.currentIndex > 0) { state.currentIndex--; renderTask(); }
});
$('#btn-next').addEventListener('click', () => {
  if (state.currentIndex < state.selectedTasks.length - 1) { state.currentIndex++; renderTask(); }
});

$('#btn-reset-task').addEventListener('click', () => {
  if (!confirm('確定要重置這一題的叢集環境與終端機嗎？所有操作將被清除。')) return;
  const task = state.selectedTasks[state.currentIndex];
  const old = state.runtimes.get(task.id);
  const store = new ClusterStore();
  const fs = new VirtualFS();
  try { task.seed(store, fs); } catch (e) { console.error(e); }
  const engine = new KubectlEngine(store, fs);
  old.container.innerHTML = '';
  const terminal = new Terminal(old.container, engine, fs, { prompt: 'candidate@ckad ~ $ ' });
  terminal.reset(`# 題目 ${state.currentIndex + 1}: ${task.title}（已重置）`);
  state.runtimes.set(task.id, { store, fs, engine, terminal, container: old.container, flagged: old.flagged, lastResult: null });
  renderTask();
});

$('#btn-check').addEventListener('click', () => {
  const task = state.selectedTasks[state.currentIndex];
  const rt = state.runtimes.get(task.id);
  const result = task.validate(rt.store, rt.fs);
  rt.lastResult = result;
  renderCheckResult(result);
});

function renderCheckResult(result) {
  const el = $('#task-check-result');
  const total = result.checks.length;
  const passed = result.checks.filter((c) => c.ok).length;
  el.innerHTML = `<div style="margin-bottom:6px;font-weight:600;">${passed}/${total} 項通過</div>` +
    result.checks.map((c) => `<div class="check-row ${c.ok ? 'check-ok' : 'check-fail'}">${c.ok ? '✔' : '✘'} <span>${escapeHtml(c.label)}</span></div>`).join('');
}

$('#btn-solution').addEventListener('click', () => {
  const el = $('#task-solution');
  el.hidden = !el.hidden;
});

// ---------- editor modal (vi/nano/kubectl edit) ----------

let activeEditorSave = null;
document.addEventListener('ckad:openEditor', (e) => {
  const { filename, content, onSave, onCancel } = e.detail;
  $('#editor-filename').textContent = filename;
  $('#editor-textarea').value = content;
  $('#editor-modal').hidden = false;
  $('#editor-textarea').focus();
  activeEditorSave = { onSave, onCancel };
});

$('#editor-save').addEventListener('click', () => {
  $('#editor-modal').hidden = true;
  const text = $('#editor-textarea').value;
  const cb = activeEditorSave;
  activeEditorSave = null;
  if (cb) cb.onSave(text);
});
$('#editor-cancel').addEventListener('click', () => {
  $('#editor-modal').hidden = true;
  const cb = activeEditorSave;
  activeEditorSave = null;
  if (cb) cb.onCancel();
});

// ---------- finishing & results ----------

$('#btn-finish').addEventListener('click', () => {
  if (confirm('確定要結束並交卷嗎？交卷後將顯示所有題目的評分結果。')) finishExam();
});

function finishExam() {
  if (state.finished) return;
  state.finished = true;
  clearInterval(state.timerHandle);

  const results = state.selectedTasks.map((task) => {
    const rt = state.runtimes.get(task.id);
    const r = task.validate(rt.store, rt.fs);
    const total = r.checks.length;
    const passed = r.checks.filter((c) => c.ok).length;
    const fraction = total ? passed / total : 0;
    return { task, checks: r.checks, fraction, awarded: fraction * task.points };
  });

  const totalPoints = state.selectedTasks.reduce((s, t) => s + t.points, 0);
  const awardedPoints = results.reduce((s, r) => s + r.awarded, 0);
  const scorePct = totalPoints ? Math.round((awardedPoints / totalPoints) * 1000) / 10 : 0;

  const byDomain = new Map();
  results.forEach((r) => {
    const d = byDomain.get(r.task.domain) || { points: 0, awarded: 0 };
    d.points += r.task.points;
    d.awarded += r.awarded;
    byDomain.set(r.task.domain, d);
  });

  renderResults(scorePct, byDomain, results);

  saveHistoryEntry({ date: new Date().toLocaleString('zh-TW'), mode: state.mode, scorePct });

  $('#screen-exam').hidden = true;
  $('#exam-status').hidden = true;
  $('#screen-result').hidden = false;
}

function renderResults(scorePct, byDomain, results) {
  const pass = scorePct >= 66;
  $('#result-summary').innerHTML = `<span class="${pass ? 'pass' : 'fail'}">${scorePct}%</span> <span style="font-size:16px;color:var(--muted);">（CKAD 及格線約 66%，僅供參考）</span>`;

  const domainsEl = $('#result-domains');
  domainsEl.innerHTML = '<h3 style="color:var(--accent);">各領域表現</h3>' + [...byDomain.entries()].map(([name, d]) => {
    const pct = d.points ? Math.round((d.awarded / d.points) * 100) : 0;
    return `<div class="domain-row"><div style="display:flex;justify-content:space-between;font-size:13px;"><span>${name}</span><span>${pct}%</span></div><div class="domain-bar-track"><div class="domain-bar-fill" style="width:${pct}%"></div></div></div>`;
  }).join('');

  const tasksEl = $('#result-tasks');
  tasksEl.innerHTML = '<h3 style="color:var(--accent);">逐題結果</h3>';
  results.forEach((r, i) => {
    const div = document.createElement('div');
    div.className = 'result-task';
    const pct = Math.round(r.fraction * 100);
    div.innerHTML = `<div class="result-task-head">
        <span>${pct === 100 ? '✔' : pct === 0 ? '✘' : '◐'} 題目 ${i + 1}：${escapeHtml(r.task.title)}</span>
        <span>${Math.round(r.awarded * 10) / 10} / ${r.task.points} 分</span>
      </div>
      <div class="checks">
        ${r.checks.map((c) => `<div class="check-row ${c.ok ? 'check-ok' : 'check-fail'}">${c.ok ? '✔' : '✘'} ${escapeHtml(c.label)}</div>`).join('')}
        <pre>${escapeHtml(r.task.solution || '')}</pre>
      </div>`;
    div.querySelector('.result-task-head').addEventListener('click', () => div.classList.toggle('open'));
    tasksEl.appendChild(div);
  });
}

$('#btn-restart').addEventListener('click', () => {
  $('#screen-result').hidden = true;
  $('#screen-start').hidden = false;
  renderHistory();
});

// ---------- init ----------

buildDomainCheckboxes();
renderHistory();
