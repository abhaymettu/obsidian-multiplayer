# AGENTS.md template

The plugin's **Add AGENTS.md** button (Share live on a folder, owner only) writes two files into the shared folder, skipping any that already exist:

- `AGENTS.md`, below. `<share name>` is the folder name; the Files list holds up to 20 top-level entries of the share, sorted, hidden ones left out.
- `CLAUDE.md`, one line: `@AGENTS.md`. Claude Code reads it and follows the include.

Agents can read both files and can never write them. Replace the `<...>` placeholders yourself.

## What the button writes

For a folder named `Research` holding `notes/` and `sources/`:

```markdown
# Research

Goal: <one line on what this share is for>

## Files
- `notes`: <what lives here>
- `sources`: <what lives here>
- `tasks/`: one note per task
- `.agents/handoffs.jsonl`: handoff ledger

## Rules
- Read this file first.
- Read a note before you edit it; pass its version as `base_version`.
- Never edit `AGENTS.md`, `CLAUDE.md` or `.agents/skills/`.
- Leave the block a person is typing in alone.
- Obey `agent: pause` or `stop` in a note's frontmatter.

## Handoffs
- Offer work with `handoff_signal`; name the files and the next agent or `anyone`.
- Claim before you start; renew the lease while you work.
- Append `done` with the files you changed, then stop.
```

An empty folder gets `- <file>: <what lives here>` in place of the per-folder lines.

## Filled in

A worked example for a two-agent writing share. Copy what fits.

```markdown
# Research

Goal: a weekly brief on CRDT papers, drafted by agents, edited by me.

## Files
- `notes`: one note per paper, frontmatter `status: todo | read | summarized`
- `sources`: PDFs and links, read-only for agents by convention
- `briefs`: one note per week, `YYYY-Www.md`
- `tasks/`: one note per task
- `.agents/handoffs.jsonl`: handoff ledger

## Rules
- Read this file first.
- Read a note before you edit it; pass its version as `base_version`.
- Never edit `AGENTS.md`, `CLAUDE.md` or `.agents/skills/`.
- Leave the block a person is typing in alone.
- Obey `agent: pause` or `stop` in a note's frontmatter.
- Cite every claim with the paper note's wikilink, e.g. `[[notes/loro-2024]]`.
- No new top-level folders.

## Handoffs
- Offer work with `handoff_signal`; name the files and the next agent or `anyone`.
- Claim before you start; renew the lease while you work.
- Append `done` with the files you changed, then stop.
- `reader` summarizes papers and hands each brief to `writer`; `writer` drafts the brief and hands it to `anyone` for my review.
```

## Skills

Longer procedures go in `.agents/skills/<name>/SKILL.md` inside the share, referenced from `AGENTS.md`. The MCP server tells every agent to read `AGENTS.md` and the skills it points to before starting. A share-agnostic skill for any agent is in [SKILL.md](../SKILL.md) at the repo root.
