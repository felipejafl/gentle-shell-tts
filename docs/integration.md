# gentle-shell-tts — integration and reference

## What it is

`gentle-shell-tts` is an external Gentle Shell / Pi extension. It adds one command,
`/gentle:tts`, that reads the last assistant answer of the current session aloud
with a local neural voice (Piper), and lets the user pause, resume and stop that
playback. It also has a fallback mode that uses the operating system voice.

Mental model, in one line:

> **synthesize to WAV files ahead, play them in order, never a live pipe.**

Each sentence becomes a finished WAV file in a temporary directory before it is
handed to the audio player, and playback only starts once a couple of sentences
already exist. That is why there are no clicks: a live audio pipe underruns
whenever synthesis is slower than playback, and every underrun is audible. Here
the player always receives a complete file.

Nothing is spoken automatically. The extension factory registers a command and a
shutdown hook and does nothing else: no process, socket or file is touched until
the first `speak`, and `session_shutdown` releases the children.

## Requirements and platform matrix

| | Ubuntu / Linux | macOS |
|---|---|---|
| Audio player (required, first found on `PATH` wins) | `pw-play`, then `paplay`, then `aplay -q`, then `ffplay -nodisp -autoexit -loglevel quiet` | `afplay`, then `ffplay -nodisp -autoexit -loglevel quiet` |
| Sound server | PipeWire or PulseAudio (the player needs a reachable socket) | not applicable |
| Runtime directory | `XDG_RUNTIME_DIR` containing `pipewire-0` or `pulse/native`; solved automatically, see below | not applicable |
| Python | 3.9+ with `venv` and `pip` (Ubuntu package `python3-venv`) | 3.9+ with `venv` |
| Speech engine | `piper-tts==1.8.0` installed into a private venv in the TTS home | same |
| System-voice backend | `spd-say -w -l <language>` (speech-dispatcher) | `say` |
| Node.js | >= 22.19.0 | >= 22.19.0 |

Optional pieces:

- `ffplay` is used only when no other player is found; it is never required.
- `spd-say` / `say` are only used by the `system` backend. The `piper` backend does
  not need them.
- The system backend is not probed before use: if `spd-say` / `say` is missing, the
  spawn fails and the command reports `Playback failed: …`.

`XDG_RUNTIME_DIR` handling: a process that was not started from the desktop
session often does not inherit it, and the player then fails with "Host is down".
The extension looks for the first of `XDG_RUNTIME_DIR` or `/run/user/<uid>` that
contains a `pipewire-0` or `pulse/native` socket **and** is a real directory owned
by the current user without group or world write permission, then passes that
value to the player as `XDG_RUNTIME_DIR`. A world-writable location such as `/tmp`
is never trusted, because a fake socket there could capture the audio. When the
variable had to be filled in, `/gentle:tts status` shows the note
`XDG_RUNTIME_DIR set to <dir> for audio playback`. When no trusted socket is
found, status shows `no PipeWire or PulseAudio socket found` and the player is
still selected, so the failure appears on the first playback attempt.

## Loading it

Three ways, each with a different effect on disk.

### 1. External extension directory, one invocation

```sh
pi -e /absolute/path/to/gentle-shell-tts
```

A directory is loaded through normal package discovery, and this package declares
its entry point in `package.json`:

```json
"pi": { "extensions": ["./extensions"] }
```

It writes nothing: no settings entry, no copy of the directory. Use it to try the
extension or to run it from a checkout.

### 2. Permanent setup through `pi install`

```sh
pi install /absolute/path/to/gentle-shell-tts

# or from the repository itself: Pi clones it and reconciles the checkout on start
pi install git:github.com/felipejafl/gentle-shell-tts
```

This adds the package declaration to the Pi settings file — `~/.pi/agent/settings.json`
for a personal install, or `.pi/settings.json` with `--local` / `-l` — and loads it
at every start. A local path is resolved in place, not copied; a `git:` source is
cached under the Pi agent directory and reset to the configured branch or ref.
Nothing else changes on disk, and `pi remove <source>` removes the declaration
again. The repository root is the package, so a `git:` source needs no
subdirectory: `package.json`, `extensions/` and `lib/` sit at its root.

### 3. Isolated Gentle Shell home

```sh
gentle-shell --home /tmp/gentle-trial
```

A custom agent home: for that run the launcher exports `PI_CODING_AGENT_DIR=<path>`,
so Pi settings, sessions and caches live under `/tmp/gentle-trial` instead of the
default home and the user's real Gentle Shell configuration is untouched.

The TTS home is derived from the environment, in the order `GENTLE_TTS_HOME` →
`GENTLE_PI_CONFIG_HOME/tts` → `PI_CODING_AGENT_DIR/tts` → `~/.pi/gentle-ai/tts`
(see the data layout section). Consequence to keep in mind: a `GENTLE_PI_CONFIG_HOME`
that is already exported takes precedence over `PI_CODING_AGENT_DIR`, so with it set
the TTS data stays in `<GENTLE_PI_CONFIG_HOME>/tts` even under `--home`. Unset it, or
use `GENTLE_TTS_HOME`, when the trial must not share voices or the venv with the real
installation.

### Tested invocation

`/gentle:tts` was exercised on Ubuntu in this environment by loading the package as
an extension directory (`pi -e <abs path>`) inside an isolated Gentle Shell home
with `GENTLE_TTS_HOME` pointing at a trial directory. `pi install` and
`gentle-shell --home` are documented from the host's own CLI contract, not from a
run on this machine.

## Commands

Command name: `gentle:tts`, invoked as `/gentle:tts`.

```text
Usage: /gentle:tts [speak|pause|resume|stop|voice|install|status|help]
  speak   read the last assistant answer aloud (alias: read)
  pause   pause the current playback
  resume  resume the paused playback
  stop    stop the current playback
  voice   choose the voice used for each language
  install download the offline runtime and the configured voices
  status  show backend, voice, install state and audio output
  help    show this help
```

| Invocation | What it does | What it reports |
|---|---|---|
| `/gentle:tts` | Opens a selection menu: speak, pause or resume, stop, choose voice, install, status | The result of the chosen entry, in the notification area |
| `/gentle:tts speak` or `/gentle:tts read` | Extracts the last assistant text of the session branch, sanitizes it, synthesizes and plays it; the footer status key `gentle-shell-tts` shows `Preparing speech…` while it works | `No assistant answer in this session yet.` (nothing to read), `Read N sentence(s) with <voice>` (plus the backend note when there is one), `Nothing to read in the last answer.`, `Voice "<id>" is not installed. Run /gentle:tts install.`, `No offline voice for language "<lang>". …`, `No audio player found. Install one of: pw-play, paplay, aplay (Linux) or use macOS afplay.`, `Playback failed: <detail>`, `Stopped.` |
| `/gentle:tts pause` | Sends the pause signal to the running player | `Paused.`, `Nothing is being read.`, or `This player cannot pause; use stop.` |
| `/gentle:tts resume` | Continues a paused player | `Resumed.` or `Playback is not paused.` |
| `/gentle:tts stop` | Kills the player, drops the queue and cancels the synthesizer | `Stopped.` or `Nothing is being read.` |
| `/gentle:tts voice` | Asks for a language, then for a voice of that language, and writes the choice to `settings.json`. `System voice (no download)` switches `backend` to `system` | `Voice for "<lang>" set to <id>.` / `Using the system voice for every language.` |
| `/gentle:tts install` | Confirms the voices, their model sizes and the Python package, then installs the runtime and downloads every target voice: one per language with a configured voice, or the fallback language default when nothing is configured | `Ready (<runtime>). Voices: <id>: downloaded, <id2>: already present.`, `Install failed: <detail>`, or the note that no pinned offline voice exists for a target language |
| `/gentle:tts status` | Backend, language (with the detected language when it is `auto`), voice, runtime installed, voice installed, audio player, playback state, data directory, and the audio note if any | The multi-line status block |
| `/gentle:tts help` | Prints the usage text | Usage |
| anything else | Falls back to the usage text | Usage, as a warning |

Details that follow from the implementation:

- Only the first whitespace-separated word is read, so `/gentle:tts speak now` is
  the same as `/gentle:tts speak`.
- `help` lists every subcommand, including the `read` alias.
- `status` reports the audio player the selected backend would use: the neural
  player (`pw-play`, `paplay`, `aplay`, `afplay`, …) with `backend: "piper"`, and
  the system player (`spd-say` / `say`) with `backend: "system"`.
- With no UI (print, JSON or RPC mode), `/gentle:tts` and `/gentle:tts help` print
  the usage instead of opening the menu, and `voice` and `install` — which need a
  selection dialog and a confirmation — print the usage with a note instead of
  failing. The other subcommands report through `ui.notify` and work in every mode.
- **Nothing ever speaks without an explicit invocation.** There is no turn-end,
  session-start or session-end speech path anywhere in the extension.

## Playback semantics

| Action | `piper` backend (Linux and macOS) | `system` backend on macOS (`say`) | `system` backend on Linux (`spd-say`) |
|---|---|---|---|
| speak | Synthesizes the sanitized text into per-sentence WAV files in `/tmp/gentle-tts-*` and plays them one by one; starts once `lookahead` files are buffered | Writes the text to an owner-only temporary file and runs `say -f <file>` | Feeds the text on stdin to `spd-say -e -w -l <language>` |
| pause | `SIGSTOP` to the current player process; the queue waits between files | `SIGSTOP` to the `say` child, so pause works | **Not available.** The player is declared without signal control, so pause answers `This player cannot pause; use stop.` |
| resume | `SIGCONT` to the paused player | `SIGCONT`, works | Not available (nothing was paused) |
| stop | `SIGKILL` to the player, the queue is abandoned and the worker request is cancelled | `SIGKILL` to `say`, which ends the audio | `SIGKILL` to the `spd-say` client; the extension sends no SSIP cancel to speech-dispatcher, so the dispatcher decides what happens to the rest of the queued text |
| temporary files | Removed when the speak ends, stops or fails | The text file (mode 0600) is removed after playback, on stop and on error | none |
| `lengthScale` | Applied to synthesis | Ignored (the OS voice has no speed setting here) | Ignored |

Honest limitation: **on Linux the system backend has no pause.** `spd-say` is a
client of speech-dispatcher, not a process that produces the audio itself, so
stopping it with a signal cannot pause the sound. `stop` is the only control
there. On macOS, `say` owns the audio, so pause and resume behave like the default
backend.

Neither system backend ever receives the answer text as a command-line argument:
the text stays out of the process list and an answer that begins with a token like
`-5` is spoken literally instead of being parsed as an option.

Pause and resume are per file: the state machine pauses the running player and also
holds the queue, so after a resume the next sentence starts normally.

One speak at a time: a second `/gentle:tts speak` while one is playing is refused
with `Already reading; stop it first.` It touches neither the running playback nor
the worker, because two queues sharing one player would interleave their files and
`stop` would only end one of them. After `stop`, that refusal can last for the
short window (at most about two seconds) in which the first speak is still
unwinding its cancel.

## Settings reference

File: `<TTS home>/settings.json`. Schema identifier: `gentle-shell-tts.settings/v1`.

| Field | Type | Default | Effect |
|---|---|---|---|
| `schema` | string | `"gentle-shell-tts.settings/v1"` | Version marker; rewritten on every write |
| `backend` | `"piper"` \| `"system"` | `"piper"` | `piper`: offline neural voices. `system`: the OS voice (`say` on macOS, `spd-say` on Linux). Any other value falls back to `piper` |
| `language` | string | `"auto"` | Language to read with. `"auto"` detects the language of the text (stopword and diacritic scoring, threshold 0.4); any other value pins the language, e.g. `"es"` |
| `fallbackLanguage` | string | `"es"` | Language used when detection is `auto` and not confident enough. `install` prepares the voice of every language present in `voices`, and this language default only when `voices` is empty |
| `voices` | object (language → catalog voice id) | `{}` | Pins a voice per language, e.g. `{"es": "es_ES-davefx-medium"}`. Empty means "use the catalog default". An id whose catalog entry has a different language is ignored |
| `lengthScale` | number 0.5–2 | `1` | Piper speed: below 1 is faster, above 1 is slower. Out-of-range or non-numeric values fall back to `1` |
| `maxChars` | number 200–40000 | `6000` | Upper bound on the characters read. Text beyond it is dropped, cut at a sentence boundary when possible. Out-of-range values fall back to `6000` |
| `chunkChars` | number 60–2000 | `320` | A sentence piece is never longer than this; longer sentences are cut at a comma or a space. Out-of-range values fall back to `320` |
| `skipCodeBlocks` | boolean | `true` | `true` drops fenced code blocks instead of reading them; only the literal `false` reads them |
| `lookahead` | number 1–4 | `2` | How many sentence files are buffered before playback starts. `1` starts playback immediately on the first file. Out-of-range values fall back to `2` |

Write and parse behaviour:

- **Atomic, owner-only write.** The file is written to `settings.json.tmp-<pid>` in
  the same directory with mode `0600`, then renamed over the target. A failure
  removes the temporary file and rethrows.
- **Tolerant parse.** A missing file, unreadable file, invalid JSON or non-object
  root yields the full defaults. On a readable object, each unusable field falls
  back to its own default instead of failing the whole file; unusable entries in
  `voices` are dropped one by one.
- Every write re-emits the schema string, so a hand-edited `schema` is normalized.

## Voice catalog

Every voice is pinned by download URL, byte size and SHA-256 in
`lib/voice-catalog.ts`. The installer refuses anything that does not match.

| id | Language | Label | Quality | Size |
|---|---|---|---|---|
| `es_MX-claude-high` | es | Spanish, Latin America (female, high quality) | high | 63.1 MB |
| `es_MX-ald-medium` | es | Spanish, Latin America (male) | medium | 63.2 MB |
| `es_ES-carlfm-x_low` | es | Spanish, Spain (male, fastest) | x_low | 28.1 MB |
| `es_ES-davefx-medium` | es | Spanish, Spain (male) | medium | 63.2 MB |
| `es_ES-sharvard-medium` | es | Spanish, Spain (female) | medium | 76.8 MB |
| `en_US-lessac-medium` | en | English (US, female) | medium | 63.2 MB |

The `install` confirmation dialog rounds these sizes to whole megabytes.

Default per language:

1. If `voices[language]` names a catalog entry of that language, that entry wins.
2. Otherwise the highest-quality catalog entry for the language, ranked
   `high` > `medium` > `low` > `x_low` (ties keep catalog order).
3. A language with no catalog entry has no neural voice, and speaking reports
   `No offline voice for language "<lang>". Choose the system voice backend or install one.`

**The Spanish default is `es_MX-claude-high`** (63.1 MB, high quality, Latin
American female). The English default is `en_US-lessac-medium`.

Detection understands more languages than the catalog can speak: `es`, `en`, `pt`,
`fr`, `de`, `it` are scored, but only `es` and `en` have voices. A detected
Portuguese answer therefore needs the `system` backend until a voice is added to
the catalog.

### Pinning a new voice

1. Download `<voice>.onnx` and `<voice>.onnx.json` from the rhasspy `piper-voices`
   repository and verify them by hand.
2. Compute the SHA-256 of both files and the exact byte size of the model.
3. Add an entry to `PINNED` in `lib/voice-catalog.ts` with `id`, `language`,
   `label`, `quality`, `path`, `modelSha256`, `modelBytes`, `configSha256`.
4. Add a test case for the new default, and keep the existing test that every
   catalog voice has a 64-hex digest and a pinned size.

Digests and sizes are mandatory: the downloader writes to `<file>.part-<pid>`,
hashes while streaming, aborts when the received size exceeds the pinned size,
deletes the temporary file on a size or digest mismatch, and only then renames it
into place. The config JSON is checked by digest and has no pinned size.

## Data layout

The TTS home is resolved without touching the filesystem, in this order:

1. `GENTLE_TTS_HOME` — used as the home itself.
2. `GENTLE_PI_CONFIG_HOME` + `/tts`.
3. `PI_CODING_AGENT_DIR` + `/tts`.
4. `~/.pi/gentle-ai/tts`.

Everything the extension owns lives under that home:

| Path | Contents |
|---|---|
| `settings.json` | The settings above (mode `0600`, written atomically) |
| `install.json` | Install marker: schema, pinned Piper version, install timestamp, per-voice digests and sizes |
| `pip-cache/` | `XDG_CACHE_HOME` for the one pip run, so no package cache lands in `~/.cache/pip` |
| `venv/` | Private Python virtual environment created with `python3 -m venv`; `venv/bin/python` and `venv/bin/pip` are used for everything |
| `voices/` | `<voice-id>.onnx` and `<voice-id>.onnx.json`, published only after verification |

There is no log file and no cache directory: the layout has none, and the worker
keeps only its last 40 stderr lines in memory, surfaced in the worker-exit error.

Per-speech temporary state:

- A fresh directory `/tmp/gentle-tts-*` (created with `os.tmpdir()`, so `TMPDIR` is
  honoured) holds one WAV per sentence: `s0000.wav`, `s0001.wav`, …
- The directory is removed when the speak finishes, is stopped or fails. After a
  stop it survives until the worker acknowledges the cancel (bounded at about two
  seconds), so a sentence still being written is never cut in half.
- Nothing else is written outside the TTS home and that temporary directory.

## Isolated trial

`GENTLE_TTS_HOME` overrides the whole TTS home, which is how the package itself was
verified without touching the real configuration:

```sh
# a private, throw-away instance with its own settings, venv and voices
GENTLE_TTS_HOME=/tmp/tts-trial pi -e /absolute/path/to/gentle-shell-tts
```

Then, inside that session:

```text
/gentle:tts install
/gentle:tts speak
```

What the override isolates: `settings.json`, `install.json`, the Python venv and
the downloaded voices — a separate install there does not reuse or modify the
normal one, and deleting the trial directory removes all of it. It does **not**
isolate the Pi session, the Pi settings file or the audio device, and it does not
change the global Gentle Shell config. Combine it with an isolated Gentle Shell home
if the session history must stay separate too.

## Troubleshooting

**No audio player found.** The command answers `No audio player found. Install one
of: pw-play, paplay, aplay (Linux) or use macOS afplay.` Install PipeWire tools
(`pipewire-bin` provides `pw-play`) or PulseAudio utilities (`pulseaudio-utils`
provides `paplay`), or `ffplay` as a last resort. The player is looked up on `PATH`
as inherited by the process; a player that exists only in an interactive shell's
`PATH` is not found.

**`XDG_RUNTIME_DIR` is missing or wrong.** Symptoms are `aplay: … Host is down`, a
player that exits non-zero, or `Playback failed: …`. A process started by an agent
or a service usually does not inherit the desktop session's runtime directory. The
extension resolves it from the live PipeWire or PulseAudio socket and passes it to
the player, and `status` shows the note when it had to fill it in. If it reports
`no PipeWire or PulseAudio socket found`, no sound server is running for this user
(log in to the desktop session, or start PipeWire or PulseAudio), and no
environment fix will help.

**`python3 -m venv` is missing.** The install fails with `could not create the
Python environment; install python3 with venv support (Ubuntu: python3-venv)`.
On Ubuntu install `python3-venv` (and `python3-pip` if pip is not bootstrapped);
on macOS the usual `python3` from the developer tools already has `venv`.

**Digest or size mismatch on download.** The message is `size mismatch for <url>:
expected N bytes, received M` or `digest mismatch for <url>: expected …, received …`,
and the partial file is deleted. Causes: a truncated download, a proxy or captive
portal rewriting the response, or a changed upstream file. Retry; if it persists,
the pinned digest in the catalog no longer matches the published file and the
catalog entry must be re-verified rather than the check bypassed.

**The worker exits.** Every request is cancelled and the pending `speak` returns
`Playback failed: tts worker exited (<code>): <last stderr lines>`, or the error the
worker reported in JSON, for example `voice model not found: …`. The next `speak`
starts a new worker. A voice model is loaded once per worker process and reused for
later answers, so that load cost is paid once per session rather than per sentence.

**A machine slower than real time.** Piper is run ahead of playback instead of
streaming to the player: sentence files are synthesized while the previous ones
play, and playback starts only after `lookahead` files exist. If it still
stutters, raise `lookahead` to 3 or 4 (more latency before the first sound, fewer
gaps), or lower `chunkChars` so each file is shorter.

**Nothing to read.** `No assistant answer in this session yet.` means the branch
has no assistant message with text (tool-call-only and thinking-only messages are
skipped). `Nothing to read in the last answer.` means the sanitizer removed
everything: the answer was only a code block and `skipCodeBlocks` is `true`, only
URLs, only markup, or the text was entirely beyond `maxChars`. Set
`skipCodeBlocks: false` to read code blocks, or raise `maxChars`.

**It reads the wrong language.** With `language: "auto"` a short answer may not
score above the 0.4 threshold and falls back to `fallbackLanguage`. Pin
`language` to the language you actually want, or change `fallbackLanguage`.

## Integrating from another agent

Two supported routes.

### (a) Load the extension and invoke the command

```sh
pi -e /absolute/path/to/gentle-shell-tts
```

Then drive it exactly as a user would: `/gentle:tts speak` reads the last assistant
answer of the session, `/gentle:tts pause`, `/gentle:tts resume`,
`/gentle:tts stop`, `/gentle:tts status`. This is the route to use when the caller
already runs inside a Pi/Gentle Shell session: the extension resolves the TTS home,
the audio plan and the worker for you, and `session_shutdown` disposes everything.

### (b) Import `TtsController` directly

Use this when the caller is another process or extension that has its own text and
its own lifecycle. `TtsController` needs no UI: it takes `TtsPaths` and returns
structured outcomes.

```ts
import { TtsController } from "/absolute/path/to/gentle-shell-tts/lib/controller.ts";
import { resolveTtsHome, ttsPaths } from "/absolute/path/to/gentle-shell-tts/lib/home.ts";
import { readSettings } from "/absolute/path/to/gentle-shell-tts/lib/settings.ts";

const home = resolveTtsHome(process.env);
const paths = ttsPaths(home, "/absolute/path/to/gentle-shell-tts/scripts/tts-worker.py");

const controller = new TtsController({ paths });
const settings = readSettings(paths.settings);

const outcome = await controller.speak("Hola, esta es una prueba.", settings);
if (!outcome.ok) {
  console.error(outcome.message); // e.g. run /gentle:tts install first
}

controller.pause();   // { ok, message }
controller.resume();  // { ok, message }
controller.stop();    // { ok, message }
controller.dispose(); // release the worker and the player
```

Facts this route depends on:

- The imports are `.ts` sources, so the host must run them with type stripping
  (Pi's own loader does; plain Node needs `--experimental-strip-types`, Node 22.6+).
- The only required constructor field is `paths`; `env`, `platform`, `worker`,
  `spawnPlayback`, `resolvePlan`, `runtimeInstalled`, `voiceInstalled`, `onState`
  and `debug` are optional injection points (used by the tests to avoid spawning
  anything).
- The worker is spawned with `paths.venvPython` and `paths.workerScript`, so the
  runtime and a voice must already be installed in that TTS home — `/gentle:tts
  install` creates both. `speak` does not install anything; it returns
  `Voice "<id>" is not installed. Run /gentle:tts install.` instead.
- `speak(text, settings)` is awaited and resolves when playback ends, is stopped or
  fails; it returns `{ ok, message, sentences, language, voice }`. Nothing starts
  before the first `speak` call: no process, socket or file.
- `pause()`, `resume()`, `stop()` return `{ ok, message }` and are safe to call at
  any time; before the first `speak` they answer `Nothing is being read.` /
  `Playback is not paused.`
- `dispose()` must be called on shutdown. It stops the player, kills the worker and
  clears state, and it is safe to call more than once. A later `speak` on the same
  controller starts a new worker.
- `controller.state` is `"idle"`, `"speaking"` or `"paused"`, and
  `controller.readiness(settings, text)` returns the same information the `status`
  command shows.
- A relative or absolute import path is required because the package is private and
  not published; loading it with `pi -e` resolves `package.json`'s
  `pi.extensions` entry instead.

## Verification status

Exercised on Ubuntu in this environment during the development of the package:

- Real Piper synthesis with `piper-tts 1.8.0` in the private venv, using the
  digest-verified `es_MX-claude-high` voice.
- Real playback of the synthesized WAV files through `pw-play`, with the runtime
  directory resolved from the live PipeWire socket.
- Pause, resume and stop during a real playback.
- `digest-verified install`: the downloader's size and SHA-256 checks, and the
  install marker.
- An isolated instance (`GENTLE_TTS_HOME` plus a separate Gentle Shell home) with
  its own settings, venv and voices, so the global install was not touched.
- The unit suite: `node --experimental-strip-types --test tests/*.test.ts`, 54 tests,
  all passing in this environment at the time of writing. These tests never spawn a
  real player, worker or network request; they use injected fakes and temporary
  directories. `tests/regression.test.ts` pins the defects an independent
  verification found: overlapping speaks, uncapped config downloads, unpinned pip
  arguments, the stop/cancel race, leaked worker events and orphaned downloads.

**Not exercised**, and therefore not claimed:

- macOS in any form: no `pkg`/`brew` install path, no `afplay` playback, no `say`
  system-voice run, no `SIGSTOP`/`SIGCONT` against `say`, no runtime-directory
  behaviour (not applicable there).
- Any other Linux distribution, desktop or sound-server configuration.
- The `system` backend on Linux beyond the argument construction: `spd-say` pause is
  unavailable by design, and the behaviour of `stop` against speech-dispatcher was
  not measured on this machine.
- `pi install` and `gentle-shell --home` as actual invocations; they are documented
  from the host CLI contract and from the code that derives the TTS home.
- A machine slower than real time: the lookahead is implemented and unit-tested
  through fakes, but no deliberately slowed synthesizer was measured.

## Testing

```sh
node --experimental-strip-types --test tests/*.test.ts
```

The isolated end-to-end check is separate, and it does play audio through the
machine speakers:

```sh
node --experimental-strip-types scripts/smoke.ts
```

It creates a throwaway `mkdtemp` directory as `GENTLE_TTS_HOME`, installs the runtime
and a voice there, and drives the real controller, worker and player, so the global
Gentle Shell config and session are never read or written. It exits non-zero on the
first failed assertion.

The unit suite is `node:test` with injected fakes: no audio, no child process, no
network, and every temporary directory is created under the system temp directory
and removed afterwards. Coverage:

- `sanitize.test.ts` — Markdown to prose (headings, lists, tables, links, URLs,
  emphasis, rules), code blocks skipped or read, terminal punctuation, the
  `maxChars` cut at a sentence boundary, sentence splitting on punctuation and long
  pieces cut on commas, empty pieces dropped.
- `last-response.test.ts` — the newest assistant message with text wins, tool-only
  messages are skipped, multiple text parts are joined, plain string content is
  accepted, no assistant message yields `null`.
- `language.test.ts` — Spanish and English detection, diacritics alone, no signal,
  a pinned language overriding detection, `auto` with the confidence threshold and
  the fallback.
- `settings.test.ts` — tolerant per-field parse, atomic owner-only round-trip, a
  missing file yielding defaults, TTS home resolution (override, config home,
  default), every catalog voice pinned by digest and size, the default voice per
  language, per-platform player choice, runtime-directory resolution without
  sockets.
- `player.test.ts` — files played in order, pause and resume with signals, the state
  sequence `speaking → paused → speaking → idle`, stop ending the queue, a player
  without signal control reporting it, a failing player surfacing the error.
- `controller.test.ts` — sentences synthesized and played in order, code blocks kept
  away from the synthesizer, missing voice and missing runtime reported before any
  synthesis, the system backend using the platform voice, pause/resume/stop messages
  when nothing plays, stop cancelling both player and worker, voice planning by
  detected language without side effects.
- `install.test.ts` — a downloaded voice whose bytes do not match the pinned digest
  is rejected, the stream that `fetch` really returns is hashed while it is written,
  and a download larger than the pinned size is rejected without publishing the
  model or leaving a partial file behind.
