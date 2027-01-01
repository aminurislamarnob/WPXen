'use strict';

// One-time removal of the Claude Code hook that WPXen up to 0.6.6 could install
// for its Agents Verse section. The section is gone, so nothing reads the hook
// any more, yet its entries in ~/.claude/settings.json would keep starting a
// `node` process on every tool call of every Claude session, with no button
// left to uninstall them.
//
// An entry is ours when its command runs the forwarder script, whose filename
// only WPXen used. That is stricter than the `# wpxen` comment the installer
// added, because this edit isn't previewed: nothing else in the file may go.
//
// Order matters: the forwarder is deleted only after the settings file is known
// to hold no entry running it. The other way round, a failed edit would leave
// Claude Code running a script that no longer exists.
//
// Electron-free; `CLAUDE_HOME` overrides the Claude directory, as it did for
// the installer.

const fs = require('fs');
const os = require('os');
const path = require('path');

const STORE_FLAG = 'removedClaudeHook';
// What the installer left in userData: the script, and the socket it wrote to.
const FORWARDER_FILENAME = 'wpxen-hook-forwarder.cjs';
const SOCKET_FILENAME = 'wpxen-hook.sock';
const BACKUP_SUFFIX = '.wpxen-bak';

function settingsPath() {
  return path.join(
    process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude'),
    'settings.json'
  );
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function runsForwarder(hook) {
  const command = typeof hook === 'string' ? hook : hook?.command;
  return typeof command === 'string' && command.includes(FORWARDER_FILENAME);
}

// An event's entry without our command, or null when nothing else was in it.
// Returns the same object when it holds nothing of ours.
function stripEntry(entry) {
  if (runsForwarder(entry)) return null;
  if (!isObject(entry) || !Array.isArray(entry.hooks)) return entry;
  const hooks = entry.hooks.filter((h) => !runsForwarder(h));
  if (hooks.length === entry.hooks.length) return entry;
  return hooks.length ? { ...entry, hooks } : null;
}

// Pure: the settings without our hook, or null when there is nothing to remove.
// Other entries keep their value and shape (a bare value stays bare); an event
// or `hooks` object left empty by the removal goes with it.
function withoutForwarder(settings) {
  if (!isObject(settings) || !isObject(settings.hooks)) return null;
  const hooks = {};
  let changed = false;
  for (const [event, value] of Object.entries(settings.hooks)) {
    const before = Array.isArray(value) ? value : [value];
    const after = before
      .map(stripEntry)
      .filter((e, i) => e !== null || before[i] === null);
    if (after.length === before.length && after.every((e, i) => e === before[i])) {
      hooks[event] = value;
      continue;
    }
    changed = true;
    if (after.length) hooks[event] = Array.isArray(value) ? after : after[0];
  }
  if (!changed) return null;
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return next;
}

// Re-serialize with the file's own indent and final newline, so the only lines
// that change are the ones removed.
function serializeLike(text, settings) {
  const indent = /^\s*\{\r?\n([ \t]+)/.exec(text)?.[1] ?? 2;
  return JSON.stringify(settings, null, indent) + (/\n\s*$/.test(text) ? '\n' : '');
}

// Returns whether the file was edited. Throws if it exists but can't be read,
// parsed or written.
function cleanSettingsFile(filePath) {
  let target;
  try {
    target = fs.realpathSync(filePath); // edit through a dotfiles symlink
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const text = fs.readFileSync(target, 'utf8');
  if (!text.includes(FORWARDER_FILENAME)) return false;
  const next = withoutForwarder(JSON.parse(text));
  if (!next) return false;

  const mode = fs.statSync(target).mode & 0o777;
  fs.copyFileSync(target, `${filePath}${BACKUP_SUFFIX}`);
  // Stage and rename: Claude Code must never read a half-written file.
  const temp = `${target}.wpxen-tmp`;
  try {
    fs.writeFileSync(temp, serializeLike(text, next), { mode });
    fs.chmodSync(temp, mode); // writeFile's mode is masked by the umask
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return true;
}

// Runs once per machine. On a failure it throws with the flag unset and the
// forwarder still in place, so the next launch tries again.
function removeClaudeHook(store, userDataDir) {
  if (store.get(STORE_FLAG, false)) return { removed: false };
  const removed = cleanSettingsFile(settingsPath());
  for (const name of [FORWARDER_FILENAME, SOCKET_FILENAME]) {
    fs.rmSync(path.join(userDataDir, name), { force: true });
  }
  store.set(STORE_FLAG, true);
  return { removed };
}

module.exports = {
  removeClaudeHook,
  withoutForwarder,
  STORE_FLAG,
  FORWARDER_FILENAME,
  SOCKET_FILENAME,
  BACKUP_SUFFIX,
};
