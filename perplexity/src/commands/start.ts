import { join } from 'path';
import { DaemonClient } from '@cmdctrl/daemon-sdk';
import { AGENT_TYPE, BIN_NAME, DAEMON_VERSION, PACKAGE_NAME, config } from '../context';
import { wireDaemon } from '../daemon';
import { History } from '../history';
import { PerplexityRunner, findPerplexity } from '../runner';

interface StartOptions {
  foreground?: boolean;
  detach?: boolean;
}

export async function start(options: StartOptions = {}): Promise<void> {
  if (!config.isRegistered()) {
    console.error(`Not registered. Run: ${BIN_NAME} register -s <server-url>`);
    process.exit(1);
  }

  if (config.isDaemonRunning()) {
    console.error(`Daemon is already running. Run "${BIN_NAME} stop" first.`);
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

  console.log('Perplexity Daemon');
  console.log(`  Server:     ${cfg.serverUrl}`);
  console.log(`  Device:     ${cfg.deviceName} (${cfg.deviceId})`);
  console.log(`  Version:    ${DAEMON_VERSION}`);
  console.log(`  Perplexity: ${findPerplexity()}`);

  config.writePidFile(process.pid);

  const runner = new PerplexityRunner();
  const history = new History(join(config.configDir, 'sessions'));

  const client = new DaemonClient({
    serverUrl: cfg.serverUrl,
    deviceId: cfg.deviceId,
    agentType: AGENT_TYPE,
    token: creds.refreshToken,
    version: DAEMON_VERSION,
    logFrames: true,
    autoUpdate: true,
    autoUpdateConfig: {
      packageName: PACKAGE_NAME,
      binName: BIN_NAME,
      onBeforeUpdate: async () => {
        await runner.stopAll();
        config.deletePidFile();
      },
    },
  });

  wireDaemon(client, runner, history);

  const shutdown = async () => {
    console.log('\nShutting down...');
    await runner.stopAll();
    await client.disconnect();
    config.deletePidFile();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  client.connect().catch(() => {
    console.warn('Initial connection failed, will retry...');
  });
  console.log('Perplexity daemon running. Press Ctrl+C to stop.\n');
}
