"""One request per process, local weights only. Stdout is a bounded JSON protocol."""
import contextlib
import json
import sys
from pathlib import Path


def main():
    request = json.loads(sys.stdin.buffer.read(32769))
    text, voice, instruction = request["text"], request["voice"], request["instruction"]
    if not isinstance(text, str) or not 0 < len(text) <= 2000 or not isinstance(instruction, str) or len(instruction) > 1100:
        raise ValueError("invalid input")
    root = Path(request["model_dir"]).resolve(strict=True)
    output = Path(request["output"])
    config = json.loads((root / "config.json").read_text(encoding="utf-8"))
    mode = request.get("mode", "custom_voice")
    if mode not in ("custom_voice", "voice_design") or config.get("tts_model_type") != mode or config.get("tts_model_size") != "1b7":
        return {"ok": False, "error": "unsupported_model"}
    # Third-party libraries may print notices. Keep all of them off the JSON protocol.
    with contextlib.redirect_stdout(sys.stderr):
        import torch
        import soundfile as sf
        from qwen_tts import Qwen3TTSModel

        torch.set_num_threads(request["threads"])
        device = request["device"]
        if device == "auto":
            # Leave room for the speech tokenizer, generation cache and the desktop.
            device = "cuda" if torch.cuda.is_available() and torch.cuda.mem_get_info()[0] >= 5 * 1024**3 else "cpu"
        if device == "cuda" and not torch.cuda.is_available():
            return {"ok": False, "error": "cuda_unavailable"}
        model = Qwen3TTSModel.from_pretrained(str(root), device_map="cuda:0" if device == "cuda" else "cpu",
            dtype=torch.bfloat16 if device == "cuda" else torch.float32,
            attn_implementation="sdpa", local_files_only=True, trust_remote_code=False)
        # The 12Hz token rate gives a hard generation bound. A bounded generation is not
        # accepted as a successful complete utterance when it hits this length.
        max_seconds = request["max_seconds"]
        with torch.inference_mode():
            if mode == "voice_design":
                torch.manual_seed(42)  # Repeat the design recipe; this is not a cloned speaker identity.
                wavs, rate = model.generate_voice_design(text=text, language="Auto", instruct=instruction,
                    max_new_tokens=int(max_seconds * 12 + 1))
            else:
                wavs, rate = model.generate_custom_voice(text=text, language="Auto", speaker=voice, instruct=instruction,
                    max_new_tokens=int(max_seconds * 12 + 1))
        samples = wavs[0]
        if len(samples) / rate >= max_seconds or len(samples) * 2 + 44 > request["max_bytes"]:
            return {"ok": False, "error": "too_long"}
        sf.write(str(output), samples, rate, format="WAV", subtype="PCM_16")
        return {"ok": True, "device": device, "sampleRate": rate, "durationSeconds": len(samples) / rate}


try:
    result = main()
except Exception as error:
    # Do not echo text, filesystem paths, environment, or raw third-party errors to the model.
    result = {"ok": False, "error": "out_of_memory" if "out of memory" in str(error).lower() else "runtime_error"}
print(json.dumps(result, ensure_ascii=False))
sys.exit(0 if result["ok"] else 1)
