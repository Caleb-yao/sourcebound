# sourcebound

An MCP memory server for AI assistants in which every fact must quote its
source. The server checks the quote against the saved original and refuses
the fact if the words are not there. There is no model inside: the checks are
plain code, so they behave the same way every time.

Works with any MCP client. Tested with Claude Code, Codex and the MCP
TypeScript SDK; setup notes for [Claude Desktop](examples/claude-desktop),
[Claude Code](examples/claude-code), and [Codex and ChatGPT](examples/chatgpt).

## Why

When an assistant "remembers" something, it usually stores its own summary.
If the summary is wrong (a misread date, a number from the wrong message, a
detail it filled in), nothing shows it, and the next answer repeats the
mistake with confidence.

sourcebound keeps the original and asks for proof. The assistant can only
store a fact together with words copied from a saved original, and every
answer comes back with those words and where they came from. When nothing was
saved, the server says so, so the assistant can tell you it has no record
instead of guessing.

## Demo

The user pastes a text message from their landlord:

> Hi Sam — just a heads-up that rent goes up to $620 a week from 1 March. The
> bond stays the same. Cheers, Morgan

The assistant saves the original, then stores two facts with quotes:

```text
capture_source  → src_1
remember  "Rent rises to $620 a week from 1 March."
          quote: "rent goes up to $620 a week from 1 March"     ✓ found in src_1
remember  "The bond does not change."
          quote: "The bond stays the same"                       ✓ found in src_1
```

A fact the message does not support is refused, with the closest real
passage:

```text
remember  "Rent rises to $640 a week."
          quote: "rent goes up to $640 a week"
✗ EVIDENCE_REJECTED: Fact not saved: 1 of 1 evidence item(s) failed.
  evidence[0] (src_1): QUOTE_NOT_FOUND. The quote is not in the source. Copy the
  exact words from the closest passage below, if it states the fact.
  Closest passage in src_1: "Hi Sam — just a heads-up that rent goes up to $620
  a week from 1 March."
```

Days later, in a new chat:

```text
User: Did Morgan say anything about pets? And what's my rent from March?
      recall "Morgan pets" → no saved text contains "pets"
      recall "rent March"  → fact_1, quote "rent goes up to $620 a week from 1 March"
Assistant: There's no record of Morgan saying anything about pets. Morgan's
      text says rent "goes up to $620 a week from 1 March".
```

[docs/demo-script.md](docs/demo-script.md) is the script for recording this
as a GIF.

## The four rules

| Rule | How the code enforces it |
| --- | --- |
| **1. Save the original first.** | `capture_source` stores the exact text as a read-only, content-addressed file and returns a stable id (`src_1`). A fact can only cite a saved id. |
| **2. No fact without a quote.** | `remember` needs at least one source id and a quote of at least three words. The server finds the quote in the original (ignoring only case, spacing, quote-mark style and character width) and writes nothing if any quote is missing. |
| **3. Answers carry the quotes.** | `recall` returns each fact with its quotes, re-read from the originals, plus who sent them and when. If nothing matches it returns `found: false` and tells the model to say there is no record. |
| **4. The AI cannot change originals.** | No tool edits or deletes. To correct a fact the assistant stores a new one that `supersedes` it; the old one stays in history. Only a person, using the command line, can delete an original (`sourcebound forget`). |

Every change is a line in an append-only ledger where each line includes the
hash of the line before, so `sourcebound audit` detects an edited, removed or
reordered line and any original that changed on disk.

## Quick start

sourcebound is not on npm yet. Build it from source (Node 22 or later):

```sh
git clone https://github.com/Caleb-yao/sourcebound.git
cd sourcebound
npm install
npm run build
node dist/bin.js --help
```

Then connect your assistant:

- **Claude Desktop:** add it to `claude_desktop_config.json`, see
  [examples/claude-desktop](examples/claude-desktop).
- **Claude Code:**
  `claude mcp add --scope user sourcebound -- node /absolute/path/to/dist/bin.js serve`,
  see [examples/claude-code](examples/claude-code).
- **Codex:**
  `codex mcp add sourcebound -- node /absolute/path/to/dist/bin.js serve`,
  see [examples/chatgpt](examples/chatgpt).
- **ChatGPT:** needs a remote connection; see
  [examples/chatgpt](examples/chatgpt) for the private-tunnel route.

In PowerShell, put the double dash in quotes: `'--'`. PowerShell drops a bare
`--` when it runs the `claude.ps1` or `codex.ps1` launcher that npm installs.
Codex then rejects the command, and in Claude Code an `-e` option takes the
server command as more environment variables.

The memory lives in `~/.sourcebound` unless you set `SOURCEBOUND_HOME` or pass
`--home`.

## Tools

| Tool | What it does | Read-only |
| --- | --- | --- |
| `capture_source` | Save an original verbatim (message, email, note, transcript, document). Saving the same text with the same details again returns the same id. | no |
| `remember` | Store one fact with 1–8 evidence items (`source_id` + exact quote). Optional `subject` key and `supersedes`. | no |
| `recall` | Search facts and originals. Returns facts with quotes, matching passages not yet stored as facts, the query words no saved text contains, and `found`. | yes |
| `read_source` | Read an original, or a range of it, to show the context of a quote. | yes |
| `retract` | Withdraw a wrong fact with a reason. It stays in history. | no |

The server also sends short instructions to the model when it connects, and
[skill/sourcebound](skill/sourcebound/SKILL.md) is an optional skill with the
full working rules.

## Command line

```text
sourcebound serve                     MCP over stdio (what clients launch)
sourcebound serve --http [--port 8787] [--token <secret>]
                                      MCP over Streamable HTTP on 127.0.0.1
sourcebound capture [file]            save an original from a file or stdin, as yourself
sourcebound recall <words...>         search, as the assistant would
sourcebound show <src_N|fact_N>       an original, or a fact with its evidence
sourcebound list [--history] [--sources]
sourcebound audit                     verify the ledger chain and every original
sourcebound forget <src_N> --reason <why> --yes
                                      delete an original for privacy (people only)
```

Every command takes `--home <dir>` and `--json`.

## What it guarantees, and what it does not

It guarantees that:

- every stored fact cites saved originals, and every quote appears in its
  original word for word (up to case, spacing, quote-mark style and width);
- originals are never rewritten, and a change to one on disk is detected;
- the ledger's history cannot be edited, reordered or cut in the middle
  without `audit` noticing;
- `recall` says when it found nothing.

It does not guarantee that:

- **the quote supports the fact.** The server proves the words exist, not that
  they mean what the statement says. A model can quote "The bond stays the
  same" and claim the rent is unchanged. Recall shows statement and quote side
  by side so a person can judge, and `retract` withdraws a bad fact.
- **the original is genuine.** The assistant could pass made-up text to
  `capture_source`. The server records which client saved each original and
  whether it came from the assistant or from you (`sourcebound capture`).
- **the ledger was not cut at the end.** Removing the last lines leaves a
  valid shorter chain. Note the head hash that `audit` prints if you need to
  detect that.
- **forgotten originals leave no trace.** `forget` deletes the original's
  text, but fact statements and the record that something was forgotten stay
  in the ledger.

## How it works

```text
~/.sourcebound/
  ledger.jsonl                  append-only, one JSON record per line, hash-chained
  blobs/sha256/ab/abcdef…       originals, named by their SHA-256, read-only
  ledger.lock                   exists only while writing, so several clients can share a store
```

- **Quote check:** the original and the quote are normalized character by
  character (Unicode NFKC, case folding, one kind of quote mark and dash,
  runs of spaces and line breaks as one space) while keeping a map back to
  the original. The quote must appear as an unbroken run that starts and ends
  on word boundaries, so "week" does not match inside "weekly". There is no
  fuzzy matching: near misses are refused with the closest passage, so the
  model can copy the real words.
- **Search:** BM25 over fact statements, quotes and passages of originals.
  Chinese and Japanese text is split into words with `Intl.Segmenter` and
  also indexed as character pairs.
- **Offsets** are in Unicode code points, so they mean the same thing in
  every language.

[docs/design.md](docs/design.md) explains the design and its trade-offs.

## Related work

Many memory servers exist; few make provenance a hard rule.
[QuoteMem](https://github.com/QuoteMem/QuoteMem) is the closest: it also
stores verbatim originals and attaches quotes to facts, and it extracts facts
with its own model. sourcebound takes the opposite position: no model inside
the server, a deterministic check on what the calling assistant submits, and
a tamper-evident history. Larger projects such as
[mem0](https://github.com/mem0ai/mem0),
[Letta](https://github.com/letta-ai/letta),
[Graphiti](https://github.com/getzep/graphiti) and
[basic-memory](https://github.com/basicmachines-co/basic-memory) focus on
retrieval and knowledge structure rather than enforcing a quote for every
fact.

## Development

```sh
npm test            # builds, then runs the tests
npm run typecheck
```

The tests cover quote matching (including property-based tests with
fast-check), tamper detection, concurrent writers, the MCP tools over both the
2025 and 2026 protocol versions, HTTP with a token, the command line, and the
built server spawned as a separate process.

## License

[MIT](LICENSE)

sourcebound was built with AI coding agents (Claude Code) under the author's
direction. The author set the requirements and made the design decisions.
