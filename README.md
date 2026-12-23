# opencode-encoding-plugin

OpenCode plugin for reading, editing, and writing source files whose bytes must
stay in an explicitly named non-UTF-8 encoding (CP1251 `.pas`/`.dfm`/`.lpi`/`.dpr`,
KOI8-R, Windows-1252, ISO-8859-*, UTF-16LE/BE, etc.).

OpenCode's built-in `read`/`write`/`edit` tools assume UTF-8 and can corrupt
legacy files or strip BOMs. These tools keep the file's bytes in the declared
encoding, never guess encodings, and verify round-trip fidelity before writing.

## Why this plugin?

- **Explicit-only, zero guessing** — never relies on statistical charset
  detection that can misclassify short files or confuse single-byte code pages
  (`windows-1251` vs `koi8-r` vs `iso-8859-5`, `windows-1252` vs `iso-8859-1`).
- **Byte-faithful edits** — `encoding_edit` verifies both encode/decode
  round-trip and original-byte fidelity before touching disk, preserving BOMs,
  CRLF, and even mixed newlines outside the replaced region.
- **Direct writes** — update existing files in place, preserving file identity
  and hard links without creating temporary files.
- **Native OpenCode permissions** — resolves symlinks first and enforces
  OpenCode's built-in `read`, `edit`, and `external_directory` permission
  checks using the resolved target.
- **Zero runtime dependencies** — uses only built-in runtime APIs (`node:fs`,
  `node:path`, WHATWG `TextDecoder`) alongside `@opencode/plugin`.

## Tools

All tools live in the `encoding` Code Mode namespace.

| Tool | Purpose |
| --- | --- |
| `encoding_detect` | Report byte class, BOM, newline style, and size. Never guesses the encoding. |
| `encoding_read` | Decode a file with the explicitly named encoding; returns LF-normalized text with a line window. |
| `encoding_edit` | Replace one exact string while preserving every other byte (BOM, CRLF, mixed newlines). |
| `encoding_write` | Encode text with the explicitly named encoding and write directly to the file. |
| `encoding_fix_newlines` | Convert line endings and preserve all other bytes. Optionally specify UTF-8 or a single-byte encoding. |

`encoding` is the name the user stated (or a project declaration), never a guess.

### Permissions

`write`, `edit`, and `fix_newlines` require `edit`. Both `read` and `detect`
require `read`. The plugin resolves symbolic links before checking permissions,
including links in the parent directories of new files.

Within the active Location or its project, rules match paths relative to the
Location, with forward slashes. For example, from `repo/app`, the rule
`secrets/*` matches `repo/app/secrets/key.txt`, and a sibling project file
uses `../shared/utils.pas`. If the project directory is missing from the
Location data or is a filesystem root, only the Location counts as internal.

For external files, the plugin first checks `external_directory` against
the resolved parent directory pattern (for example, `C:/shared/*`).
Choosing **Always allow** saves that pattern for the current OpenCode
project. It covers the directory and its subdirectories. A one-time
approval applies only to the current request.

The plugin still checks `read` or `edit` separately against the absolute
file path. Saved approvals for these actions remain file-specific.

### How writes work

Input and output files are limited to 16 MiB. If the final bytes, including
the BOM and converted line endings, exceed that limit, the tool returns
`file-too-large` before creating or overwriting the file.

All three modifying tools return `changed=no` and skip the write if the
final bytes match the existing file. An unchanged edit reports zero
replacements. Creating a file, even an empty one, returns `changed=yes`.

The plugin follows the same local write strategy as OpenCode's built-in
`write` and `edit` tools. It writes validated bytes directly to the
authorized path.
An existing file must be writable. Every hard link to it sees the change,
including links outside the project. An interruption or I/O error during
a write can leave the file empty or partially written.

After authorization, the plugin reads, modifies and writes synchronously.
Overlapping plugin edits on the same event loop run in sequence. The plugin
doesn't share OpenCode's internal path locks. Built-in tools, editors and
other processes can still overwrite changes.

For a focused change, prefer `encoding_edit` over `read` -> `write`: it replaces
one exact string on the **raw decoded text** with no LF normalization, so the
BOM, CRLF, and even mixed newlines survive byte-for-byte outside the replaced
region. `oldString`/`newString` are written with LF and converted to the file's
uniform newline style (`newline: "auto"`, the default); files with mixed
newlines require exact matches (`newline: "exact"`). One match is required
unless `replaceAll: true`. A `byte-fidelity` check aborts the edit if decoding
and re-encoding the original bytes would not be byte-identical.

## Encoding labels & support

Use an explicit label. WHATWG canonical labels are used, with three rules:

- `latin1` / `iso-8859-1` mean true ISO-8859-1 (byte `0x80` is U+0080), not
  WHATWG's `windows-1252` substitution.
- `us-ascii` / `ascii` mean strict 7-bit ASCII.
- `utf-16` / `unicode` / `ucs-2` are rejected as ambiguous; use `utf-16le` or
  `utf-16be` (a BOM, when present, must match).

Supported encodings:

- **Reading (`encoding_read`)**: all WHATWG encodings supported by the runtime's
  `TextDecoder`, plus strict `iso-8859-1` and `us-ascii`.
- **Writing & editing (`encoding_write`, `encoding_edit`)**: `utf-8`,
  `utf-16le`, `utf-16be`, `iso-8859-1`, `us-ascii`, and all 29 WHATWG
  single-byte code pages (`windows-1250`–`windows-1258`, `windows-874`,
  `koi8-r`, `koi8-u`, `ibm866`, `iso-8859-2`–`iso-8859-16`, `macintosh`,
  `x-mac-cyrillic`, `x-user-defined`). Multi-byte legacy encodings (such as
  `shift_jis`, `gbk`, `big5`, `euc-jp`) are intentionally refused for writing
  (`not-supported`).

BOMs are reported by `detect`/`read` and preserved by `write` (`bom: "keep"`,
the default). `write` refuses to silently collapse mixed newline styles and
aborts without writing if the encode/decode round-trip does not match.

If the first text bytes would be mistaken for a BOM, writes and edits
return `bom-conflict`. To preserve a leading U+FEFF as text, write with an
explicit matching BOM. For intentional legacy bytes that resemble a
different encoding's BOM, use `force: true` when writing and reading them.
When overwriting an existing mismatched signature, also specify `bom: "none"`
to treat the prefix as part of the supplied text.

When converting encodings, `newline: "keep"` uses the source file's line
endings. If the source looks like UTF-16 but lacks a BOM or cannot be
decoded, `detect` reports `newlines=unknown`. Choose `crlf`, `lf` or `cr`
explicitly when writing.

### Converting line endings

When the user or project specifies UTF-8 or a supported single-byte encoding,
pass it to `fix_newlines`. The tool validates the bytes and preserves the BOM
and every byte outside line endings.

```js
encoding.fix_newlines({ path: "unit.pas", to: "crlf", encoding: "windows-1251" })
```

Without `encoding`, the tool refuses to change BOM-less files that also
decode as UTF-16LE or UTF-16BE. This includes all even-length ASCII text.
For example, converting `abc\ndef\n` to CRLF requires a known encoding such
as `us-ascii`. A request for LF already matches and returns `changed=no`.

A declaration skips only this ambiguity check. Never guess the encoding.
Even a valid decode cannot prove which encoding produced the bytes.
Invalid declarations and malformed input fail even when no change is needed.
The tool rejects conflicting BOMs, binary-looking data and NUL bytes.
For UTF-16, use `encoding_read` and `encoding_write` with the known byte order.

## Install

### 1. From GitHub

Install via the OpenCode CLI:

```sh
opencode plugin add github:AlexanderMuzalev/opencode-encoding-plugin
```

Or reference it directly in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:AlexanderMuzalev/opencode-encoding-plugin"]
}
```

### 2. Zero-config local discovery

Drop (or symlink) a local checkout into a discovered plugins folder:

```text
.opencode/plugins/encoding/     # project-local
~/.config/opencode/plugins/     # global (all projects)
```

OpenCode auto-loads immediate plugin package directories there — no config
entry is needed. A `plugins/` directory beside a project-root `opencode.jsonc`
is **not** auto-discovered; use option 3 for that layout.

### 3. Local directory via config

Add one entry to `opencode.jsonc`. Relative paths resolve **from the config
file that contains them**:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./plugins/encoding"]
}
```

`plugins` arrays from global, project, and `.opencode/` configs merge rather
than replace each other, so this does not wipe unrelated settings. No restart
is needed; use `/reload` to force a full reload.

Notes:

- Configured local paths must be **directories**, not a single file.
- Put the entry in the global config if you want the plugin available in every
  project and Desktop window.
- Changes to unwatched local dependencies may need `opencode service restart`.
- Do not hand-edit config from a script: JSONC comments, `$schema`, and
  unrelated settings are easy to clobber.

Verify with `opencode plugin list`, or call `encoding_detect` on a file.

## Instructing OpenCode to use this plugin

Installing the plugin registers the `encoding_*` tools, but OpenCode will still
use its built-in `read`/`edit`/`write` tools unless you tell the agent which
files require a specific encoding.

### Project-level `AGENTS.md` (recommended)

Add a section like this to your repository's `AGENTS.md` (adjust the extensions
and encoding label for your codebase — this example targets Delphi/Lazarus
Pascal sources in CP1251):

```markdown
## File encodings

Pascal source files (`*.pas`, `*.dfm`, `*.lpi`, `*.dpr`) in this repository are
encoded in `windows-1251` (CP1251) with CRLF line endings.

- **Never** use the built-in `read`, `edit`, or `write` tools on `*.pas`,
  `*.dfm`, `*.lpi`, or `*.dpr` files — they re-encode through UTF-8 and corrupt
  non-ASCII text.
- Use `encoding_read` with `encoding: "windows-1251"` to inspect them.
- Prefer `encoding_edit` with `encoding: "windows-1251"` for targeted changes
  so BOMs, CRLF, and untouched bytes are preserved verbatim.
- Use `encoding_write` with `encoding: "windows-1251"` only when creating a new
  file or rewriting an entire file.
- If a file's encoding is unknown or `encoding_detect` reports an unexpected
  byte class or BOM, stop and ask the user — never guess an encoding.
- Do not call `encoding_fix_newlines` unless the user explicitly asks to
  normalize line endings.
```

### Agent system prompt / `opencode.jsonc`

If you want to enforce the rule inside a dedicated agent prompt (or globally in
your OpenCode config), add an instruction block to your agent's system prompt
file (for example `.opencode/agents/pascal.md`) or reference an instructions
file in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "instructions": ["./encoding-rules.md"]
}
```

Or in a custom agent system prompt:

```markdown
When working with legacy non-UTF-8 files (such as `.pas`, `.dfm`, `.lpi`,
`.dpr` in `windows-1251`):
1. Check unfamiliar files with `encoding_detect` first.
2. Always use `encoding_read`, `encoding_edit`, and `encoding_write` with the
   explicitly declared encoding instead of the built-in `read`/`edit`/`write`
   tools.
3. Prefer `encoding_edit` over `encoding_write` for localized edits.
4. Never guess a file's encoding or pass `force: true` without explicit user
   confirmation.
```

## Test

Run the test suite from the repository root with Bun (including the Bun runtime
bundled with OpenCode):

```sh
# With standalone Bun:
bun --bun run test

# Or with the Bun runtime bundled in OpenCode:
BUN_BE_BUN=1 "/path/to/opencode" --bun run test
```

Replace `/path/to/opencode` with the path to the native OpenCode executable.
The suite also passes with `npm test` on recent Node.js versions (e.g. Node 26),
while older Node.js builds such as 22.16.0 fail the Windows-1252 and
Windows-1253 checks due to ICU decoder differences.

## Authorship & License

All code in this repository was AI-generated.

Released under the [BSD Zero Clause License (`0BSD`)](LICENSE).
