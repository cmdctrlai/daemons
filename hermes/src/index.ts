#!/usr/bin/env node

/**
 * CmdCtrl daemon for Hermes Agent (Nous Research).
 *
 * Usage:
 *   cmdctrl-hermes register
 *   cmdctrl-hermes start
 *   cmdctrl-hermes status
 *   cmdctrl-hermes stop
 *   cmdctrl-hermes unregister
 *   cmdctrl-hermes update
 */

import { Command } from 'commander';
import { register } from './commands/register';
import { start } from './commands/start';
import { status } from './commands/status';
import { stop } from './commands/stop';
import { unregister } from './commands/unregister';
import { update } from './commands/update';
import { DAEMON_VERSION } from './context';

const program = new Command();

program
  .name('cmdctrl-hermes')
  .description('CmdCtrl daemon for Hermes Agent')
  .version(DAEMON_VERSION);

program
  .command('register')
  .description('Register this device with a CmdCtrl server')
  .option('-s, --server <url>', 'CmdCtrl server URL', 'https://api.cmd-ctrl.ai')
  .option('-n, --name <name>', 'Device name (defaults to hostname)')
  .action(register);

program
  .command('start')
  .description('Start the daemon and connect to the CmdCtrl server')
  .option('-f, --foreground', 'Run in foreground (default)')
  .option('-d, --detach', 'Run detached from the terminal')
  .action(start);

program
  .command('status')
  .description('Check daemon registration and connection status')
  .action(status);

program
  .command('stop')
  .description('Stop the running daemon')
  .action(stop);

program
  .command('unregister')
  .description('Unregister this device from the CmdCtrl server and clear local config')
  .action(unregister);

program
  .command('update')
  .description('Update the daemon to the latest version')
  .action(update);

program.parse();
