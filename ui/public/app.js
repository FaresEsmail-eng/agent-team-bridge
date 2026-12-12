function loadSavedModels() {
  try {
    return JSON.parse(localStorage.getItem('atb_selected_models') || '{}');
  } catch {
    return {};
  }
}

function saveSelectedModels(map) {
  try {
    localStorage.setItem('atb_selected_models', JSON.stringify(map));
  } catch {
    // Non-fatal.
  }
}

const state = {
  version: '2.1.0',
  cwd: '',
  adapters: [],
  selectedModels: loadSavedModels(),
  modelSearchQueries: {},
  ownerFilter: 'all',
  taskSearch: '',
  transcriptSearch: '',
  selectedDiffFile: null,
  board: null,
  transcript: [],
  git: { isGitRepo: false, branch: null, files: [], diff: '' },
  runningJobs: [],
  editingTaskIndex: null,
  pendingAction: null,
  draggedTaskIndex: null,
};

const AGENT_COLORS = {
  agy: '#38bdf8',
  antigravity: '#38bdf8',
  codex: '#10b981',
  claude: '#f59e0b',
  opencode: '#a78bfa',
};

const $ = id => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function toast(message, kind = 'info') {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${kind === 'error' ? 'toast-error' : kind === 'ok' ? 'toast-ok' : ''}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function normalizeOwnerId(owner) {
  const lower = String(owner || '').toLowerCase();
  return lower === 'antigravity' ? 'agy' : lower;
}

function filterModels(models, query) {
  const list = Array.isArray(models) ? models : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list;
  const terms = q.split(/\s+/).filter(Boolean);
  return list.filter(m => {
    const haystack = `${m.id} ${m.label || ''}`.toLowerCase();
    return terms.every(t => haystack.includes(t));
  });
}

function buildModelOptionsHtml(allModels, query, selectedId, defaultLabel = 'CLI default') {
  const filtered = filterModels(allModels, query);
  const options = [`<option value="">${escapeHtml(defaultLabel)}</option>`];
  const hasSelectedInFiltered = filtered.some(m => m.id === selectedId);
  if (selectedId && !hasSelectedInFiltered) {
    const selectedObj = (allModels || []).find(m => m.id === selectedId);
    options.push(
      `<option value="${escapeHtml(selectedId)}" selected>${escapeHtml(
        selectedObj?.label || selectedId
      )} (selected)</option>`
    );
  }
  for (const m of filtered) {
    options.push(
      `<option value="${escapeHtml(m.id)}" ${selectedId === m.id ? 'selected' : ''}>${escapeHtml(
        m.label || m.id
      )}</option>`
    );
  }
  return { html: options.join(''), shownCount: filtered.length, totalCount: (allModels || []).length };
}

function renderAdapters() {
  const list = $('agentsList');
  const sessions = state.board?.sessions || {};

  if (!state.adapters.length) {
    list.innerHTML = '<div class="empty-hint">No adapters found.</div>';
    return;
  }

  list.innerHTML = state.adapters
    .map(a => {
      const color = AGENT_COLORS[a.id] || '#94a3b8';
      const sid = sessions[a.id];
      const query = state.modelSearchQueries[a.id] || '';
      const selected = state.selectedModels[a.id] || '';
      const { html: modelOptions, shownCount, totalCount } = buildModelOptionsHtml(
        a.models,
        query,
        selected,
        'CLI default'
      );
      const countText = query ? `${shownCount} / ${totalCount} matching` : `${totalCount} available`;

      return `
        <div class="agent-card" data-agent-card="${escapeHtml(a.id)}">
          <div class="agent-card-top">
            <div class="agent-name">
              <span class="agent-dot" style="background:${color}"></span>
              <span>${escapeHtml(a.displayName)}</span>
            </div>
            <span class="pill ${a.found ? 'pill-ready' : 'pill-missing'}">${a.found ? 'Ready' : 'Missing'}</span>
          </div>
          <div class="agent-meta">${
            a.found
              ? `${escapeHtml(a.version || 'installed')} · <code>${escapeHtml(a.id)}</code>`
              : escapeHtml(a.installHint || 'Not installed')
          }</div>
          ${
            a.found
              ? `<div class="agent-controls">
                  <div class="model-header-row">
                    <span>Model</span>
                    <span data-model-count="${escapeHtml(a.id)}">${escapeHtml(countText)}</span>
                  </div>
                  ${
                    totalCount > 6
                      ? `<input
                          type="search"
                          class="input model-search-input"
                          data-model-search="${escapeHtml(a.id)}"
                          value="${escapeHtml(query)}"
                          placeholder="Search ${totalCount} ${escapeHtml(a.id)} models..."
                        />`
                      : ''
                  }
                  <select class="input select-sm" data-agent-model="${escapeHtml(a.id)}">${modelOptions}</select>
                </div>`
              : ''
          }
          ${
            sid
              ? `<div class="session-pill">
                  <span title="${escapeHtml(sid)}">session: ${escapeHtml(sid.slice(0, 14))}…</span>
                  <button type="button" class="btn btn-xs btn-ghost" data-copy-session="${escapeHtml(a.id)}">Copy</button>
                </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('[data-model-search]').forEach(input => {
    input.addEventListener('input', e => {
      const agentId = e.target.dataset.modelSearch;
      const q = e.target.value;
      state.modelSearchQueries[agentId] = q;
      const adapter = state.adapters.find(a => a.id === agentId);
      const sel = list.querySelector(`[data-agent-model="${agentId}"]`);
      const countEl = list.querySelector(`[data-model-count="${agentId}"]`);
      const { html, shownCount, totalCount } = buildModelOptionsHtml(
        adapter?.models || [],
        q,
        state.selectedModels[agentId] || '',
        'CLI default'
      );
      if (sel) sel.innerHTML = html;
      if (countEl) countEl.textContent = q ? `${shownCount} / ${totalCount} matching` : `${totalCount} available`;
    });
  });

  list.querySelectorAll('[data-agent-model]').forEach(sel => {
    sel.addEventListener('change', e => {
      state.selectedModels[e.target.dataset.agentModel] = e.target.value;
      saveSelectedModels(state.selectedModels);
    });
  });

  list.querySelectorAll('[data-copy-session]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.copySession;
      const sid = state.board?.sessions?.[id];
      if (!sid) return;
      const cmd =
        id === 'agy'
          ? `agy --conversation ${sid}`
          : id === 'codex'
            ? `codex resume ${sid}`
            : id === 'claude'
              ? `claude --resume ${sid}`
              : `opencode --session ${sid}`;
      navigator.clipboard?.writeText(cmd);
      toast(`Copied: ${cmd}`, 'ok');
    });
  });

  populateAgentSelect($('chatTeammate'));
  populateAgentSelect($('fTaskOwner'));
  populateAgentSelect($('aAgent'));
}

function populateAgentSelect(selectEl, preserveValue = true) {
  if (!selectEl) return;
  const prev = preserveValue ? selectEl.value : '';
  selectEl.innerHTML = state.adapters
    .map(
      a =>
        `<option value="${escapeHtml(a.id)}">${escapeHtml(a.displayName)} (${escapeHtml(a.id)})${
          a.found ? '' : ' — not installed'
        }</option>`
    )
    .join('');
  if (prev && [...selectEl.options].some(o => o.value === prev)) {
    selectEl.value = prev;
  } else {
    const firstReady = state.adapters.find(a => a.found);
    if (firstReady) selectEl.value = firstReady.id;
  }
}

function populateActionModelSelect(agentId, query = '') {
  const adapter = state.adapters.find(a => a.id === agentId);
  const allModels = adapter?.models || [];
  const preferred = state.selectedModels[agentId] || '';
  const { html, shownCount, totalCount } = buildModelOptionsHtml(
    allModels,
    query,
    preferred,
    'Use agent default'
  );
  $('aModel').innerHTML = html;
  $('aModelLabel').textContent = query
    ? `Model Override (${shownCount} / ${totalCount} matching)`
    : `Model Override (${totalCount} available — defaults to agent card selection)`;
}

function renderJobsBanner() {
  const banner = $('jobsBanner');
  if (!state.runningJobs.length) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  banner.classList.remove('hidden');
  banner.innerHTML = state.runningJobs
    .map(job => {
      const secs = Math.max(0, Math.round((Date.now() - Date.parse(job.startedAt)) / 1000));
      return `
        <div class="job-chip">
          <span class="pulse"></span>
          <strong>${escapeHtml(job.teammate)}</strong>
          <span>${escapeHtml(job.action)}${job.taskId ? ` (${escapeHtml(job.taskId)})` : ''} · ${secs}s</span>
          <button type="button" class="btn btn-xs btn-danger" data-cancel-job="${escapeHtml(job.id)}">Stop</button>
        </div>
      `;
    })
    .join('');

  banner.querySelectorAll('[data-cancel-job]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/jobs/${encodeURIComponent(btn.dataset.cancelJob)}/cancel`, { method: 'POST' });
        toast('Cancelled running agent turn.', 'ok');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function matchesTaskFilters(task) {
  if (state.ownerFilter !== 'all' && normalizeOwnerId(task.owner) !== state.ownerFilter) {
    return false;
  }
  const q = state.taskSearch.trim().toLowerCase();
  if (!q) return true;
  const hay = `${task.id} ${task.title} ${task.owner} ${task.notes || ''} ${(task.files || []).join(' ')}`.toLowerCase();
  return hay.includes(q);
}

function renderBoard() {
  const board = state.board;
  $('goalInput').value = board?.goal || '';
  $('contextInput').value = board?.shared_context || '';

  const tasks = board?.tasks || [];
  $('taskCount').textContent = String(tasks.length);

  const buckets = { pending: [], in_progress: [], review: [], done: [] };
  tasks.forEach((task, index) => {
    if (!matchesTaskFilters(task)) return;
    const col = buckets[task.status] ? task.status : 'pending';
    buckets[col].push({ task, index });
  });

  for (const [colKey, items] of Object.entries(buckets)) {
    $(`count-${colKey}`).textContent = String(items.length);
    const body = $(`col-${colKey}`);
    if (!items.length) {
      body.innerHTML = '<div class="empty-hint">No tasks</div>';
      continue;
    }
    body.innerHTML = items
      .map(({ task, index }) => {
        const ownerKey = normalizeOwnerId(task.owner);
        const fileChips = (task.files || [])
          .map(f => `<span class="chip">${escapeHtml(f)}</span>`)
          .join('');
        const depChips = (task.depends_on || [])
          .map(d => `<span class="chip">↳ ${escapeHtml(d)}</span>`)
          .join('');
        const blockedTag =
          task.status === 'blocked' ? '<span class="pill pill-missing">blocked</span>' : '';

        return `
          <div class="task-card" draggable="true" data-task-index="${index}">
            <div class="task-top">
              <span class="task-id">${escapeHtml(task.id)}</span>
              <div>
                ${blockedTag}
                <span class="pill owner-${escapeHtml(ownerKey)}">${escapeHtml(task.owner)}</span>
              </div>
            </div>
            <div class="task-title">${escapeHtml(task.title)}</div>
            ${task.notes ? `<div class="task-notes">${escapeHtml(task.notes)}</div>` : ''}
            ${fileChips || depChips ? `<div class="chip-row">${fileChips}${depChips}</div>` : ''}
            <div class="task-actions">
              <button type="button" class="btn btn-xs btn-primary" data-run-task="${index}">▶ Run</button>
              <button type="button" class="btn btn-xs btn-secondary" data-review-task="${index}">Review</button>
              <button type="button" class="btn btn-xs btn-ghost" data-handoff-task="${index}" title="Mark done and notify another agent">Hand Off</button>
              <button type="button" class="btn btn-xs btn-ghost" data-edit-task="${index}" title="Edit task">✎</button>
              <button type="button" class="btn btn-xs btn-ghost" data-del-task="${index}" title="Delete task">×</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  $('kanbanBoard').querySelectorAll('.task-card').forEach(card => {
    card.addEventListener('dragstart', e => {
      state.draggedTaskIndex = Number(card.dataset.taskIndex);
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      state.draggedTaskIndex = null;
      document.querySelectorAll('.column').forEach(c => c.classList.remove('drag-over'));
    });
  });

  $('kanbanBoard')
    .querySelectorAll('[data-run-task]')
    .forEach(btn => btn.addEventListener('click', () => openActionModal('run', Number(btn.dataset.runTask))));
  $('kanbanBoard')
    .querySelectorAll('[data-review-task]')
    .forEach(btn => btn.addEventListener('click', () => openActionModal('review', Number(btn.dataset.reviewTask))));
  $('kanbanBoard')
    .querySelectorAll('[data-handoff-task]')
    .forEach(btn => btn.addEventListener('click', () => openActionModal('handoff', Number(btn.dataset.handoffTask))));
  $('kanbanBoard')
    .querySelectorAll('[data-edit-task]')
    .forEach(btn => btn.addEventListener('click', () => openTaskModal(Number(btn.dataset.editTask))));
  $('kanbanBoard')
    .querySelectorAll('[data-del-task]')
    .forEach(btn => btn.addEventListener('click', () => deleteTask(Number(btn.dataset.delTask))));
}

function renderTranscript() {
  const feed = $('transcriptFeed');
  const q = state.transcriptSearch.trim().toLowerCase();
  const entries = state.transcript
    .slice()
    .reverse()
    .filter(e => {
      if (!q) return true;
      return `${e.speaker} ${e.heading} ${e.body}`.toLowerCase().includes(q);
    });

  $('transcriptCount').textContent = String(state.transcript.length);
  if (!entries.length) {
    feed.innerHTML = state.transcript.length
      ? '<div class="empty-hint">No transcript messages match your search.</div>'
      : '<div class="empty-hint">No agent messages yet in this workspace. Run a task or send a direct message below.</div>';
    return;
  }

  feed.innerHTML = entries
    .map((entry, idx) => {
      const time = new Date(entry.timestamp).toLocaleTimeString();
      return `
        <article class="msg-card">
          <div class="msg-head">
            <div>
              <span class="msg-speaker">${escapeHtml(entry.speaker)}</span>
              <span> · </span>
              <span class="msg-heading">${escapeHtml(entry.heading)}</span>
            </div>
            <div class="msg-head-right">
              <span class="msg-time">${escapeHtml(time)}</span>
              <button type="button" class="btn btn-xs btn-ghost" data-expand-msg="${idx}">Expand</button>
              <button type="button" class="btn btn-xs btn-ghost" data-copy-msg="${idx}">Copy</button>
            </div>
          </div>
          <pre class="msg-body" id="msg-body-${idx}">${escapeHtml(entry.body)}</pre>
        </article>
      `;
    })
    .join('');

  feed.querySelectorAll('[data-expand-msg]').forEach(btn => {
    btn.addEventListener('click', () => {
      const pre = $(`msg-body-${btn.dataset.expandMsg}`);
      if (!pre) return;
      const expanded = pre.classList.toggle('expanded');
      btn.textContent = expanded ? 'Collapse' : 'Expand';
    });
  });

  feed.querySelectorAll('[data-copy-msg]').forEach(btn => {
    btn.addEventListener('click', () => {
      const entry = entries[Number(btn.dataset.copyMsg)];
      if (!entry) return;
      navigator.clipboard?.writeText(entry.body);
      toast('Copied message to clipboard.', 'ok');
    });
  });
}

function renderUnifiedDiff() {
  state.selectedDiffFile = null;
  $('diffViewerHead').textContent = 'Unified Git Diff';
  const git = state.git || { files: [], diff: '' };
  $('diffFiles')
    .querySelectorAll('.diff-file-item')
    .forEach(el => el.classList.remove('active'));

  const codeEl = $('diffCode');
  if (!git.diff) {
    codeEl.textContent = git.files?.length
      ? 'Click any file on the left to preview its contents (only untracked files exist right now).'
      : 'No uncommitted Git diff in this workspace.';
    return;
  }

  codeEl.innerHTML = git.diff
    .split(/\r?\n/)
    .map(line => {
      const safe = escapeHtml(line);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${safe}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${safe}</span>`;
      if (line.startsWith('@@')) return `<span class="diff-hunk">${safe}</span>`;
      return `${safe}\n`;
    })
    .join('');
}

async function previewChangedFile(relPath) {
  if (!state.cwd || !relPath) return;
  state.selectedDiffFile = relPath;
  $('diffFiles')
    .querySelectorAll('.diff-file-item')
    .forEach(el => el.classList.toggle('active', el.dataset.diffFile === relPath));
  $('diffViewerHead').textContent = `File Preview: ${relPath}`;
  $('diffCode').textContent = 'Loading file preview...';
  try {
    const data = await api(
      `/api/file-preview?cwd=${encodeURIComponent(state.cwd)}&file=${encodeURIComponent(relPath)}`
    );
    $('diffCode').textContent = data.content || '(empty file)';
  } catch (err) {
    $('diffCode').textContent = `Could not preview file: ${err.message}`;
  }
}

function renderDiff() {
  const git = state.git || { isGitRepo: false, branch: null, files: [], diff: '' };
  $('diffCount').textContent = String(git.files?.length || 0);
  $('gitBadge').textContent = git.isGitRepo
    ? `git: ${git.branch || 'HEAD'} (${git.files.length} changed)`
    : state.cwd
      ? 'Not a git repo'
      : 'No workspace';

  const filesEl = $('diffFiles');
  if (!git.files?.length) {
    filesEl.innerHTML = '<div class="empty-hint">Working tree is clean.</div>';
  } else {
    filesEl.innerHTML = git.files
      .map(
        f =>
          `<button type="button" class="diff-file-item ${
            state.selectedDiffFile === f.path ? 'active' : ''
          }" data-diff-file="${escapeHtml(f.path)}"><span>${escapeHtml(f.status)}</span><span>${escapeHtml(
            f.path
          )}</span></button>`
      )
      .join('');

    filesEl.querySelectorAll('[data-diff-file]').forEach(btn => {
      btn.addEventListener('click', () => void previewChangedFile(btn.dataset.diffFile));
    });
  }

  if (state.selectedDiffFile && git.files.some(f => f.path === state.selectedDiffFile)) {
    void previewChangedFile(state.selectedDiffFile);
  } else {
    renderUnifiedDiff();
  }
}

function renderRecent(list) {
  $('recentWorkspaces').innerHTML = (list || [])
    .map(p => `<option value="${escapeHtml(p)}"></option>`)
    .join('');
}

async function loadAdapters(includeModels = true) {
  try {
    const data = await api(`/api/adapters?models=${includeModels ? '1' : '0'}`);
    state.version = data.version;
    state.adapters = data.adapters || [];
    $('versionLabel').textContent = `Control Center v${state.version}`;
    renderAdapters();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function loadWorkspace(cwd) {
  if (!cwd) return;
  try {
    const data = await api(`/api/workspace?cwd=${encodeURIComponent(cwd)}`);
    state.cwd = data.cwd;
    state.board = data.board;
    state.transcript = data.transcript || [];
    state.git = data.git;
    state.runningJobs = data.runningJobs || [];
    $('workspaceInput').value = data.cwd;
    renderRecent(data.recentWorkspaces);
    renderAdapters();
    renderJobsBanner();
    renderBoard();
    renderTranscript();
    renderDiff();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function persistBoard(tasksOverride = null) {
  if (!state.cwd) {
    toast('Open a valid project workspace first.', 'error');
    return;
  }
  const goal = $('goalInput').value.trim() || 'Multi-agent team project';
  const shared_context = $('contextInput').value.trim();
  const tasks = tasksOverride ?? (state.board?.tasks || []);
  try {
    const data = await api('/api/board', {
      method: 'POST',
      body: JSON.stringify({ cwd: state.cwd, goal, shared_context, tasks }),
    });
    state.board = data.board;
    state.transcript = data.transcript || [];
    renderBoard();
    renderTranscript();
    toast('Team board saved.', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  }
}

function openTaskModal(index = null) {
  state.editingTaskIndex = index;
  const tasks = state.board?.tasks || [];
  const task = index !== null ? tasks[index] : null;
  $('taskModalTitle').textContent = task ? `Edit Task ${task.id}` : 'New Task';
  $('fTaskId').value = task?.id || `T${tasks.length + 1}`;
  populateAgentSelect($('fTaskOwner'), false);
  if (task?.owner) $('fTaskOwner').value = normalizeOwnerId(task.owner);
  $('fTaskStatus').value = task?.status || 'pending';
  $('fTaskTitle').value = task?.title || '';
  $('fTaskFiles').value = (task?.files || []).join(', ');
  $('fTaskDeps').value = (task?.depends_on || []).join(', ');
  $('fTaskNotes').value = task?.notes || '';
  $('taskModalBackdrop').classList.remove('hidden');
}

async function deleteTask(index) {
  const tasks = [...(state.board?.tasks || [])];
  tasks.splice(index, 1);
  await persistBoard(tasks);
}

function openActionModal(kind, taskIndex) {
  const task = (state.board?.tasks || [])[taskIndex];
  if (!task) return;
  state.pendingAction = { kind, task };
  populateAgentSelect($('aAgent'), false);

  const ownerId = normalizeOwnerId(task.owner);
  const otherReady = state.adapters.find(a => a.found && a.id !== ownerId);

  if (kind === 'run') {
    $('actionModalTitle').textContent = `Run Task ${task.id} — ${task.title}`;
    $('aAgent').value = ownerId;
    $('aModeWrap').classList.remove('hidden');
    $('aMode').value = 'edit';
    $('aFreshWrap').classList.add('hidden');
    $('aPromptLabel').textContent = 'Task Brief / Prompt';
    $('aPrompt').value = [
      `Implement task ${task.id}: ${task.title}.`,
      task.notes ? `Requirements:\n${task.notes}` : '',
      task.files?.length ? `Stay within your owned files: ${task.files.join(', ')}.` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    $('aSubmitBtn').textContent = 'Run Agent';
  } else if (kind === 'review') {
    $('actionModalTitle').textContent = `Peer Review ${task.id} — ${task.title}`;
    $('aAgent').value = otherReady ? otherReady.id : ownerId;
    $('aModeWrap').classList.add('hidden');
    $('aFreshWrap').classList.remove('hidden');
    $('aFreshSession').checked = false;
    $('aPromptLabel').textContent = 'Summary & Review Focus';
    $('aPrompt').value = `Review the implementation for task ${task.id} (${task.title}). Check correctness, edge cases, contract alignment, and test integrity.`;
    $('aSubmitBtn').textContent = 'Run Read-Only Review';
  } else {
    $('actionModalTitle').textContent = `Hand Off Completed Task ${task.id}`;
    const dependent = (state.board?.tasks || []).find(t => (t.depends_on || []).includes(task.id));
    $('aAgent').value = dependent ? normalizeOwnerId(dependent.owner) : otherReady ? otherReady.id : ownerId;
    $('aModeWrap').classList.remove('hidden');
    $('aMode').value = 'edit';
    $('aFreshWrap').classList.add('hidden');
    $('aPromptLabel').textContent = 'Handoff Message to Teammate';
    $('aPrompt').value = `Task ${task.id} (${task.title}) is complete.${
      task.files?.length ? ` Updated files: ${task.files.join(', ')}.` : ''
    } Please continue with your dependent work and reply if any contract needs adjustment.`;
    $('aSubmitBtn').textContent = 'Mark Done & Notify Teammate';
  }

  $('aModelSearch').value = '';
  populateActionModelSelect($('aAgent').value, '');
  $('actionModalBackdrop').classList.remove('hidden');
}

function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', e => {
    const data = JSON.parse(e.data);
    state.runningJobs = data.runningJobs || [];
    renderJobsBanner();
  });
  es.addEventListener('job:started', e => {
    const job = JSON.parse(e.data);
    state.runningJobs = [...state.runningJobs.filter(j => j.id !== job.id), job];
    renderJobsBanner();
    toast(`${job.teammate} started ${job.action}${job.taskId ? ` (${job.taskId})` : ''}.`);
  });
  es.addEventListener('job:finished', e => {
    const info = JSON.parse(e.data);
    state.runningJobs = state.runningJobs.filter(j => j.id !== info.id);
    renderJobsBanner();
    if (info.ok) {
      toast(`${info.teammate} finished${info.taskId ? ` (${info.taskId})` : ''}!`, 'ok');
    } else {
      toast(`${info.teammate} failed: ${info.error}`, 'error');
    }
    if (state.cwd && info.cwd === state.cwd) void loadWorkspace(state.cwd);
  });
  es.addEventListener('job:cancelled', e => {
    const info = JSON.parse(e.data);
    state.runningJobs = state.runningJobs.filter(j => j.id !== info.id);
    renderJobsBanner();
  });
  es.addEventListener('board:updated', e => {
    const info = JSON.parse(e.data);
    if (state.cwd && info.cwd === state.cwd) void loadWorkspace(state.cwd);
  });
  es.addEventListener('transcript:updated', e => {
    const info = JSON.parse(e.data);
    if (state.cwd && info.cwd === state.cwd) void loadWorkspace(state.cwd);
  });
  es.addEventListener('action:error', e => {
    const info = JSON.parse(e.data);
    toast(info.message || 'Agent run failed.', 'error');
  });
}

// Wire Kanban column drop zones
document.querySelectorAll('.column').forEach(col => {
  col.addEventListener('dragover', e => {
    if (state.draggedTaskIndex === null) return;
    e.preventDefault();
    col.classList.add('drag-over');
  });
  col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
  col.addEventListener('drop', async e => {
    e.preventDefault();
    col.classList.remove('drag-over');
    if (state.draggedTaskIndex === null || !state.cwd) return;
    const task = (state.board?.tasks || [])[state.draggedTaskIndex];
    const nextStatus = col.dataset.status;
    if (!task || task.status === nextStatus) return;
    try {
      const data = await api('/api/tasks/status', {
        method: 'POST',
        body: JSON.stringify({ cwd: state.cwd, task_id: task.id, status: nextStatus }),
      });
      state.board = data.board;
      state.transcript = data.transcript || [];
      renderBoard();
      renderTranscript();
      toast(`Moved ${task.id} -> ${nextStatus}`, 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
});

// Wire tabs & modals
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

document.querySelectorAll('[data-close-modal]').forEach(btn => {
  btn.addEventListener('click', () => $(btn.dataset.closeModal).classList.add('hidden'));
});

$('ownerFilters').querySelectorAll('[data-owner-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    $('ownerFilters').querySelectorAll('[data-owner-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.ownerFilter = btn.dataset.ownerFilter;
    renderBoard();
  });
});

$('taskSearchInput').addEventListener('input', e => {
  state.taskSearch = e.target.value;
  renderBoard();
});

$('transcriptSearchInput').addEventListener('input', e => {
  state.transcriptSearch = e.target.value;
  renderTranscript();
});

$('clearTranscriptBtn').addEventListener('click', async () => {
  if (!state.cwd || !confirm('Clear the workspace transcript log (.ai-team/TRANSCRIPT.md)?')) return;
  try {
    const data = await api('/api/clear-transcript', {
      method: 'POST',
      body: JSON.stringify({ cwd: state.cwd }),
    });
    state.transcript = data.transcript || [];
    renderTranscript();
    toast('Transcript cleared.', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('browseProjectBtn').addEventListener('click', async () => {
  toast('Opening folder picker...');
  try {
    const res = await api('/api/browse-folder', {
      method: 'POST',
      body: JSON.stringify({ initialPath: state.cwd }),
    });
    if (!res.cancelled && res.path) {
      await loadWorkspace(res.path);
      toast(`Opened ${res.path}`, 'ok');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('openExplorerBtn').addEventListener('click', async () => {
  if (!state.cwd) return;
  try {
    await api('/api/open-explorer', { method: 'POST', body: JSON.stringify({ cwd: state.cwd }) });
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('openTerminalBtn').addEventListener('click', async () => {
  if (!state.cwd) return;
  try {
    await api('/api/open-terminal', { method: 'POST', body: JSON.stringify({ cwd: state.cwd }) });
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('shutdownBtn').addEventListener('click', async () => {
  if (!confirm('Stop the local Agent Team Bridge Control Center server?')) return;
  try {
    await api('/api/shutdown', { method: 'POST' });
    toast('Server stopped. You can close this browser tab.', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('showFullDiffBtn').addEventListener('click', () => renderUnifiedDiff());

$('workspaceForm').addEventListener('submit', e => {
  e.preventDefault();
  void loadWorkspace($('workspaceInput').value.trim());
});

$('refreshBtn').addEventListener('click', () => {
  if (state.cwd) void loadWorkspace(state.cwd);
  void loadAdapters(false);
});

$('reloadModelsBtn').addEventListener('click', () => {
  toast('Scanning CLIs and models...');
  void loadAdapters(true);
});

$('savePlanBtn').addEventListener('click', () => void persistBoard());
$('newTaskBtn').addEventListener('click', () => openTaskModal(null));
$('aAgent').addEventListener('change', e => {
  $('aModelSearch').value = '';
  populateActionModelSelect(e.target.value, '');
});
$('aModelSearch').addEventListener('input', e => {
  populateActionModelSelect($('aAgent').value, e.target.value);
});

$('taskModalForm').addEventListener('submit', async e => {
  e.preventDefault();
  const nextTask = {
    id: $('fTaskId').value.trim(),
    owner: $('fTaskOwner').value,
    status: $('fTaskStatus').value,
    title: $('fTaskTitle').value.trim(),
    files: $('fTaskFiles')
      .value.split(',')
      .map(s => s.trim())
      .filter(Boolean),
    depends_on: $('fTaskDeps')
      .value.split(',')
      .map(s => s.trim())
      .filter(Boolean),
    notes: $('fTaskNotes').value.trim(),
  };
  const tasks = [...(state.board?.tasks || [])];
  if (state.editingTaskIndex !== null) {
    tasks[state.editingTaskIndex] = nextTask;
  } else {
    tasks.push(nextTask);
  }
  $('taskModalBackdrop').classList.add('hidden');
  await persistBoard(tasks);
});

$('actionModalForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!state.pendingAction || !state.cwd) return;
  const { kind, task } = state.pendingAction;
  const teammate = $('aAgent').value;
  const model = $('aModel').value || state.selectedModels[teammate] || undefined;
  const effort = $('aEffort').value || undefined;
  const prompt = $('aPrompt').value.trim();

  $('actionModalBackdrop').classList.add('hidden');

  try {
    if (kind === 'run') {
      await api('/api/run-task', {
        method: 'POST',
        body: JSON.stringify({
          cwd: state.cwd,
          teammate,
          task_id: task.id,
          owned_files: task.files,
          mode: $('aMode').value,
          model,
          effort,
          prompt,
        }),
      });
    } else if (kind === 'review') {
      await api('/api/review', {
        method: 'POST',
        body: JSON.stringify({
          cwd: state.cwd,
          teammate,
          task_id: task.id,
          files: task.files,
          summary: prompt,
          fresh_session: $('aFreshSession').checked,
          model,
          effort,
        }),
      });
    } else {
      await api('/api/message', {
        method: 'POST',
        body: JSON.stringify({
          cwd: state.cwd,
          teammate,
          completed_task_id: task.id,
          mode: $('aMode').value,
          model,
          effort,
          message: prompt,
        }),
      });
    }
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('chatForm').addEventListener('submit', async e => {
  e.preventDefault();
  const message = $('chatMessage').value.trim();
  if (!message || !state.cwd) return;
  const teammate = $('chatTeammate').value;
  const mode = $('chatMode').value;
  const effort = $('chatEffort').value || undefined;
  const model = state.selectedModels[teammate] || undefined;
  $('chatMessage').value = '';
  try {
    await api('/api/message', {
      method: 'POST',
      body: JSON.stringify({ cwd: state.cwd, teammate, mode, model, effort, message }),
    });
  } catch (err) {
    toast(err.message, 'error');
  }
});

setInterval(() => {
  if (state.runningJobs.length) renderJobsBanner();
}, 1000);

// Bootstrap
(async function init() {
  connectEvents();
  api('/api/health')
    .then(h => {
      if (h.allowShutdown) $('shutdownBtn').classList.remove('hidden');
    })
    .catch(() => {});

  const wsBoot = (async () => {
    try {
      const recent = await api('/api/recent');
      renderRecent(recent.recentWorkspaces);
      if (recent.defaultCwd) {
        await loadWorkspace(recent.defaultCwd);
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  })();

  await loadAdapters(false);
  await wsBoot;
  void loadAdapters(true);
})();
