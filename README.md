# opencode-encoding-plugin

OpenCode tools for source files whose bytes must stay in an explicitly named
non-UTF-8 encoding (CP1251 `.pas`/`.dfm`/`.lpi`/`.dpr`, KOI8-R, etc.). The
built-in `read`/`write`/`edit` tools re-encode through UTF-8; these tools do not.

## Tools

All tools live in the `encoding` Code Mode namespace.

| Tool | Purpose |
| --- | --- |
| `encoding_detect` | Report byte class, BOM, newline style, size. Never guesses the encoding. |
| `encoding_read` | Decode a file with the explicitly named encoding; returns LF-normalized text with a line window. |
| `encoding_edit` | Replace one exact string while preserving every other byte (BOM, CRLF, mixed newlines). |
| `encoding_write` | Encode text with the explicitly named encoding and overwrite the file atomically. |
| `encoding_fix_newlines` | Convert line endings at byte level, leaving encoding bytes untouched. |

`encoding` is the name the user stated (or a project declaration), never a guess.
`write`, `edit` and `fix_newlines` assert the `edit` permission; `read` and
`detect` assert `read`. Permission checks use the resolved file path after
following symbolic links. If that path is outside the active Location,
the tool also asserts `external_directory`.

For a focused change, prefer `encoding_edit` over `read` → `write`: it replaces
one exact string on the **raw decoded text** with no LF normalization, so the
BOM, CRLF and even mixed newlines survive byte-for-byte outside the replaced
region. `oldString`/`newString` are written with LF and converted to the file's
uniform newline style (`newline: "auto"`, the default); files with mixed
newlines require exact matches (`newline: "exact"`). One match is required
unless `replaceAll: true`. A `byte-fidelity` check aborts the edit if decoding
and re-encoding the original bytes would not be byte-identical.

## Encoding labels

Use an explicit label. WHATWG canonical labels are used, with two additions:

- `latin1` / `iso-8859-1` mean true ISO-8859-1 (byte `0x80` is U+0080), not
  WHATWG's `windows-1252` substitution.
- `us-ascii` / `ascii` mean strict 7-bit ASCII.
- `utf-16` / `unicode` are rejected as ambiguous; use `utf-16le` or `utf-16be`
  (a BOM, when present, must match).

BOMs are reported by `detect`/`read` and preserved by `write` (`bom: "keep"`,
the default). `write` refuses to silently collapse mixed newline styles and
aborts without writing if the encode/decode round-trip does not match.

`fix_newlines` refuses to rewrite a file without a BOM if its bytes can be
decoded as UTF-16LE or UTF-16BE. This can include ASCII and other text with an
even byte count. To normalize a refused file, use `encoding_read` and
`encoding_write` with its known encoding and the desired newline style.

## Install

This plugin is used straight from a local directory — no publish step or
installer is needed. OpenCode loads local plugin directories directly, and
config changes reload live.

### 1. Zero-config local discovery (simplest)

Drop (or symlink) this directory into a discovered plugins folder:

```text
.opencode/plugins/encoding/     # project-local
~/.config/opencode/plugins/     # global (all projects)
```

OpenCode auto-loads immediate plugin package directories there — no config
entry at all. A `plugins/` directory beside a project-root `opencode.jsonc`
is **not** auto-discovered; use option 2 for that layout.

### 2. Local directory via config

Add one entry to `opencode.jsonc`. Relative paths resolve **from the config
file that contains them**:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./plugins/encoding"]
}
```

`plugins` arrays from global, project and `.opencode/` configs merge rather
than replace each other, so this does not wipe unrelated settings. No restart
is needed; use `/reload` to force a full reload.

Notes:

- Configured local paths must be **directories**, not a single file.
- Put the entry in the global config if you want the plugin available in every
  project and Desktop window.
- Changes to unwatched local dependencies may need `opencode service restart`.
- Do not hand-edit config from a script: JSONC comments, `$schema` and
  unrelated settings are easy to clobber.

Verify with `opencode plugin list`, or call `encoding_detect` on a file.

## Test

Run the test suite from the repository root with the Bun runtime bundled with
OpenCode. The suite passes on Linux with OpenCode 2.2.1 (Bun 1.4.4).

```sh
BUN_BE_BUN=1 "/path/to/opencode" --bun run test
```

Replace `/path/to/opencode` with the path to the native OpenCode executable.
`npm test` on Node.js 22.16.0 fails the Windows-1252 and Windows-1253 checks
because its decoder behaves differently.
