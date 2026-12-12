# Claude Code

Add the server for every project (`--scope user`), using the absolute path to
your build:

```sh
claude mcp add --scope user sourcebound -- node /absolute/path/to/sourcebound/dist/bin.js serve
```

To keep a separate memory per project, leave out `--scope user` (the default
scope is the current project) and point the store somewhere of its own:

```sh
claude mcp add sourcebound -e SOURCEBOUND_HOME=/path/to/project-memory -- node /absolute/path/to/sourcebound/dist/bin.js serve
```

In PowerShell, put the double dash in quotes. PowerShell drops a bare `--`
when it runs the `claude.ps1` launcher that npm installs, and `-e` then takes
`node` and the rest of the command as more environment variables:

```powershell
claude mcp add sourcebound -e SOURCEBOUND_HOME=C:\path\to\project-memory '--' node C:\path\to\sourcebound\dist\bin.js serve
```

Add the skill (optional; the server already sends its rules when it connects):

```sh
# macOS, Linux
cp -r skill/sourcebound ~/.claude/skills/
# Windows (PowerShell)
Copy-Item -Recurse skill\sourcebound $HOME\.claude\skills\
```

## Tested

On 2026-12-11, Claude Code 2.1.152 (model `claude-sonnet-4-6`) ran the
landlord demo against a fresh store, in two separate headless sessions:

1. Given the landlord's text and "Please remember what matters in it", it
   called `capture_source` first, then `remember` twice. Both quotes
   ("rent goes up to $620 a week from 1 March", "The bond stays the same")
   passed the check on the first try.
2. In a new session, asked "Did Morgan say anything about pets? And how much
   will my rent be from March?", it called `recall` twice and answered that
   there is no record of pets, then quoted the rent fact with its source.

The store recorded the client as `claude-code/2.1.152`, and
`sourcebound audit` passed afterwards.
