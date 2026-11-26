# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the version matches
`package.json`.

## [0.1.0] - 2026-11-26

First usable release: an external Gentle Shell / Pi package that reads the last
answer aloud on demand.

### Added

- `/gentle:tts` command with `speak`/`read`, `pause`, `resume`, `stop`, `voice`,
  `install`, `status` and `help`; a bare invocation opens a menu.
- Offline neural speech through Piper, installed into a private virtual
  environment under the Gentle Shell config home (`piper-tts` 1.8.0, pinned).
- Six pinned voices (five Spanish, one US English) downloaded from
  `huggingface.co/rhasspy/piper-voices` and verified by size and SHA-256 before
  they are published; the voice follows the language of the text being read.
- Sentence-buffered playback of WAV files, so audio never goes through a live
  pipe and pause/resume work mid-utterance.
- A system-voice fallback (`say` on macOS, `spd-say` on Linux) for machines
  without the downloaded runtime.
- Repository root is the package: `pi install git:github.com/felipejafl/gentle-shell-tts`
  or `pi -e /absolute/path/to/gentle-shell-tts`.
- `docs/integration.md` reference and an isolated end-to-end smoke test
  (`npm run smoke`) that installs into a throwaway home and speaks for real.

### Known limits

- The macOS audio and process paths are covered by unit tests only; they have not
  been run on a Mac.
- The pip step pins `piper-tts` but not the hashes of its transitive
  dependencies.
- The system-voice backend cannot pause on Linux.
