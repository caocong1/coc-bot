"""One offline CosyVoice3 B request. Only the approved reference conditions the voice."""
import contextlib
import hashlib
import io
import json
import logging
import os
import sys
import wave
from pathlib import Path


def offline(event, _args):
    if event in ("socket.connect", "socket.getaddrinfo"):
        raise RuntimeError("network_disabled")


def main():
    request = json.loads(sys.stdin.buffer.read(32769))
    text = request["text"]
    reference_text = request["reference_text"]
    if (request.get("mode") != "cosyvoice3_zero_shot" or not isinstance(text, str) or not 0 < len(text) <= 2000
            or not isinstance(reference_text, str) or not 0 < len(reference_text) <= 500
            or request["device"] not in ("auto", "cpu", "cuda") or not 1 <= request["threads"] <= 32):
        raise ValueError("invalid_input")
    root = Path(request["model_dir"]).resolve(strict=True)
    source = Path(request["source_dir"]).resolve(strict=True)
    reference = Path(request["reference_file"]).resolve(strict=True)
    with reference.open("rb") as stream:
        reference_bytes = stream.read(4 * 1024 ** 2 + 1)
    if len(reference_bytes) > 4 * 1024 ** 2 or hashlib.sha256(reference_bytes).hexdigest() != request["reference_sha256"]:
        return {"ok": False, "error": "reference_changed"}
    with wave.open(io.BytesIO(reference_bytes), "rb") as wav:
        if not (wav.getnchannels() in (1, 2) and wav.getsampwidth() == 2 and wav.getframerate() >= 16000
                and 0 < wav.getnframes() / wav.getframerate() <= 30):
            raise ValueError("invalid_reference_audio")
    # Snapshot exactly the verified bytes in this request's owned temporary
    # directory: a later operator edit cannot change the reference during load.
    reference = Path(request["output"]).parent.resolve(strict=True) / "reference.wav"
    reference.write_bytes(reference_bytes)
    if not (root / "cosyvoice3.yaml").is_file():
        return {"ok": False, "error": "unsupported_model"}
    if request["device"] == "cpu":
        os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
    sys.path.insert(0, str(source))
    sys.path.insert(0, str(source / "third_party" / "Matcha-TTS"))
    # All text is already authored. Use the official no-normalizer path, without
    # optional frontend initialization attempting an additional model download.
    sys.modules["wetext"] = None
    sys.addaudithook(offline)
    with contextlib.redirect_stdout(sys.stderr):
        import random
        import numpy as np
        import soundfile as sf
        import torch
        from cosyvoice.cli.cosyvoice import AutoModel

        logging.getLogger().setLevel(logging.WARNING)
        torch.set_num_threads(request["threads"])
        device = "cuda" if request["device"] != "cpu" and torch.cuda.is_available() else "cpu"
        if request["device"] == "cuda" and device != "cuda":
            return {"ok": False, "error": "cuda_unavailable"}
        model = AutoModel(model_dir=str(root), fp16=device == "cuda")
        # Match the B listening sample: reference transcript, fixed seed, no
        # dialect instruct, pitch processing, truncation or padding.
        random.seed(42)
        np.random.seed(42)
        torch.manual_seed(42)
        if device == "cuda":
            torch.cuda.manual_seed_all(42)
        with torch.inference_mode():
            generated = model.inference_zero_shot(text, "You are a helpful assistant.<|endofprompt|>" + reference_text,
                                                   str(reference), stream=False, text_frontend=False)
            chunks = [part["tts_speech"].detach().float().cpu() for part in generated]
        if not chunks:
            raise ValueError("empty_audio")
        samples = torch.cat(chunks, dim=1).squeeze(0).numpy()
        seconds = len(samples) / model.sample_rate
        if not np.isfinite(samples).all() or seconds <= 0:
            raise ValueError("invalid_audio")
        if seconds >= request["max_seconds"] or len(samples) * 2 + 44 > request["max_bytes"]:
            return {"ok": False, "error": "too_long"}
        sf.write(request["output"], samples, model.sample_rate, format="WAV", subtype="PCM_16")
        return {"ok": True, "device": device, "sampleRate": model.sample_rate, "durationSeconds": seconds}


try:
    result = main()
except Exception as error:
    result = {"ok": False, "error": "out_of_memory" if "out of memory" in str(error).lower() else "runtime_error"}
print(json.dumps(result, ensure_ascii=False))
sys.exit(0 if result["ok"] else 1)
