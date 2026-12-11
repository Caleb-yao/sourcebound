# Claude Desktop

Claude Desktop starts sourcebound as a local process and talks to it over
stdio. Nothing listens on the network, and the memory stays in a folder on
your computer.

1. Build sourcebound (see [Quick start](../../README.md#quick-start)) and note
   two absolute paths:
   - Node: run `which node` (macOS, Linux) or `where node` (Windows).
   - The server: `<where you cloned it>/dist/bin.js`.
2. In Claude Desktop, open **Settings → Developer → Edit Config**. This opens
   `claude_desktop_config.json`:
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
3. Add the `sourcebound` entry from
   [claude_desktop_config.json](claude_desktop_config.json) (macOS, Linux) or
   [claude_desktop_config.windows.json](claude_desktop_config.windows.json),
   with your two paths. Keep any servers you already have.
4. Quit Claude Desktop completely and start it again. In a new chat, check
   that the sourcebound tools are listed in the tools menu.

Try it: paste the landlord message from the [demo](../../README.md#demo) and
say "remember what matters in this". Then, in a new chat, ask "Did Morgan say
anything about pets?"

## Notes

- **Use absolute paths.** Claude Desktop does not read your shell profile, so
  a `node` installed with nvm, fnm or Volta may not be on its PATH.
- **Windows:** in JSON, write paths with forward slashes
  (`C:/Users/you/...`) or doubled backslashes (`C:\\Users\\you\\...`).
- **Where the memory lives:** `~/.sourcebound` by default. To keep it
  somewhere else, add `"env": { "SOURCEBOUND_HOME": "/path/to/folder" }` to
  the entry.
- **Logs:** Claude Desktop saves the server's error output as
  `mcp-server-sourcebound.log` in its logs folder (macOS:
  `~/Library/Logs/Claude`, Windows: `%APPDATA%\Claude\logs`).
- **The skill is optional.** The server sends its rules to the model when it
  connects. To reinforce them, zip the [`skill/sourcebound`](../../skill/sourcebound)
  folder and upload it in Claude's Skills settings (code execution must be
  turned on).

Status: the Claude Desktop app itself has not been tested yet. The same
command (`node dist/bin.js serve`) is tested by spawning it with the MCP SDK's
stdio client, and with Claude Code (see [../claude-code](../claude-code)).
