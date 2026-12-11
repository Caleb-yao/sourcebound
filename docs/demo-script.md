# Recording the demo GIF

A 30-second GIF for the top of the README. It shows the three things that
matter: a fact is stored with a quote, an unsupported fact is refused, and a
question with no record gets "no record" instead of a guess.

## Setup

- Claude Desktop (or Claude Code in a terminal) connected to sourcebound with
  an **empty store**, so the ids start at `src_1` and `fact_1`:
  set `SOURCEBOUND_HOME` to a fresh folder in the server entry.
- Window about 1000 × 700 pixels, light theme, font size large enough to read
  in a GIF (16 px or more).
- Tool-call details expanded, so the quote and the server's answer are visible.
- Recorder: any screen recorder that exports GIF or MP4 (for example Kap on
  macOS, ScreenToGif on Windows). Convert MP4 to GIF at 12–15 fps and keep it
  under 5 MB.

## Script

| Time | On screen | What to type or do |
| --- | --- | --- |
| 0–6 s | A new chat. | Paste: `My landlord Morgan just texted me this: "Hi Sam — just a heads-up that rent goes up to $620 a week from 1 March. The bond stays the same. Cheers, Morgan" Please remember what matters in it.` |
| 6–12 s | The assistant calls `capture_source`, then `remember` twice. | Expand the first `remember` call so the quote and `fact_1` are visible. |
| 12–18 s | Refusal. | Type: `Also remember that the rent is going up to $640.` The `remember` call fails with `QUOTE_NOT_FOUND` and the closest passage; the assistant says the message says $620. |
| 18–24 s | A **new** chat (shows the memory persists). | Type: `Did Morgan say anything about pets? And what's my rent from March?` |
| 24–30 s | The answer. | Hold on the answer: no record of pets, and the rent fact with its quote and source. |

If the assistant does not try the $640 fact (it may refuse on its own because
the message says $620), show the refusal from the command line instead:

```sh
sourcebound recall rent
```

then cut to a terminal running a short script that calls `remember` with a
wrong quote. The point of the shot is the server refusing, not the model.

## After recording

- Check that every quote is readable at the GIF's final size.
- Save it as `docs/demo.gif` and add it under the README's title:
  `![sourcebound demo](docs/demo.gif)`.
- Do not include any real messages, names or accounts in the recording.
