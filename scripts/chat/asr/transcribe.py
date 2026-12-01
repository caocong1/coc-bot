"""One local ASR job. No conversation, credentials, network downloads or shell tools."""
import json
import os
import pathlib
import sys
import wave

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"


def main():
    request = json.loads(sys.stdin.buffer.read(16385))
    audio_path = pathlib.Path(request["audio_path"]).resolve(strict=True)
    model_path = pathlib.Path(request["model_dir"]).resolve(strict=True)
    with wave.open(str(audio_path), "rb") as audio:
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 16000):
            raise ValueError("ASR input must be mono 16kHz 16-bit PCM WAV")
        duration = audio.getnframes() / audio.getframerate()
        if not 0 < duration <= 180.1:
            raise ValueError("ASR input duration must be at most 180 seconds")
    device = request.get("device", "cpu")
    if device not in ("cpu", "cuda"):
        raise ValueError("Unsupported ASR device")
    from faster_whisper import WhisperModel

    model = WhisperModel(str(model_path), device=device, compute_type="int8" if device == "cpu" else "int8_float16",
                         cpu_threads=4, num_workers=1, local_files_only=True)
    segments, info = model.transcribe(str(audio_path), task="transcribe", beam_size=3,
                                      condition_on_previous_text=False, vad_filter=True,
                                      vad_parameters={"min_silence_duration_ms": 500})
    result = []
    length = 0
    for segment in segments:
        text = segment.text.strip()
        if not text:
            continue
        length += len(text)
        if len(result) >= 256 or length > 12000:
            raise ValueError("ASR transcript exceeded output limit")
        start = max(0, min(float(segment.start), duration))
        end = max(start, min(float(segment.end), duration))
        result.append({"startSeconds": start, "endSeconds": end, "text": text})
    print(json.dumps({"language": info.language, "durationSeconds": duration, "segments": result}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"error": str(error)[:500]}, ensure_ascii=False))
        sys.exit(1)
