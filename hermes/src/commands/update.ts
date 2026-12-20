import { selfUpdate } from '@cmdctrl/daemon-sdk';
import { DAEMON_VERSION, config } from '../context';
import { stop } from './stop';

export async function update(): Promise<void> {
  const wasRunning = config.isDaemonRunning();

  console.log(`Current version: ${DAEMON_VERSION}`);
  console.log('Checking for updates...');

  if (wasRunning) {
    console.log('Stopping daemon before update...');
    stop();
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }

  const result = await selfUpdate({
    packageName: '@cmdctrl/hermes',
    binName: 'cmdctrl-hermes',
    currentVersion: DAEMON_VERSION,
    restartAfter: wasRunning,
  });

  switch (result.status) {
    case 'up-to-date':
      console.log(`Already up to date (v${result.toVersion}).`);
      return;
    case 'updated':
      console.log(`\nUpdated v${result.fromVersion} → v${result.toVersion}.`);
      if (wasRunning) console.log('Daemon restarted.');
      return;
    case 'unsupported':
    case 'failed':
      console.error(`\n${result.error}`);
      process.exit(1);
  }
}
