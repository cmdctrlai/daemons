# @cmdctrl/perplexity

CmdCtrl daemon for [Perplexity's coding agent](https://github.com/perplexityai/perplexity) (Perplexity Computer, the `perplexity` CLI). Each turn runs `perplexity computer exec --json`, so sessions show up on perplexity.ai as well.

## Requirements

- The Perplexity CLI, signed in: `curl -fsSL https://releases.perplexity.ai/install.sh | sh`, then `perplexity login`
- A Perplexity Pro, Max or Enterprise plan with Computer access; turns spend Computer credits

## Use

```bash
npm install -g @cmdctrl/perplexity
cmdctrl-perplexity register -s https://api.cmd-ctrl.ai
cmdctrl-perplexity start
```

| In CmdCtrl | In Perplexity |
|---|---|
| New session with a project folder | Session on this device in that folder (`-C`) |
| New session without a project folder | Session in Perplexity Cloud (`--device cloud`) |
| Reply | `--resume <session>` |
| Stop | SIGINT, which asks Perplexity to stop the turn; `perplexity computer session stop` if the CLI exits first |
| A question from the agent | Waits for your reply, which resumes the session |

Approvals (such as before a risky command) are declined (`--on-interaction deny`) and the session continues; finish those on perplexity.ai. Perplexity refuses to start in a home or root folder.

`PERPLEXITY_CLI_PATH` overrides where the daemon looks for the CLI (default `~/.local/bin/perplexity`, then `PATH`). History is kept per session in `~/.cmdctrl-perplexity/sessions/`.

Full setup and troubleshooting: <https://docs.cmd-ctrl.ai/installation/perplexity>
