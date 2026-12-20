/**
 * Start command – connect to the CmdCtrl server and run as a daemon.
 *
 * Wires the `hermes` CLI (via `../agent.ts`) to the SDK's DaemonClient. Hermes
 * owns every session in ~/.hermes/state.db; the daemon only reads it. See
 * `../hermes-db.ts` and `../session-watcher.ts`.
 */

import { spawnSync } from 'child_process';
import { DaemonClient } from '@cmdctrl/daemon-sdk';
import { AGENT_TYPE, DAEMON_VERSION, MIN_HERMES_VERSION, config, hermesBin } from '../context';
import { runTurn, cancelTurn, cancelAll, existingSessionId, runningTaskIds, stderrReason, type TurnResult } from '../agent';
import { getMessages } from '../hermes-db';
import { discoverSessions } from '../session-discovery';
import { SessionWatcher } from '../session-watcher';

interface StartOptions {
  foreground?: boolean;
  detach?: boolean;
}

export async function start(options: StartOptions = {}): Promise<void> {
  if (!config.isRegistered()) {
    console.error('Not registered. Run: cmdctrl-hermes register -s <server-url>');
    process.exit(1);
  }
  if (config.isDaemonRunning()) {
    console.error('Daemon is already running.');
    process.exit(1);
  }

  if (options.detach) {
    const { pid, logFile } = config.spawnDetached();
    console.log(`Daemon started in background (pid ${pid}).`);
    console.log(`Logs: ${logFile}`);
    return;
  }

  const cfg = config.readConfig()!;
  const creds = config.readCredentials()!;

  console.log(`Starting daemon for device "${cfg.deviceName}"...`);
  console.log(`Server: ${cfg.serverUrl}`);

  checkHermesVersion();

  config.writePidFile(process.pid);

  const client = new DaemonClient({
    serverUrl: cfg.serverUrl,
    deviceId: cfg.deviceId,
    agentType: AGENT_TYPE,
    token: creds.refreshToken,
    version: DAEMON_VERSION,
    autoUpdate: true,
    autoUpdateConfig: {
      packageName: '@cmdctrl/hermes',
      binName: 'cmdctrl-hermes',
      onBeforeUpdate: () => {
        config.deletePidFile();
      },
    },
  });

  // Reports activity in watched sessions – turns run in the Hermes CLI or a
  // chat platform, and the end of the daemon's own turns.
  const watcher = new SessionWatcher((a) => {
    client.sendSessionActivity(a.sessionId, a.filePath, a.lastMessage, a.messageCount, a.isCompletion, a.lastActivity);
  });

  client.onTaskStart(async (task) => {
    // A follow-up sent moments after a session starts can arrive as task_start
    // under the session's real id; resume it rather than fork a new session.
    const resumeSessionId = existingSessionId(task.taskId);
    console.log(`${resumeSessionId ? `Resuming session ${resumeSessionId}` : 'Starting task'}: ${task.instruction.substring(0, 80)}`);
    await runWatchedTurn(watcher, task.taskId, task.instruction, {
      projectPath: task.projectPath,
      resumeSessionId,
      onProgress: (action, target) => task.progress(action, target),
      onSessionId: (id) => task.sessionStarted(id),
    }, (result) => task.complete(result));
  });

  client.onTaskResume(async (task) => {
    console.log(`Resuming session ${task.sessionId}: ${task.message.substring(0, 80)}`);
    await runWatchedTurn(watcher, task.taskId, task.message, {
      projectPath: task.projectPath,
      resumeSessionId: task.sessionId,
      onProgress: (action, target) => task.progress(action, target),
      // A resume under a placeholder starts a new Hermes session; the server
      // must learn its id or the conversation stays PENDING and every reply forks.
      onSessionId: (id) => {
        if (id !== task.sessionId) client.sendEvent(task.taskId, 'SESSION_STARTED', { session_id: id });
      },
    }, (result) => task.complete(result));
  });

  client.onTaskCancel((taskId) => {
    console.log(`Cancelling task: ${taskId}`);
    cancelTurn(taskId);
  });

  client.onGetMessages((req) => getMessages(req.sessionId, req.limit, req.beforeUuid, req.afterUuid));

  client.onWatchSession((sessionId) => {
    console.log(`Watching session ${sessionId}`);
    watcher.watchSession(sessionId);
  });
  client.onUnwatchSession((sessionId) => {
    console.log(`Unwatching session ${sessionId}`);
    watcher.unwatchSession(sessionId);
  });

  client.setRunningTasksProvider(runningTaskIds);
  client.setSessionsProvider(() => discoverSessions());

  const shutdown = async () => {
    console.log('\nShutting down...');
    watcher.shutdown();
    cancelAll();
    await client.disconnect();
    config.deletePidFile();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    console.log('Connecting...');
    await client.connect();
    console.log('Connected to CmdCtrl server.');
    console.log('Daemon is running. Press Ctrl+C to stop.');
  } catch (err) {
    console.error('Failed to connect:', err instanceof Error ? err.message : err);
    config.deletePidFile();
    process.exit(1);
  }
}

/**
 * Runs a turn with its session watched from the moment Hermes names it, so its
 * completion reaches the server as session_activity – the path that sends push
 * notifications – right after the turn's own completion.
 */
export async function runWatchedTurn(
  watcher: Pick<SessionWatcher, 'beginTurn' | 'endTurn'>,
  taskId: string,
  prompt: string,
  opts: Parameters<typeof runTurn>[2],
  complete: (result: string) => void,
): Promise<void> {
  let sessionId: string | undefined;
  let turn: TurnResult | null = null;
  try {
    turn = await runTurn(taskId, prompt, {
      ...opts,
      onSessionId: (id) => {
        sessionId = id;
        watcher.beginTurn(id);
        opts.onSessionId?.(id);
      },
    });
    if (turn) complete(turn.result);
  } finally {
    if (sessionId) watcher.endTurn(sessionId, turn !== null);
  }
}

/** `Hermes Agent v0.21.6+199.g1744a19 (2026.9.24)` → `0.21.6`. */
export function parseHermesVersion(output: string): string | undefined {
  return output.match(/v?(\d+\.\d+\.\d+)/)?.[1];
}

export function versionAtLeast(version: string, minimum: string): boolean {
  const a = version.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/** What `hermes --version` says about this install, if anything needs saying. */
export function hermesVersionWarning(
  bin: string,
  run: { error?: Error; status: number | null; stdout: string; stderr: string },
): string | undefined {
  if (run.error) return `Unable to run Hermes at "${bin}": ${run.error.message}. Install Hermes Agent or set HERMES_BIN.`;
  if (run.status !== 0) {
    const reason = stderrReason(run.stderr).split('\n').at(-1);
    return (
      `Could not read the Hermes version ("${bin} --version" exited ${run.status}${reason ? `: ${reason}` : ''}). ` +
      'Turns will still run; if they fail, see the Hermes output in this log.'
    );
  }
  const version = parseHermesVersion(run.stdout);
  if (version && !versionAtLeast(version, MIN_HERMES_VERSION)) {
    return `Hermes ${version} is older than ${MIN_HERMES_VERSION}. Run: hermes update`;
  }
  return undefined;
}

function checkHermesVersion(): void {
  const bin = hermesBin();
  const out = spawnSync(bin, ['--version'], { encoding: 'utf-8' });
  const warning = hermesVersionWarning(bin, { error: out.error, status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' });
  if (warning) console.warn(warning);
}
