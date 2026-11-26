#!/usr/bin/env python3
"""Synthesize speech for gentle-shell-tts, one JSON line per event.

Protocol (newline-delimited JSON):

  in : {"id": "r1", "text": "...", "voiceId": "es_MX-claude-high",
        "voicePath": "/abs/voice.onnx", "outDir": "/abs/dir", "lengthScale": 1.0}
  in : {"id": "r1", "event": "cancel"}          # abort a running request
  out: {"id": "r1", "event": "ready", "voice": "...", "sampleRate": 22050, "loadMs": 2400}
       {"id": "r1", "event": "sentence", "index": 0, "path": ".../s0.wav", "durationMs": 2100}
       {"id": "r1", "event": "done", "sentences": 3}
       {"id": "r1", "event": "cancelled", "sentences": 2}
       {"id": "r1", "event": "error", "message": "..."}
       {"id": "r1", "event": "log", "message": "..."}

One model is loaded per voice and reused for later requests, so a session pays
the load cost once. Sentences are written as separate WAV files: the caller plays
them in order and never relies on a live audio pipe. Standard input is read on a
separate thread so a cancel arrives while a voice is still synthesizing.
"""

from __future__ import annotations

import json
import os
import queue
import sys
import threading
import traceback
import time
import wave
from typing import Any, Dict, Optional

_VOICES: Dict[str, Any] = {}
_VOICE_INFO: Dict[str, Dict[str, int]] = {}
_CANCELS: Dict[str, threading.Event] = {}
_OUT_LOCK = threading.Lock()


def emit(payload: Dict[str, Any]) -> None:
    with _OUT_LOCK:
        sys.stdout.write(json.dumps(payload) + "\n")
        sys.stdout.flush()


def load_voice(voice_id: str, voice_path: str) -> Any:
    cached = _VOICES.get(voice_id)
    if cached is not None:
        return cached

    from piper import PiperVoice  # imported lazily so startup stays fast

    started = time.time()
    voice = PiperVoice.load(voice_path)
    _VOICES[voice_id] = voice
    _VOICE_INFO[voice_id] = {
        "sampleRate": int(voice.config.sample_rate),
        "loadMs": int((time.time() - started) * 1000),
    }
    return voice


def write_sentence(chunk: Any, path: str) -> int:
    sample_rate = int(chunk.sample_rate)
    samples = chunk.audio_int16_array
    with wave.open(path, "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(samples.tobytes())
    return int(len(samples) / max(sample_rate, 1) * 1000)


def handle(request: Dict[str, Any]) -> None:
    request_id = str(request.get("id", "?"))
    voice_id = str(request.get("voiceId", ""))
    voice_path = str(request.get("voicePath", ""))
    text = str(request.get("text", ""))
    out_dir = str(request.get("outDir", ""))
    length_scale = float(request.get("lengthScale", 1.0) or 1.0)

    if not text.strip():
        emit({"id": request_id, "event": "done", "sentences": 0})
        return
    if not os.path.isfile(voice_path):
        emit({"id": request_id, "event": "error", "message": f"voice model not found: {voice_path}"})
        return

    cancel = _CANCELS.setdefault(request_id, threading.Event())

    os.makedirs(out_dir, exist_ok=True)
    voice = load_voice(voice_id, voice_path)
    info = _VOICE_INFO[voice_id]
    emit(
        {
            "id": request_id,
            "event": "ready",
            "voice": voice_id,
            "sampleRate": info["sampleRate"],
            "loadMs": info["loadMs"],
        }
    )

    from piper import SynthesisConfig

    syn_config = SynthesisConfig(length_scale=length_scale)

    index = 0
    for chunk in voice.synthesize(text, syn_config=syn_config):
        if cancel.is_set():
            emit({"id": request_id, "event": "cancelled", "sentences": index})
            return

        path = os.path.join(out_dir, f"s{index:04d}.wav")
        duration_ms = write_sentence(chunk, path)
        emit({"id": request_id, "event": "sentence", "index": index, "path": path, "durationMs": duration_ms})
        index += 1

    if cancel.is_set():
        emit({"id": request_id, "event": "cancelled", "sentences": index})
        return

    emit({"id": request_id, "event": "done", "sentences": index})


def read_stdin(requests: "queue.Queue[Optional[Dict[str, Any]]]") -> None:
    """Read requests on a thread so cancels are seen during synthesis."""
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                request = json.loads(line)
            except json.JSONDecodeError as error:
                emit({"id": "?", "event": "error", "message": f"bad request: {error}"})
                continue

            if request.get("event") == "cancel":
                event = _CANCELS.get(str(request.get("id", "")))
                if event is not None:
                    event.set()
                continue

            # Create the cancel event when the request is queued, not when
            # handle() starts: a cancel can arrive first, and it must still win.
            _CANCELS.setdefault(str(request.get("id", "?")), threading.Event())
            requests.put(request)
    finally:
        requests.put(None)


def main() -> int:
    requests: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
    threading.Thread(target=read_stdin, args=(requests,), daemon=True).start()

    while True:
        request = requests.get()
        if request is None:
            return 0

        try:
            handle(request)
        except Exception as error:  # noqa: BLE001 - the message goes to the caller
            detail = "".join(traceback.format_exception_only(type(error), error)).strip()
            emit({"id": str(request.get("id", "?")), "event": "error", "message": detail})
        finally:
            _CANCELS.pop(str(request.get("id", "?")), None)


if __name__ == "__main__":
    sys.exit(main())
