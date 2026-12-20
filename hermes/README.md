# @cmdctrl/hermes

Cmd+Ctrl daemon for [Hermes Agent](https://github.com/NousResearch/hermes-agent) by Nous Research.

## Prerequisites

Hermes Agent 0.21.4 or later, installed and configured with a model:

```bash
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash
hermes setup
hermes chat -q "hello"   # confirm a prompt runs
```

## Install

```bash
npm install -g @cmdctrl/hermes
cmdctrl-hermes register -s https://api.cmd-ctrl.ai
cmdctrl-hermes start
```

## Interoperability

Hermes keeps every session in `~/.hermes/state.db`, and the daemon only reads it. A session started through Cmd+Ctrl runs as a CLI session in its project directory and can be resumed from your terminal with `hermes --resume <id>`; sessions you start in the CLI appear in Cmd+Ctrl's session list.

## Configuration

| Variable | Default | Purpose |
|----------|---------|---------|
| `HERMES_BIN` | `~/.local/bin/hermes`, else `hermes` on `PATH` | The Hermes executable |
| `HERMES_HOME` | `~/.hermes` | Hermes's state directory |

## Docs

Full setup and troubleshooting: <https://docs.cmd-ctrl.ai/installation/hermes>
