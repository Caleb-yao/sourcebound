# Codex and ChatGPT

## Codex

Codex (the CLI and the IDE extension) runs sourcebound on your computer over
stdio, the same way Claude Desktop does:

```sh
codex mcp add sourcebound -- node /absolute/path/to/sourcebound/dist/bin.js serve
```

In PowerShell, put the double dash in quotes: `'--'`. PowerShell drops a bare
`--` when it runs the `codex.ps1` launcher that npm installs, and
`codex mcp add` needs it.

This writes the entry to `~/.codex/config.toml`. You can also add it by hand:

```toml
[mcp_servers.sourcebound]
command = "node"
args = ["/absolute/path/to/sourcebound/dist/bin.js", "serve"]
```

### Tested

On 2026-12-11, Codex CLI 0.154.0 (model `gpt-6-astra`) ran the landlord demo
in separate `codex exec` sessions against a fresh store:

1. Given the landlord's text, it called `capture_source`, then `remember`
   twice. Both quotes passed the check on the first try, and the store
   recorded the client as `codex-mcp-client/0.154.0`.
2. In a new session, with Codex's other connectors turned off, it called
   `recall` twice, said there was no saved record of pets, and quoted the rent
   fact with its source.

With an email connector turned on, the same question in a new session made
Codex search the email instead, and it never called `recall`. If you use
other connectors, tell Codex when to use sourcebound, for example with a line
in your `AGENTS.md` such as "For anything I shared or saved earlier, search
sourcebound with recall first." (That line itself has not been tested.)

## ChatGPT

ChatGPT calls MCP servers from OpenAI's side, so it cannot start a program on
your computer. The private way to connect is OpenAI's
[Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels):
a small `tunnel-client` program on your computer asks OpenAI for requests and
runs sourcebound locally over stdio. No port on your computer is opened to
the internet.

You need, according to OpenAI's documentation (December 2026):

- a ChatGPT workspace that allows custom MCP servers (OpenAI's help pages list
  the Business, Enterprise and Edu plans);
- an OpenAI Platform API key for `tunnel-client`, and a tunnel created in the
  Platform's tunnel settings.

Steps:

1. In the OpenAI Platform's tunnel settings, create a tunnel and download
   `tunnel-client`.
2. Give the tunnel a profile that starts sourcebound:

   ```sh
   export CONTROL_PLANE_API_KEY="sk-..."   # your OpenAI API key
   tunnel-client init \
     --sample sample_mcp_stdio_local \
     --profile sourcebound \
     --tunnel-id tunnel_... \
     --mcp-command "node /absolute/path/to/sourcebound/dist/bin.js serve"
   tunnel-client doctor --profile sourcebound --explain
   tunnel-client run --profile sourcebound
   ```

   Keep `tunnel-client run` going while you use ChatGPT.
3. In ChatGPT, open **Plugins**, select **+**, then **Add custom MCP server**,
   and choose **Tunnel** under Connection. Pick your tunnel, choose no
   authentication, review the warning, and create the plugin.

Things to know:

- **Who can reach it.** Anyone who can use this plugin in your workspace can
  read and write this memory. Use it in a workspace only you use.
- **Confirmations.** ChatGPT asks before calling a tool that is not marked
  read-only. `recall` and `read_source` are marked read-only, so only saving
  and retracting ask.
- **Why not a public URL.** `sourcebound serve --http` behind a public tunnel
  would work technically, but ChatGPT's custom MCP servers support only OAuth
  or no authentication, and sourcebound's `--token` is not OAuth. A public
  URL without authentication would let anyone read your memory. OAuth support
  is on the roadmap.

Status: not tested. These steps follow OpenAI's Secure MCP Tunnel guide and
have not been run end to end.
