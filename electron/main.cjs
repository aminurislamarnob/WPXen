'use strict';

const { app, BrowserWindow, dialog, nativeTheme, screen } = require('electron');
const path = require('path');

const JsonStore = require('./store.cjs');
const { migrateLegacyUserData } = require('./services/rebrand.cjs');
const { isAllowedBrowserUrl } = require('./services/browser.cjs');
const agentProjects = require('./services/agentProjects.cjs');
const { createTray } = require('./tray.cjs');
const {
  registerHandlers,
  startStatusPoller,
  getServiceStatus,
  getSetting,
  setSetting,
  setSiteUpgradeReport,
} = require('./ipc.cjs');

const isDev = process.env.NODE_ENV === 'development';

let mainWindow = null;
let store = null;

// Opaque window backdrop, matching the renderer's --background token so there's
// no flash of the wrong color while the page paints (or on resize).
const BG_DARK = '#151110'; // ember
const BG_LIGHT = '#ffffff';
const windowBackground = () => (nativeTheme.shouldUseDarkColors ? BG_DARK : BG_LIGHT);

// macOS: Don't show in dock (menu bar app), show when window is active
app.dock?.hide();

// Enabling webviewTag widens what the renderer can mint, so clamp every guest
// as it attaches: no preload, no Node, isolation on. Electron passes `params`
// by reference — mutating it is how the clamp is applied.
//
// The src is usually empty here: a <webview> only starts its guest once the
// element is in the document, so webviewCache attaches first and assigns src
// after. An empty src therefore has to be allowed, and the scheme allowlist
// lives on navigation instead (services/browser.cjs), where it covers every
// navigation rather than just the first.
function hardenWebviews(contents) {
  contents.on('will-attach-webview', (event, params, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;

    if (params.src && !isAllowedBrowserUrl(params.src)) event.preventDefault();
  });
}

function createWindow() {
  // A roomy default window (fits the embedded terminal), centered and clamped
  // to the display so it never opens larger than the screen. Min floor matches
  // Superset's 400×400.
  const { width: waWidth, height: waHeight } = screen.getPrimaryDisplay().workAreaSize;
  mainWindow = new BrowserWindow({
    width: Math.min(1200, waWidth),
    height: Math.min(800, waHeight),
    minWidth: 400,
    minHeight: 400,
    center: true,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: require('./services/windowControls.cjs').TRAFFIC_LIGHTS.default,
    backgroundColor: windowBackground(),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Powers the in-app browser (Agents screen). The guests it can mint are
      // clamped by the will-attach-webview handler below.
      webviewTag: true,
    },
  });

  hardenWebviews(mainWindow.webContents);

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
    // Uncomment to open devtools in development:
    // mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    app.dock?.show();
  });

  mainWindow.on('close', (e) => {
    // Closing hides to the tray by default — services keep running, which is
    // the point of a menu-bar app. Users who'd rather the close button really
    // quit can say so in Settings → General.
    e.preventDefault();
    if (getSetting('app.closeAction') === 'quit') {
      // Route through app.quit() rather than letting the window close: quitting
      // has to tear down the service children, and before-quit owns that.
      app.quit();
      return;
    }
    mainWindow.hide();
    app.dock?.hide();
  });

  mainWindow.on('show', () => {
    app.dock?.show();
  });

  return mainWindow;
}

app.whenReady().then(() => {
  // Initialize store. Each rename moved userData (Electron derives it from
  // productName), so carry over the newest previous install's data first.
  migrateLegacyUserData({
    appDataDir: app.getPath('appData'),
    currentDir: app.getPath('userData'),
  });
  store = new JsonStore('wpxen-data');

  // Light/dark follows the macOS system appearance by default, but Settings →
  // Appearance can force it: registerHandlers() sets nativeTheme.themeSource
  // from `appearance.themeMode`, which drives the renderer's
  // prefers-color-scheme.
  // The window's opaque backdrop has to be flipped by hand to stay in sync.

  // Create main window
  const win = createWindow();

  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(windowBackground());
    }
  });

  // Register IPC handlers
  registerHandlers(win, store);

  // Create system tray. Unread agent Sessions surface there (a count beside
  // the icon and an "Agents needing attention" section) and on the dock
  // badge, so attention shows even with the window hidden.
  const agents = require('./services/agents.cjs');
  let attention = [];
  const openSession = (s) => {
    win.show();
    win.focus();
    win.webContents.send('agent-open-session', {
      siteId: s.siteId,
      sessionId: s.sessionId,
    });
  };
  const keepAwake = require('./services/keepAwake.cjs');
  const trayCtl = createTray(
    win,
    () => getServiceStatus(),
    () => store.get('sites', []),
    {
      getAttention: () => attention,
      // Folder projects too, so their Sessions' rows can name them.
      getFolders: () => store.get(agentProjects.FOLDERS_KEY, []),
      onOpenSession: openSession,
      keepAwake: {
        getStatus: () => keepAwake.getStatus(),
        setMode: (mode) => setSetting('agents.keepAwake', mode),
      },
    }
  );
  // Mode changes from anywhere, and the hold coming and going, show in the
  // tray at once rather than on the next 5 s refresh.
  keepAwake.onStatusChange(() => trayCtl.updateMenu());
  let attentionKey = '';
  agents.onSessionsChanged((list) => {
    attention = list.filter((s) => s.unread);
    // Session lists arrive at spinner rate; only rebuild when the set (or a
    // member's state/title) actually changed.
    const key = attention.map((s) => `${s.sessionId}:${s.state}:${s.title}`).join('|');
    if (key === attentionKey) return;
    attentionKey = key;
    trayCtl.setAttention();
    // A no-op while the dock icon is hidden; it shows whenever the dock does.
    app.dock?.setBadge(attention.length > 0 ? String(attention.length) : '');
  });

  // Start polling service status
  startStatusPoller(win);

  // One-time: take the retired Claude Code hook out of ~/.claude/settings.json.
  // On a failure nothing is half-removed and the next launch tries again.
  try {
    require('./services/hookCleanup.cjs').removeClaudeHook(
      store,
      app.getPath('userData')
    );
  } catch (err) {
    console.error('Claude Code hook cleanup:', err.message);
  }

  // Services are children of this process now (see procman.cjs), so the app
  // is responsible for bringing them up: migrate away from brew services
  // (one-time), clean up any children orphaned by a previous hard crash,
  // then auto-start. Runs async so the window never waits on it.
  (async () => {
    const procman = require('./services/procman.cjs');
    const migration = require('./services/migration.cjs');
    const nginx = require('./services/nginx.cjs');
    const phpService = require('./services/php.cjs');
    const mysql = require('./services/mysql.cjs');
    const mailpit = require('./services/mailpit.cjs');
    const dnsmasq = require('./services/dnsmasq.cjs');

    // The endpoint the 502 page asks for repairs through (repair.cjs). Up
    // before nginx, so a Site that 502s on launch can already be repaired.
    try {
      await require('./services/repair.cjs').startRepairService({
        sites: () => store.get('sites', []),
      });
    } catch (err) {
      console.error('repair endpoint:', err.message);
    }

    try {
      await migration.migrateToChildProcs(store);
    } catch {}
    try {
      await procman.reconcileOrphans();
    } catch {}

    // Which services come up on launch is a preference (Settings → Services);
    // Mailpit additionally needs to be installed. Falls back to the historical
    // set if the store hasn't been read yet.
    const autoStart = getSetting('services.autoStart') || [
      'nginx',
      'php',
      'mysql',
      'mailpit',
    ];
    const starters = [
      ['nginx', () => nginx.start()],
      // Every PHP version a Site uses (plus the active one), each its own FPM.
      ['php', () => phpService.reconcilePhpFpm()],
      ['mysql', () => mysql.start()],
      ['mailpit', () => (mailpit.isInstalled() ? mailpit.start() : null)],
    ];
    for (const [name, startService] of starters) {
      if (!autoStart.includes(name)) continue;
      try {
        await startService();
      } catch (err) {
        // A single failing service (e.g. bad nginx config) must not block the
        // others; procman surfaces the failure in the UI.
        console.error('auto-start:', err.message);
      }
    }

    // Rootless dnsmasq comes up whenever DNS is set up, regardless of the
    // auto-start preference: without it no *.test Site resolves. It needs no
    // prompt. (A legacy root daemon is launchd's to start.)
    try {
      if (dnsmasq.shouldAutoStart()) await dnsmasq.start();
    } catch (err) {
      // A port held by another program lands here; dnsmasq records it as an
      // error with a "Use a different port" fix instead of crash-looping.
      console.error('auto-start dnsmasq:', err.message);
    }
    // DNS health is a real lookup of a .test name, in either mode — "running"
    // alone can hide a missing or overwritten resolver file. The status
    // poller re-checks from here on.
    try {
      await dnsmasq.checkHealth();
    } catch {}

    // One-time: vhosts from the single-FPM era point PHP at 127.0.0.1:9000,
    // which nothing serves any more — repoint each at its version's socket.
    try {
      await migration.migrateToPerSitePhp(store);
    } catch (err) {
      console.error('per-site PHP migration:', err.message);
    }

    // One-time, per app update: bring every existing Site's vhost up to the
    // current template (the shared error-page snippet, wildcard certificates
    // and server names), with one nginx reload. A Site that fails doesn't stop
    // the others, and is reported on the Dashboard; a failed `nginx -t` leaves
    // the pass to retry next launch.
    try {
      const upgrade = await migration.runSiteUpgrades(store);
      if (upgrade.error) console.error('Site upgrade pass:', upgrade.error);
      for (const { domain, error } of upgrade.failed || []) {
        console.error(`Site upgrade pass: ${domain}:`, error);
      }
      setSiteUpgradeReport(migration.siteUpgradeReport(upgrade));
    } catch (err) {
      console.error('Site upgrade pass:', err.message);
      setSiteUpgradeReport(migration.siteUpgradeReport({ error: err.message }));
    }
  })();

  // macOS: Re-create window if activated with no windows
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

// Quit when all windows are closed (except on macOS)
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Ensure only one instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// Handle macOS quit properly. Services are child processes now, so quitting
// must tear them down first — but asynchronously: preventDefault on the first
// pass, stop everything under a hard deadline, then exit for real. app.exit()
// (not quit()) so a stuck daemon can never re-enter this handler or hang quit.
let quitCleanupDone = false;
app.on('before-quit', (e) => {
  if (quitCleanupDone) return;

  // Q11: quitting is the one destructive moment for a Session — an Agent may be
  // mid-edit, so a live Session is always confirmed. Otherwise ask only when
  // WPXen's own services would stop (quitPrompt.cjs).
  const agents = require('./services/agents.cjs');
  const quitPrompt = require('./services/quitPrompt.cjs');
  // With the setting on, only host-held Sessions survive quitting; any that
  // run in the app (started before the setting was on, or after a fallback)
  // stop, and are named. Fallback can clear mid-run, so count, don't infer.
  const keepAgentsRunning = !!getSetting('agents.keepRunningOnQuit');
  const liveAgentCount = keepAgentsRunning
    ? agents.activeAgentCount({ hostOnly: true })
    : 0;
  const sitesById = new Map((store?.get('sites', []) || []).map((s) => [s.id, s.name]));
  const agentSiteNames = agents
    .activeSiteIds({ inAppOnly: keepAgentsRunning })
    .map((id) => sitesById.get(id) || id);
  const confirmation = quitPrompt.quitConfirmation({
    confirmOnQuit: getSetting('app.confirmOnQuit'),
    keepRunningOnQuit: keepAgentsRunning,
    liveAgentCount,
    agentSiteNames,
    procStatus: require('./services/procman.cjs').statusAll(),
  });
  let action = 'keep-and-quit';
  if (confirmation) {
    let dialogOpts;
    if (confirmation.kind === 'agents-keep-running') {
      dialogOpts = {
        type: 'question',
        buttons: confirmation.buttons,
        defaultId: confirmation.defaultId,
        cancelId: confirmation.cancelId,
        message: confirmation.message,
        detail: confirmation.detail,
      };
    } else if (confirmation.kind === 'agents') {
      const names = confirmation.names.join(', ');
      dialogOpts = {
        type: 'warning',
        buttons: ['Quit Anyway', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: 'An agent is still running.',
        detail: `Agents are running in: ${names}. Quitting will stop them.`,
      };
    } else {
      const names = confirmation.names.join(', ');
      dialogOpts = {
        type: 'question',
        buttons: ['Quit', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: 'Quit WPXen?',
        detail: `This stops ${names}, taking your local sites offline. You can turn this confirmation off in Settings → General.`,
      };
    }
    const choice = dialog.showMessageBoxSync(mainWindow, dialogOpts);
    action = quitPrompt.quitAction(choice, confirmation);
    if (action === 'cancel') {
      e.preventDefault();
      return;
    }
  }

  e.preventDefault();
  quitCleanupDone = true;

  let agentShutdown = Promise.resolve();
  try {
    agentShutdown = Promise.resolve(
      agents.shutdownAll({ forceStop: action === 'stop-and-quit' })
    ).catch(() => {});
  } catch {}
  try {
    require('./services/browser.cjs').unregisterAll();
  } catch {}
  // Stop any open log view's file watcher.
  try {
    require('./services/logFollow.cjs').closeAll();
  } catch {}
  // Release the sleep assertion now rather than waiting for caffeinate's -w
  // to notice the app is gone.
  try {
    require('./services/keepAwake.cjs').dispose();
  } catch {}

  // Allow the window to actually close on quit
  if (mainWindow) {
    mainWindow.removeAllListeners('close');
    mainWindow.close();
  }

  // Kill any live share tunnels so no orphan cloudflared processes linger and
  // no stale nginx server_name aliases are left behind.
  try {
    require('./services/cloudflared.cjs').stopAll();
  } catch {}

  // Cancel an in-flight Clone from URL… so git isn't orphaned and its
  // half-cloned folder is removed before we exit.
  const gitClone = require('./services/gitClone.cjs');

  const procman = require('./services/procman.cjs');
  // Closing the repair endpoint removes its socket file.
  const repairService = require('./services/repair.cjs');
  const deadline = new Promise((r) => setTimeout(r, 30_000));
  Promise.race([
    Promise.all([
      agentShutdown,
      procman.stopAll({ deadlineMs: 25_000 }),
      gitClone.stopAll(),
      repairService.stopRepairService().catch(() => {}),
    ]),
    deadline,
  ]).finally(() => app.exit(0));
});

// Terminal-initiated shutdowns (dev mode, logout) go through the same cleanup.
process.on('SIGTERM', () => app.quit());
process.on('SIGINT', () => app.quit());
