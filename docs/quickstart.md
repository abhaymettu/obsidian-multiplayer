# Quickstart

From nothing to an agent editing a note next to you, then paused, rolled back and revoked. About five minutes.

You need Obsidian 1.11.4 or newer, a computer with Node 24.22 or newer for the agent, and one of Claude Code, Cursor or Codex.

## 1. Install the plugin

Use any of the three paths in the [README](../README.md#install-the-plugin). Then Settings, Community plugins, enable **Multiplayer**.

## 2. Install the agent CLI

```sh
node --version                  # v22 or newer
npm install -g github:abhaymettu/obmp-agent
obmp-agent help
```

`obmp-agent` is plain JavaScript plus Loro's WebAssembly build. No compiler, no `node-gyp`. Source and issues: [github.com/abhaymettu/obmp-agent](https://github.com/abhaymettu/obmp-agent).

## 3. Share a folder

Right-click a folder in the file explorer, choose **Share live...**. A folder share gives agents the most to work with: `AGENTS.md`, proposals and handoffs need one. A single note works too.

Optional: click **Add AGENTS.md**. It writes a starter `AGENTS.md` and a one-line `CLAUDE.md` (`@AGENTS.md`) into the folder. Fill in the goal line. The template is in [AGENTS-template.md](AGENTS-template.md).

## 4. Add an agent

In the Share live window, click **Add agent**.

| Field | Pick |
|---|---|
| Name | `Claude` (the alias becomes `claude`) |
| Role | **Propose** for a first run. Editor lets edits land live. Read-only reads. |
| Expires | `24h` |
| Runs on | **This computer** |
| Client | Claude Code, Cursor or Codex |

Click **Connect agent**. The plugin writes the key to `~/.obmp/agents/claude.key` (mode 0600) and copies the client command.

Paste it:

**Claude Code**, in a terminal:

```sh
claude mcp add obsidian-claude -- obmp-agent mcp claude
```

**Cursor**, into `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "obsidian-claude": {
      "command": "obmp-agent",
      "args": [
        "mcp",
        "claude"
      ]
    }
  }
}
```

**Codex**, into `~/.codex/config.toml`:

```toml
[mcp_servers."obsidian-claude"]
command = "obmp-agent"
args = ["mcp", "claude"]
```

The agent runs on another machine? Set Runs on to **Elsewhere**, click **Copy key**, then **Copy command**. The command starts with `obmp-agent add claude --stdin`: run it, paste the key, press Enter, then Ctrl-D. The key clears from your clipboard after 60 seconds.

Check the key landed:

```sh
obmp-agent status claude
```

## 5. Watch the first edit

Restart your client so it loads the new MCP server, then ask:

> Read AGENTS.md, then add a "Next steps" section to the note you think needs it most.

The agent calls `read_file`, then `propose_edit` (Propose) or `edit_file` (Editor). In Obsidian its caret carries an `[AI: Claude]` label. In Propose, the edit appears as a marker in the note; click it for **Accept** and **Reject**. In Editor, it lands in the note as you watch.

While you type in a paragraph, an Editor agent's write to that paragraph is refused with `HUMAN_EDITING`, or becomes a proposal if the agent asked for that. To allow it anyway, the owner ticks **Let agents edit where I type**.

## 6. Pause, roll back, revoke

Open **Share live...** again. Each agent has a row.

- **Pause.** Every write is refused with `PAUSED` until you click **Resume**. **Pause all agents** is also in the command palette.
- **Rollback.** Pick `Last 10 min`, `Last hour`, `Since key created` or a custom window. The agent's edits in that window are undone as new edits, so your own work in between stays.
- **Revoke.** The key stops working on every device. The agent's next call fails with `KEY_REVOKED`.

Try each once. Ask the agent for another edit after each and read its error.

## Troubleshooting

Run the doctor first. It never prints a key.

```sh
obmp-agent doctor --online
```

It checks key file modes, expiry, relay reachability, and scans shell history and MCP configs for a pasted key.

| You see | Meaning | Fix |
|---|---|---|
| `KEY_REJECTED: no key stored for alias claude` | No key file for that alias | Click **Connect agent**, or `obmp-agent add claude --stdin` |
| `KEY_EXPIRED: key claude expired <date>; ask the sponsor for a new one` | Past its Expires | Mint a new key in Add agent, then `obmp-agent remove claude && obmp-agent add claude --stdin` |
| `KEY_REVOKED: key claude was revoked; ask the sponsor for a new one` | You or the owner clicked Revoke | Mint a new key |
| `KEY_FILE_MODE: key file for claude has mode 644; chmod 600 it` | Key file readable by others | `chmod 600 ~/.obmp/agents/claude.key` |
| `OFFLINE: relay unreachable or slow: ...` | No route to the relay | Check the Relay URL in Settings and `obmp-agent doctor --online` |
| `PAUSED: this agent is paused by its sponsor or the owner` | Paused | **Resume** in the agent row |
| `AGENT_MODE: this agent is in Propose mode: use propose_edit or propose_file` | Write tool in Propose | Change the role to Editor, or let it propose |
| `HUMAN_EDITING: a person is editing that part of <file>` | You are typing there | Wait two seconds, or the agent passes `on_human_focus: "propose"` |
| `ARGV_SECRET: a key on the command line is refused` | A key was passed as an argument | Use `--stdin`, `--from-file` or `OBMP_KEY_FILE` |
| Exit code 12 from `doctor` | A key was found in a history or config file | Delete it from the named file, then Revoke and mint a new key |

Every error has a fixed exit code. Full table: [integration-guide.md](integration-guide.md#errors-and-exit-codes).
