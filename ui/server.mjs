import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transcriptPath } from '../server/board.mjs';
import {
  BRIDGE_VERSION,
  cancelRunningJob,
  engineEvents,
  getAdaptersStatus,
  getWorkspaceState,
  handleTeamAssignTask,
  handleTeamInitPlan,
  handleTeamReview,
  handleTeamSendMessage,
  handleTeamStatus,
  killAllActiveChildren,
  listRunningJobs,
  validateWorkspace,
} from '../server/engine.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, 'public');
const PREFS_PATH = join(homedir(), '.agent-team-bridge-ui.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function loadPrefs() {
  try {
    if (existsSync(PREFS_PATH)) {
      const parsed = JSON.parse(readFileSync(PREFS_PATH, 'utf8'));
      const valid = Array.isArray(parsed.recentWorkspaces)
        ? parsed.recentWorkspaces.filter(p => typeof p === 'string' && existsSync(p))
        : [];
      return { recentWorkspaces: valid };
    }
  } catch {
    // Ignore malformed prefs.
  }
  return { recentWorkspaces: [] };
}

function recordRecentWorkspace(cwd, disablePrefs = false) {
  const prefs = loadPrefs();
  const next = [cwd, ...prefs.recentWorkspaces.filter(p => p.toLowerCase() !== cwd.toLowerCase())].slice(0, 15);
  if (!disablePrefs) {
    try {
      writeFileSync(PREFS_PATH, JSON.stringify({ recentWorkspaces: next }, null, 2) + '\n', 'utf8');
    } catch {
      // Non-fatal.
    }
  }
  return next;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error('Request payload too large.');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function serveStatic(reqPath, res) {
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  if (rel.includes('..') || rel.includes('\0')) {
    sendJson(res, 400, { error: 'Invalid path' });
    return;
  }
  const fullPath = resolve(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR) || !existsSync(fullPath)) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  const ext = extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(readFileSync(fullPath));
}

function browseNativeFolder(initialPath = '') {
  return new Promise((resolvePromise, rejectPromise) => {
    if (process.platform === 'win32') {
      const safeInit = initialPath && existsSync(initialPath) ? initialPath.replace(/'/g, "''") : '';
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$form = New-Object System.Windows.Forms.Form',
        '$form.TopMost = $true',
        '$form.StartPosition = "Manual"',
        '$form.Location = New-Object System.Drawing.Point(-2000, -2000)',
        '$form.ShowInTaskbar = $false',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dlg.Description = "Select Project Folder for Agent Team Bridge"',
        '$dlg.UseDescriptionForTitle = $true',
        '$dlg.ShowNewFolderButton = $true',
        safeInit ? `$dlg.SelectedPath = '${safeInit}'` : '',
        '$form.Show()',
        '$form.Activate()',
        '$result = $dlg.ShowDialog($form)',
        '$form.Close()',
        'if ($result -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
      ]
        .filter(Boolean)
        .join('; ');

      const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', d => {
        stdout += d;
      });
      child.stderr.on('data', d => {
        stderr += d;
      });
      child.on('error', err => rejectPromise(err));
      child.on('close', code => {
        const picked = stdout.trim();
        if (code !== 0 && !picked && stderr.trim()) {
          rejectPromise(new Error(stderr.trim()));
          return;
        }
        resolvePromise({ cancelled: !picked, path: picked || null });
      });
      return;
    }

    if (process.platform === 'darwin') {
      const child = spawn('osascript', ['-e', 'POSIX path of (choose folder with prompt "Select Project Folder")'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => {
        stdout += d;
      });
      child.on('error', err => rejectPromise(err));
      child.on('close', () => {
        const picked = stdout.trim();
        resolvePromise({ cancelled: !picked, path: picked || null });
      });
      return;
    }

    const child = spawn('zenity', ['--file-selection', '--directory', '--title=Select Project Folder'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      stdout += d;
    });
    child.on('error', () => resolvePromise({ cancelled: true, path: null }));
    child.on('close', () => {
      const picked = stdout.trim();
      resolvePromise({ cancelled: !picked, path: picked || null });
    });
  });
}

function readWorkspaceFilePreview(cwd, relFile) {
  const root = validateWorkspace(cwd);
  if (typeof relFile !== 'string' || !relFile.trim() || relFile.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  const full = resolve(root, relFile);
  const rootPrefix = root.endsWith('\\') || root.endsWith('/') ? root : `${root}${process.platform === 'win32' ? '\\' : '/'}`;
  if (full.toLowerCase() !== root.toLowerCase() && !full.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
    throw new Error('File path must be inside the workspace.');
  }
  if (!existsSync(full) || !statSync(full).isFile()) {
    throw new Error(`File not found: ${relFile}`);
  }
  const buf = readFileSync(full);
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  if (sample.includes(0)) {
    return { path: relFile, binary: true, size: buf.length, content: '[Binary file preview not supported]' };
  }
  const maxBytes = 100_000;
  const truncated = buf.length > maxBytes;
  const text = buf.subarray(0, maxBytes).toString('utf8');
  return {
    path: relFile,
    binary: false,
    size: buf.length,
    truncated,
    content: truncated ? `${text}\n\n... [truncated at 100 KB]` : text,
  };
}

export function createControlCenterServer({
  defaultCwd = process.cwd(),
  preferDefaultCwd = false,
  disablePrefs = false,
  allowShutdown = false,
} = {}) {
  const sseClients = new Set();

  function broadcast(eventName, data) {
    const packet = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(packet);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const forwardedEvents = ['job:started', 'job:finished', 'job:cancelled', 'board:updated', 'transcript:updated'];
  const listeners = forwardedEvents.map(name => {
    const fn = payload => broadcast(name, payload);
    engineEvents.on(name, fn);
    return { name, fn };
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const path = url.pathname;
      const method = req.method || 'GET';

      if (method === 'GET' && path === '/api/health') {
        sendJson(res, 200, { ok: true, version: BRIDGE_VERSION, allowShutdown });
        return;
      }

      if (method === 'GET' && path === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(
          `event: hello\ndata: ${JSON.stringify({ version: BRIDGE_VERSION, runningJobs: listRunningJobs() })}\n\n`
        );
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
            sseClients.delete(res);
          }
        }, 20_000);
        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'GET' && path === '/api/adapters') {
        const includeModels = url.searchParams.get('models') !== '0';
        const adapters = getAdaptersStatus({ includeModels });
        sendJson(res, 200, { version: BRIDGE_VERSION, adapters });
        return;
      }

      if (method === 'GET' && path === '/api/recent') {
        const prefs = loadPrefs();
        const fallback = existsSync(defaultCwd) ? resolve(defaultCwd) : homedir();
        const resolvedDefault =
          preferDefaultCwd && existsSync(defaultCwd)
            ? resolve(defaultCwd)
            : prefs.recentWorkspaces[0] || fallback;
        sendJson(res, 200, {
          defaultCwd: resolvedDefault,
          recentWorkspaces: prefs.recentWorkspaces,
        });
        return;
      }

      if (method === 'POST' && path === '/api/browse-folder') {
        const body = await readJsonBody(req);
        const result = await browseNativeFolder(body.initialPath || '');
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && path === '/api/open-explorer') {
        const body = await readJsonBody(req);
        const cwd = validateWorkspace(body.cwd);
        if (process.platform === 'win32') {
          spawn('explorer.exe', [cwd], { detached: true, stdio: 'ignore' }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [cwd], { detached: true, stdio: 'ignore' }).unref();
        } else {
          spawn('xdg-open', [cwd], { detached: true, stdio: 'ignore' }).unref();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && path === '/api/open-terminal') {
        const body = await readJsonBody(req);
        const cwd = validateWorkspace(body.cwd);
        if (process.platform === 'win32') {
          spawn('cmd.exe', ['/c', 'start', 'powershell.exe', '-NoExit', '-Command', `Set-Location -LiteralPath '${cwd.replace(/'/g, "''")}'`], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          }).unref();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && path === '/api/file-preview') {
        const cwdParam = url.searchParams.get('cwd') || '';
        const fileParam = url.searchParams.get('file') || '';
        const preview = readWorkspaceFilePreview(cwdParam, fileParam);
        sendJson(res, 200, preview);
        return;
      }

      if (method === 'GET' && path === '/api/workspace') {
        const cwdParam = url.searchParams.get('cwd') || '';
        const state = getWorkspaceState(cwdParam);
        const recentWorkspaces = recordRecentWorkspace(state.cwd, disablePrefs);
        sendJson(res, 200, { ...state, recentWorkspaces });
        return;
      }

      if (method === 'POST' && path === '/api/board') {
        const body = await readJsonBody(req);
        await handleTeamInitPlan(body);
        const state = getWorkspaceState(body.cwd);
        recordRecentWorkspace(state.cwd, disablePrefs);
        sendJson(res, 200, state);
        return;
      }

      if (method === 'POST' && path === '/api/tasks/status') {
        const body = await readJsonBody(req);
        await handleTeamStatus({
          cwd: body.cwd,
          update_task: {
            task_id: body.task_id,
            status: body.status,
            notes: body.notes,
          },
        });
        sendJson(res, 200, getWorkspaceState(body.cwd));
        return;
      }

      if (method === 'POST' && path === '/api/clear-transcript') {
        const body = await readJsonBody(req);
        const cwd = validateWorkspace(body.cwd);
        const tp = transcriptPath(cwd);
        if (existsSync(tp)) {
          writeFileSync(
            tp,
            '# Agent Team Transcript\n\nLive log of task assignments, teammate handoffs, and peer code reviews.\n\n---\n\n',
            'utf8'
          );
        }
        engineEvents.emit('transcript:updated', { cwd });
        sendJson(res, 200, getWorkspaceState(cwd));
        return;
      }

      if (method === 'POST' && path === '/api/run-task') {
        const body = await readJsonBody(req);
        const cwd = validateWorkspace(body.cwd);
        recordRecentWorkspace(cwd, disablePrefs);
        void handleTeamAssignTask({ ...body, cwd }).catch(err => {
          broadcast('action:error', { cwd, action: 'run-task', message: err?.message || String(err) });
        });
        sendJson(res, 202, { accepted: true, cwd, runningJobs: listRunningJobs() });
        return;
      }

      if (method === 'POST' && path === '/api/message') {
        const body = await readJsonBody(req);
        const cwd = validateWorkspace(body.cwd);
        recordRecentWorkspace(cwd, disablePrefs);
        void handleTeamSendMessage({ ...body, cwd }).catch(err => {
          broadcast('action:error', { cwd, action: 'message', message: err?.message || String(err) });
        });
        sendJson(res, 202, { accepted: true, cwd, runningJobs: listRunningJobs() });
        return;
      }

      if (method === 'POST' && path === '/api/review') {
        const body = await readJsonBody(req);
        const cwd = validateWorkspace(body.cwd);
        recordRecentWorkspace(cwd, disablePrefs);
        void handleTeamReview({ ...body, cwd }).catch(err => {
          broadcast('action:error', { cwd, action: 'review', message: err?.message || String(err) });
        });
        sendJson(res, 202, { accepted: true, cwd, runningJobs: listRunningJobs() });
        return;
      }

      const cancelMatch = method === 'POST' ? path.match(/^\/api\/jobs\/([^/]+)\/cancel$/) : null;
      if (cancelMatch) {
        const jobId = decodeURIComponent(cancelMatch[1]);
        const cancelled = cancelRunningJob(jobId);
        sendJson(res, cancelled ? 200 : 404, { cancelled, jobId });
        return;
      }

      if (method === 'POST' && path === '/api/shutdown') {
        if (!allowShutdown) {
          sendJson(res, 403, { error: 'Shutdown endpoint disabled.' });
          return;
        }
        sendJson(res, 200, { ok: true, message: 'Shutting down Control Center...' });
        setTimeout(() => {
          killAllActiveChildren();
          server.close(() => process.exit(0));
        }, 150);
        return;
      }

      if (method === 'GET' && !path.startsWith('/api/')) {
        serveStatic(path, res);
        return;
      }

      sendJson(res, 404, { error: `Unknown endpoint: ${method} ${path}` });
    } catch (err) {
      sendJson(res, 400, { error: err?.message || String(err) });
    }
  });

  server.on('close', () => {
    for (const { name, fn } of listeners) {
      engineEvents.off(name, fn);
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Ignore.
      }
    }
    sseClients.clear();
  });

  return server;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const portArgIdx = process.argv.indexOf('--port');
  const port = Number(
    (portArgIdx !== -1 && process.argv[portArgIdx + 1]) || process.env.PORT || 4310
  );
  const cwdArgIdx = process.argv.indexOf('--cwd');
  const hasExplicitCwd = cwdArgIdx !== -1 && Boolean(process.argv[cwdArgIdx + 1]);
  const defaultCwd = hasExplicitCwd ? process.argv[cwdArgIdx + 1] : process.cwd();

  const server = createControlCenterServer({
    defaultCwd,
    preferDefaultCwd: hasExplicitCwd,
    allowShutdown: true,
  });
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`Agent Team Bridge Control Center v${BRIDGE_VERSION}`);
    console.log(`Local UI ready at: http://127.0.0.1:${actualPort}`);
    console.log('Press Ctrl+C to stop.');
  });

  const shutdown = () => {
    killAllActiveChildren();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
