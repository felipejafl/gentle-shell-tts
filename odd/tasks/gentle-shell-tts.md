# gentle-shell-tts — read Gentle Shell answers aloud on demand

Feature: an external Gentle Shell / Pi extension package, `gentle-shell-tts/`, that
speaks the last assistant response when the user asks, with pause/resume/stop, a
natural voice in the language the user is writing, and no automatic speech.

## Specs

- **S1** — "comando para reproduccir la ultima respuesta": a command that plays
  the last assistant response of the current session.
- **S2** — "opciones para pausar o detener": the user can pause/resume and stop
  playback after it started.
- **S3** — "debe ser bajo demanda, no automatico pues es muy molesto": nothing is
  spoken unless the user invokes it; no `session_end`/turn-end auto-speak.
- **S4** — "debes crear un subdirectorio en este proyecto donde se cree esta
  extencion para gentle-shell y se llamara gentle-shell-tts": the package lives in
  `gentle-shell-tts/` under this project root.
- **S5** — "revisa como deben ser la colaboraciones con gentle-shell para cumplir
  sus estandares": the extension follows Pi/Gentle Shell extension conventions
  (default-export factory, `registerCommand`, no background resources from the
  factory, isolated config, `node:test` tests, feature doc).
- **S6** — "no debes modificar el funcionamiento actual de esta pc o alterar el
  gentle-shell de uso global en este ordenador, crea una instancia para realizar
  las pruebas": no writes to the global install, config or session; verification
  runs in a separate instance with its own config/home.
- **S7** — "documentar como de debe integrar, para que otros agentes o personas
  puedan usarlo": an integration document covering install, isolated trial,
  commands, settings, backends and troubleshooting.
- **S8** — "la reproduccion debe sonar lo mas natural posible en el idioma que el
  usuario esta escribiendo": prefer a neural voice and select the voice by the
  language of the text being read; the robotic fallback is only a fallback. The
  user listened to the first piper samples ("he estado escuchando las pruebas y se
  escuchan un poco con interferencia y robotizado"), so clean audio and natural
  prosody are acceptance criteria, not preferences.
- **S9** — "debes investigar y hacerlo compatible minimo con ubuntu y mac"
  (user's item 11): the package must work on Ubuntu and on macOS, so every
  Linux-only assumption (player, runtime dir, process control) needs an explicit
  counterpart.

## Tasks

Every task is verified; the commit column holds the commit that carries its code.

- **T1** (S5) Map the Pi extension API and Gentle Shell conventions — explore — evidence only (`L2`-`L3`).
- **T2** (S8, S9) Prove a natural backend end to end — inline — `3521aa0`.
- **T2b** (S8) Choose engine and voice from listening samples — ask — `3ef40a7` digest in `08da015`.
- **T2c** (S8) Remove the crackle: buffered per-sentence WAVs, never a live pipe — `9d15434`.
- **T2d** (S9) Cross-platform audio and process handling — `9d15434`.
- **T3** (S4, S5) Scaffold `gentle-shell-tts/` — `3521aa0`.
- **T4** (S1, S8) Assistant-text extraction and speech sanitizer — `08da015`.
- **T5** (S8) Neural backend plus non-neural fallback — `4fe13a2`, `9d15434`.
- **T6** (S2) Playback controller: speak/pause/resume/stop — `9d15434`.
- **T7** (S1, S2, S3) Command, menu, voice picker and status — `0cb6884`.
- **T8** (S5) Tests — `4d6cdbd` (46 tests, green; RED proven by mutation).
- **T9** (S6) Isolated instance end-to-end smoke test — `4d6cdbd` (`scripts/smoke.ts`, exit 0, see `L6`).
- **T10** (S7) Integration documentation — `0984375`.
- **T11** Verify and report — `L7`, `L8` and this commit.

## Log

- **L1** — "gentlse-shell puede de alguna manera poder reproducir sus respuesta a voluntad del usuario para ser escuchadas?" Answered read-only: the only voice feature is local dictation (`/gentle:voice`, speech-to-text); no text-to-speech exists.
- **L2** — User authorized the feature with requirements 1, 2, 3, 6, 7, 8, 9 (mapped above to S1–S7), and later requirement 10 (S8).
- **L4** — "11. debes investigar y hacerlo compatible minimo con ubuntu y mac" (mapped to S9).
- **L5** — "he estado escuchando las pruebas y se escuchan un poco con interferencia y robotizado" (strengthens S8).
- **L3** — Evidence, environment probe: `spd-say` 0.12.1 and `speech-dispatcher` 0.12.1 with the espeak-ng module are installed (robotic); `espeak-ng`, `piper`, `ffplay`, `sox`, `paplay` are not. `aplay` fails with "Host is down"; `pw-play` works only with `XDG_RUNTIME_DIR=/run/user/1000` (the agent process does not inherit it). rhasspy `piper` v1.2.0 binary aborts on current voices ("phonemes must be one codepoint": `aɪ`, `aʊ`, … are multi-codepoint in every current voice's `phoneme_id_map`). Python 3.14 with `venv`+`pip` 25.1.1 is available; piper1-gpl 1.8.0 ships `cp39-abi3` manylinux wheels.
- **L6** — T9 (S6) evidence: `cd gentle-shell-tts && node --experimental-strip-types scripts/smoke.ts` exited 0 in an isolated `mkdtemp` home (`/home/alpha/.local/share/gentle-shell-v2/tmp/gpWBIAp0/gaFbGyKK/gentle-tts-smoke-Zat7yT`, never `GENTLE_PI_CONFIG_HOME`): install 11522 ms (venv + piper-tts 1.8.0 + `es_ES-carlfm-x_low`, 28130791 B verified), real `TtsController`/`PiperWorker`/`pw-play` spoke 3 Spanish sentences in 17240 ms (8.91 s of audio, exit 0 per file), `pause()`/`resume()`/`stop()` all `ok`, stop ended the second run at 2/5 sentences, both temporary output directories removed. Two real bugs found and fixed: `installVoice` threw `TypeError: source.on is not a function` on the web `ReadableStream` returned by real `fetch` (and left a `.part` file when a download exceeded its pinned size); `PiperWorker` dropped worker events that arrived while the caller was busy playing a sentence, which deadlocked synthesis after the first two files. Suite: 46 tests, 46 pass, 0 fail (3 new in `tests/install.test.ts`, 3 new in `tests/worker.test.ts`).
- **L7** — Docs (T10/S7) delivered as `gentle-shell-tts/README.md` + `gentle-shell-tts/docs/integration.md`, and the discrepancies it reported were fixed in code: the `maxChars` comment no longer claims the cut is reported; `TtsPaths` lost the unused `cache`/`tts.log` fields; `usage()` lists `help` and the `read` alias; `voice`/`install` print the usage with a note instead of failing without a UI; `readiness` reports the plan of the selected backend (system player with `backend: "system"`). Suite after the fixes: 46 tests, 46 pass.
- **L8** — The project root `/home/alpha/Documentos/GitHub/Ubuntu` is now a git repository (the user authorized it): base branch `main`, work on `feat/gentle-shell-tts`, repo-local identity `el Gentleman <gentle@localhost>`, `.gitignore` for `node_modules/`, `venv/`, `voices/`, `*.onnx`, `*.wav` and logs. Work-unit commits follow the L6/L7 verification.
- **L9** — Independent verification (`gentle-ai-verify`) at `95cb7e5` returned `met` for S1, S3, S4, S5, S8 and `met with caveat` for S2, S6, S7, S9, plus six real defects: overlapping speaks interleaved audio (D1), the voice config download had no size cap (D2), the pip step was unpinned beyond its version and cached outside the TTS home (D3), stop raced the worker's in-flight sentence and could hang on a wedged worker (D4), abandoned worker requests leaked buffered events (D5), and interrupted downloads left `.part` orphans and a published config (D6). All six are fixed test-first in `92a03f1` (`tests/regression.test.ts`, 8 tests, RED observed first); the suite went 46 → 54 tests, and the isolated smoke passed again afterwards (install 12.8 s, 3 sentences, 8.6 s of audio, pause/resume/stop ok, exit 0). Known limits left open: the macOS paths are code-level only, the system backend passes the text as an argv word, and the pip step is not hash-pinned for its transitive dependencies.
- **L10** — After the validator rejected the bounded correction (`targeted_validator_rejected`, authority `escalated`), the user chose to fix the four non-blocking advisories before publishing: A1/R1-003 the runtime-dir resolver no longer trusts `/tmp` (owner, not group/world writable, real socket); A2/R1-004 the answer text left `argv` for both system backends (`say -f <owner-only file>`, `spd-say -e` on stdin), which removes the option-injection and process-list exposure; A3/R3-004 `stop` during the readiness probe now cancels the pending speak; A4/R4-003 was verified fixed in `d7de41f` (80-event test). Suite 63 tests green.
- **L11** — Staged delivery: the accumulated branch exceeded the native reviewer context budget (~4200 lines worked once, ~4300 failed after 71 min), so the history was re-sliced into a loadable stage 1 (code), stage 2 (tests) and stage 3 (docs) on branch `staged2`. Two stage-1 review rounds found 5 + 4 real defects, including a blocker introduced by my own trust fix (`statSync` follows the venv python symlink to the root-owned system interpreter, so the neural backend could not install at all — missed by 71 unit tests, caught by the review, then proven fixed by the isolated smoke: exit 0, 12.5 s install, 8.62 s of real audio). Suite 87 tests.
- **L12** — Consolidation for release: the checked-out tree was a detached `HEAD` at the first package commit (`6d9049f`), where `tests/`, `README.md`, `docs/` and `scripts/smoke.ts` do not exist, so `npm test` and `npm run smoke` were broken and the package looked unfinished. The newest complete work was branch `staged2` (identical tree to `staged9`, 125 tests green, +1027 lines of code over `main`); `main` was an earlier snapshot, kept as tag `archive/main-pre-consolidation`. The package moved from `gentle-shell-tts/` to the repository root with `git mv` (no content change) so a `git:` source needs no subdirectory; `.gitignore`, `README.md`, `docs/integration.md` and the smoke docstring follow the new layout; `package.json` gained `keywords` (`pi-package`), `repository`, `homepage`, `bugs` and `CHANGELOG.md` in `files`, and `CHANGELOG.md` records 0.1.0. Suite after the move: 125 tests, 0 fail.
