import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import hookCleanup from '../electron/services/hookCleanup.cjs';

const {
  removeClaudeHook,
  withoutForwarder,
  STORE_FLAG,
  FORWARDER_FILENAME,
  SOCKET_FILENAME,
  BACKUP_SUFFIX,
} = hookCleanup;

// The two commands released builds wrote: node pinned by path, and bare.
const PINNED = `'/opt/homebrew/bin/node' '/Users/x/Library/Application Support/WPXen/${FORWARDER_FILENAME}' # wpxen`;
const BARE = `node "/Users/x/Library/Application Support/WPXen/${FORWARDER_FILENAME}" # wpxen`;
const ours = (command = PINNED) => ({ hooks: [{ type: 'command', command }] });
const other = {
  matcher: 'Bash',
  hooks: [{ type: 'command', command: 'block-dangerous-git.sh' }],
};

describe('withoutForwarder', () => {
  it('removes both command forms, whatever the event and entry shape', () => {
    const settings = {
      model: 'x',
      hooks: {
        Stop: ours(),
        PreToolUse: [ours(BARE)],
        SomeLaterEvent: [PINNED],
        SessionEnd: { type: 'command', command: PINNED },
      },
    };
    expect(withoutForwarder(settings)).toEqual({ model: 'x' });
  });

  it('keeps every other hook in its original shape and order', () => {
    const settings = {
      hooks: {
        PreToolUse: [other, ours(), 'echo hi'],
        SessionStart: 'echo welcome',
        Notification: [],
        Stop: [ours()],
      },
    };
    expect(withoutForwarder(settings)).toEqual({
      hooks: {
        PreToolUse: [other, 'echo hi'],
        SessionStart: 'echo welcome',
        Notification: [],
      },
    });
  });

  it('takes only our command out of an entry shared with another hook', () => {
    const shared = {
      matcher: '*',
      hooks: [...ours().hooks, { type: 'command', command: 'mine.sh' }],
    };
    expect(withoutForwarder({ hooks: { Stop: [shared] } })).toEqual({
      hooks: {
        Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'mine.sh' }] }],
      },
    });
  });

  it('reports nothing to do for settings without our hook', () => {
    expect(withoutForwarder({})).toBeNull();
    expect(withoutForwarder([])).toBeNull();
    expect(withoutForwarder({ hooks: null })).toBeNull();
    expect(withoutForwarder({ hooks: { Stop: [null, other] } })).toBeNull();
    // The tag alone isn't proof: someone's own command may mention wpxen.
    expect(withoutForwarder({ hooks: { Stop: ours('say done # wpxen') } })).toBeNull();
  });
});

describe('removeClaudeHook', () => {
  let dir, claudeDir, userData, settings, store, savedHome;
  const at = (name) => path.join(userData, name);
  const read = (p) => fs.readFileSync(p, 'utf8');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpxen-hook-cleanup-'));
    claudeDir = path.join(dir, 'claude');
    userData = path.join(dir, 'userData');
    fs.mkdirSync(claudeDir);
    fs.mkdirSync(userData);
    settings = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(at(FORWARDER_FILENAME), '// forwarder');
    fs.writeFileSync(at(SOCKET_FILENAME), '');
    savedHome = process.env.CLAUDE_HOME;
    process.env.CLAUDE_HOME = claudeDir;
    const data = {};
    store = {
      get: (k, d) => (k in data ? data[k] : d),
      set: (k, v) => {
        data[k] = v;
      },
    };
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.CLAUDE_HOME;
    else process.env.CLAUDE_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('edits the file, backs it up, and deletes the forwarder and socket', () => {
    // Tab-indented, no final newline, private mode: all three must survive.
    const before = JSON.stringify({ a: 1, hooks: { Stop: [other, ours()] } }, null, '\t');
    fs.writeFileSync(settings, before);
    fs.chmodSync(settings, 0o600);

    expect(removeClaudeHook(store, userData)).toEqual({ removed: true });

    expect(read(settings)).toBe(
      JSON.stringify({ a: 1, hooks: { Stop: [other] } }, null, '\t')
    );
    expect(fs.statSync(settings).mode & 0o777).toBe(0o600);
    expect(read(settings + BACKUP_SUFFIX)).toBe(before);
    expect(fs.readdirSync(userData)).toEqual([]);
    expect(fs.readdirSync(claudeDir).sort()).toEqual([
      'settings.json',
      `settings.json${BACKUP_SUFFIX}`,
    ]);
    expect(store.get(STORE_FLAG)).toBe(true);
  });

  it('leaves a file without our hook byte-identical and makes no backup', () => {
    const before = '{ "hooks": {"Stop": ["echo hi"]} }';
    fs.writeFileSync(settings, before);
    expect(removeClaudeHook(store, userData)).toEqual({ removed: false });
    expect(read(settings)).toBe(before);
    expect(fs.readdirSync(claudeDir)).toEqual(['settings.json']);
    expect(store.get(STORE_FLAG)).toBe(true);
  });

  it('does not create a settings file when there is none', () => {
    expect(removeClaudeHook(store, userData)).toEqual({ removed: false });
    expect(fs.readdirSync(claudeDir)).toEqual([]);
    expect(store.get(STORE_FLAG)).toBe(true);
  });

  it('keeps the forwarder and retries next launch when the file is unparseable', () => {
    const broken = `{ "hooks": { "Stop": "${FORWARDER_FILENAME}" `;
    fs.writeFileSync(settings, broken);
    expect(() => removeClaudeHook(store, userData)).toThrow();
    expect(read(settings)).toBe(broken);
    expect(fs.existsSync(at(FORWARDER_FILENAME))).toBe(true);
    expect(store.get(STORE_FLAG, false)).toBe(false);

    fs.writeFileSync(settings, JSON.stringify({ hooks: { Stop: ours() } }));
    expect(removeClaudeHook(store, userData)).toEqual({ removed: true });
    expect(JSON.parse(read(settings))).toEqual({});
  });

  it('runs once', () => {
    removeClaudeHook(store, userData);
    const later = JSON.stringify({ hooks: { Stop: ours() } });
    fs.writeFileSync(settings, later);
    expect(removeClaudeHook(store, userData)).toEqual({ removed: false });
    expect(read(settings)).toBe(later);
  });

  it('edits through a symlink without replacing it', () => {
    const real = path.join(dir, 'dotfiles-settings.json');
    fs.writeFileSync(real, JSON.stringify({ hooks: { Stop: ours() }, b: 2 }));
    fs.symlinkSync(real, settings);
    expect(removeClaudeHook(store, userData)).toEqual({ removed: true });
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(JSON.parse(read(real))).toEqual({ b: 2 });
  });
});
