# gentle-shell-tts

Reads the last answer of the current Gentle Shell / Pi session aloud, offline, when
you ask for it: `/gentle:tts`.

- Offline neural speech with Piper: the audio is generated on this machine, no
  service is called, and the voice follows the language of the text being read.
- On demand only. Nothing is spoken at the end of a turn, on session end or on any
  other event: speech is annoying when it is automatic, so every sound is the
  result of an explicit `/gentle:tts speak`.
- Speech is synthesized to WAV files first and those files are played in order.
  Audio never goes through a live pipe, so playback has no clicks or dropouts even
  when the synthesizer is slower than real time.
- Pause, resume and stop while it plays (pause is not available in the Linux system
  voice mode, see [docs/integration.md](docs/integration.md)).
- Everything it downloads and writes lives in one directory under the Gentle Shell
  config home, and nothing is installed system-wide.

## Requirements

| | Ubuntu / Linux | macOS |
|---|---|---|
| Audio player | `pw-play` or `paplay` (or `aplay`, `ffplay`) | `afplay` (or `ffplay`) |
| Sound server | PipeWire or PulseAudio | not applicable |
| Speech engine | Python 3.9+ with `venv` (Ubuntu package `python3-venv`) | same |
| Node.js | >= 22.19.0 | >= 22.19.0 |

The Python environment and the voice model are downloaded by the `install`
subcommand into the TTS home (about 50 MB of Python packages plus 28–77 MB per
voice). No `pip install` is run against the system Python.

## Install

The repository root *is* the Pi package: `package.json` declares
`"pi": { "extensions": ["./extensions"] }`, so both routes load the same code.

```sh
# Permanent: Pi clones it, reconciles it on every start and runs /reload
pi install git:github.com/felipejafl/gentle-shell-tts

# One invocation from a local checkout: nothing is written to settings
pi -e /absolute/path/to/gentle-shell-tts
```

`pi install` writes the declaration to `~/.pi/agent/settings.json`, or to
`.pi/settings.json` with `--local`; `pi remove <source>` drops it again. The
package is marked `private`, so it is not published to npm and has no Pi gallery
entry: `git:` and local paths are the supported sources.

## Quick start

1. Load the extension, either way shown above.

2. Run it once to see the menu:

   ```text
   /gentle:tts
   ```

3. Choose `Install or update voices` (or `/gentle:tts install`) and confirm. This
   creates the private Python environment and downloads the voice for the
   configured language.

4. Ask the assistant something, then:

   ```text
   /gentle:tts speak
   ```

## Commands

`/gentle:tts [speak|read|pause|resume|stop|voice|install|status|help]`

| Subcommand | Effect |
|---|---|
| *(none)* | Opens the menu |
| `speak`, `read` | Reads the last assistant answer of this session |
| `pause` | Pauses playback |
| `resume` | Resumes a paused playback |
| `stop` | Stops playback and cancels the rest |
| `voice` | Picks the voice used per language, or the system voice |
| `install` | Installs/updates the offline runtime and the voice |
| `status` | Backend, voice, install state, audio player, data directory |
| `help` | Usage text |

## Documentation

Full reference — loading options, settings fields, voice catalog, data layout,
isolated trial, troubleshooting and programmatic integration from another agent:
[docs/integration.md](docs/integration.md).

Tests:

```sh
node --experimental-strip-types --test tests/*.test.ts
```
