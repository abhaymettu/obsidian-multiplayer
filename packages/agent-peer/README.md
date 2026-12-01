# @obsidian-mp/agent

Agent peer for [Obsidian Multiplayer](https://github.com/abhaymettu/obsidian-multiplayer): the `obmp-agent` CLI, MCP server and mount daemon. An agent joins a shared vault folder as a peer with its own key, role and undo, next to the people editing it.

```sh
npx -y obmp-agent help
```

Node 22 or later. One runtime dependency (`loro-crdt`, prebuilt WebAssembly), no native build step.

- Quickstart: [docs/quickstart.md](https://github.com/abhaymettu/obsidian-multiplayer/blob/main/docs/quickstart.md)
- Integration guide (CLI, MCP, mount, self-hosting): [docs/integration-guide.md](https://github.com/abhaymettu/obsidian-multiplayer/blob/main/docs/integration-guide.md)
- Security model: [SECURITY.md](https://github.com/abhaymettu/obsidian-multiplayer/blob/main/SECURITY.md)

MIT.
