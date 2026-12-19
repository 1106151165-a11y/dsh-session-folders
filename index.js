import path from 'node:path';
import fs from 'node:fs/promises';

export const inject = ['workingDirectory', 'sessionTitle'];

const INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001F]/g;
const RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const MAX_FOLDER_LEN = 100;

function safeFolderName(title, fallback) {
  let name = String(title ?? '')
    .replace(INVALID_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!name) name = fallback;
  if (RESERVED_NAMES.test(name)) name = `_${name}`;
  return name.slice(0, MAX_FOLDER_LEN).replace(/[. ]+$/g, '').trim() || fallback;
}

function samePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32'
    ? na.toLowerCase() === nb.toLowerCase()
    : na === nb;
}

function isDirectChild(parent, child) {
  if (!parent || !child) return false;
  return samePath(path.dirname(path.resolve(child)), path.resolve(parent));
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function resolveUniqueTarget(rootDir, baseName, currentDir) {
  for (let i = 1; i <= 99; i++) {
    const candidateName = i === 1 ? baseName : `${baseName} (${i})`;
    const candidatePath = path.join(rootDir, candidateName);
    if (currentDir && samePath(candidatePath, currentDir)) {
      return candidatePath;
    }
    if (!(await pathExists(candidatePath))) {
      return candidatePath;
    }
  }
  return path.join(rootDir, `${baseName}-${Date.now().toString(36)}`);
}

function isSubagentSession(session) {
  const header = session?.header;
  if (!header) return false;
  if (header.parentSessionId) return true;
  if (header.origin && header.origin !== 'user' && header.origin !== 'human') {
    return header.origin === 'subagent' || header.origin === 'delegate';
  }
  return false;
}

export function apply(ctx) {
  const agents = new WeakMap();
  const queues = new WeakMap();

  function enqueue(session, task) {
    const prev = queues.get(session) ?? Promise.resolve();
    const next = prev.then(task, task).catch((err) => {
      ctx.logger?.warn?.('[dsh-session-folders] operation failed:', err);
    });
    queues.set(session, next);
    return next;
  }

  async function ensureSessionFolder(agent) {
    const session = agent?.session;
    if (!session || isSubagentSession(session)) return;

    const workspaceRoot = session.header?.cwd;
    const currentDir = ctx.workingDirectory.get(session);
    if (!workspaceRoot || !currentDir) return;

    // 已经切到子目录的会话不再重复创建，防止恢复会话时无限套娃
    if (!samePath(currentDir, workspaceRoot)) return;

    const fallback = `对话-${String(session.id).slice(0, 8)}`;
    const snapshot = ctx.sessionTitle.get(session);
    const folderName = safeFolderName(snapshot?.title, fallback);
    const targetDir = await resolveUniqueTarget(workspaceRoot, folderName, null);

    await fs.mkdir(targetDir, { recursive: true });
    await ctx.workingDirectory.set(agent, targetDir);
  }

  async function syncFolderWithTitle(session, rawTitle) {
    if (!session || isSubagentSession(session)) return;
    const agent = agents.get(session);
    if (!agent) return;

    const workspaceRoot = session.header?.cwd;
    const currentDir = ctx.workingDirectory.get(session);
    if (!workspaceRoot || !currentDir) return;

    // 只重命名由本插件管理的工作区一级子目录
    if (!isDirectChild(workspaceRoot, currentDir)) return;

    const fallback = `对话-${String(session.id).slice(0, 8)}`;
    const desiredName = safeFolderName(rawTitle, fallback);
    const targetDir = await resolveUniqueTarget(workspaceRoot, desiredName, currentDir);

    if (samePath(currentDir, targetDir)) return;

    await fs.rename(currentDir, targetDir);
    await ctx.workingDirectory.set(agent, targetDir);
  }

  const offCreated = ctx.on('agent/created', async ({ agent }) => {
    const session = agent?.session;
    if (!session || isSubagentSession(session)) return;
    agents.set(session, agent);
    await enqueue(session, () => ensureSessionFolder(agent));
  });

  const offEvent = ctx.on('session/event', ({ session, event }) => {
    if (!session || !event || event.type !== 'session/title') return;
    const title = event.data?.title;
    if (!title) return;
    enqueue(session, () => syncFolderWithTitle(session, title));
  });

  const offDisposed = ctx.on('session/disposed', (session) => {
    agents.delete(session);
    queues.delete(session);
  });

  return () => {
    offCreated?.();
    offEvent?.();
    offDisposed?.();
  };
}
