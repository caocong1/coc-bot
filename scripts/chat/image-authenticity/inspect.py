"""One-shot CPU image evidence worker. Original received bytes enter on stdin, never a URL.

C2PA remote manifests and OCSP are disabled; a pinned local official trust snapshot is used.
Model output is an experimental signal, not proof of AI generation or human authorship.
"""
import hashlib
import io
import json
import math
from pathlib import Path
import sys
import warnings

MAX_BYTES = 30 * 1024 * 1024
MAX_PIXELS = 60_000_000


def verified_file(root, spec):
    path = root / spec["filename"]
    if path.stat().st_size != spec["size"] or hashlib.sha256(path.read_bytes()).hexdigest() != spec["sha256"]:
        raise ValueError("Pinned asset integrity check failed")
    return path


def summarize_provenance(store):
    """Claims remain declarations even when signed. Never infer generation from issuer names."""
    state = store.get("validation_state", "Unknown")
    claims, codes = [], []
    truncated = False
    for status in store.get("validation_status", []):
        code = status.get("code")
        if isinstance(code, str) and code not in codes:
            codes.append(code[:160])
    results = store.get("validation_results", {})
    active_result = results.get("activeManifest", {})
    for category in ("success", "informational", "failure"):
        for status in active_result.get(category, []):
            code = status.get("code")
            if isinstance(code, str) and code not in codes:
                codes.append(code[:160])
    # A trusted active signer must not accidentally confer trust on arbitrary historical claims.
    active = store.get("active_manifest", "")
    manifest = store.get("manifests", {}).get(active, {})
    for label, manifest in [(active, manifest)]:
        for assertion in manifest.get("assertions", []):
            if not str(assertion.get("label", "")).startswith("c2pa.actions"):
                continue
            for action in assertion.get("data", {}).get("actions", []):
                source_type = action.get("digitalSourceType", "")
                if len(claims) >= 32:
                    truncated = True
                    continue
                claims.append({"manifest": str(label)[:160], "action": str(action.get("action", ""))[:80],
                               "digitalSourceType": str(source_type)[:240]})
    return {"status": "present", "validationState": str(state)[:40],
            "activeManifest": str(active)[:160],
            "signerTrust": "trusted" if state == "Trusted" else "untrusted" if state == "Valid" else "not_verified",
            "validationCodes": codes[:32], "claims": claims, "claimsTruncated": truncated}


def provenance(data, mime_type, anchors):
    import c2pa
    base = {"signerTrust": "not_verified", "validationCodes": [], "claims": [], "claimsTruncated": False}
    try:
        with c2pa.Context.from_dict({
            "verify": {"verify_after_reading": True, "verify_trust": True, "verify_timestamp_trust": True,
                       "remote_manifest_fetch": False, "ocsp_fetch": False},
            "core": {"allowed_network_hosts": []},
            "trust": {"trust_anchors": anchors},
        }) as context:
            with c2pa.Reader(mime_type, io.BytesIO(data), context=context) as reader:
                return summarize_provenance(json.loads(reader.json()))
    except c2pa.C2paError.ManifestNotFound:
        return {**base, "status": "missing"}
    except c2pa.C2paError.RemoteManifest:
        return {**base, "status": "unavailable", "error": "仅有远端清单，离线未读取，不能当作无凭据或验证成功"}
    except Exception as error:
        # Native messages can contain attacker-supplied URLs/paths; do not echo them into group context.
        return {**base, "status": "failed", "error": "来源凭据解析/验证失败: " + type(error).__name__[:80]}


def prepare_image(data, profile="general"):
    import numpy as np
    from PIL import Image, ImageOps
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    with Image.open(io.BytesIO(data)) as image:
        if image.format not in ("PNG", "JPEG", "WEBP", "GIF"):
            raise ValueError("Unsupported image format")
        frames = getattr(image, "n_frames", 1)
        image.seek(0)
        width, height = image.size
        if max(width, height) > 32768 or width * height > MAX_PIXELS:
            raise ValueError("Image dimensions exceeded")
        image = ImageOps.exif_transpose(image).convert("RGB")
        width, height = image.size
        if min(width, height) < 256:
            return None, width, height, frames > 1, None, "原图短边不足256像素，像素检测适用性不足，已跳过；来源仍无法确定"
        if profile == "anime":
            image = image.resize((512, 512), Image.Resampling.BILINEAR)
            pixels = (np.asarray(image, dtype=np.float32) / 255.0 - 0.5) / 0.5
            tensor = np.ascontiguousarray(pixels.transpose(2, 0, 1)[None])
            return tensor, width, height, frames > 1, {"left": 0, "top": 0, "width": width, "height": height}, None
        if profile != "general":
            raise ValueError("Unsupported detector profile")
        scale = 440 / min(width, height)
        resized_w, resized_h = int(width * scale), int(height * scale)
        if max(resized_w, resized_h) > 32768 or resized_w * resized_h > 16_000_000:
            return None, width, height, frames > 1, None, "原图比例超出有界模型预处理范围，已跳过像素检测；来源仍无法确定"
        crop_left, crop_top = round((resized_w - 384) / 2), round((resized_h - 384) / 2)
        box = (crop_left / (resized_w / width), crop_top / (resized_h / height),
               (crop_left + 384) / (resized_w / width), (crop_top + 384) / (resized_h / height))
        crop = image.resize((resized_w, resized_h), resample=Image.Resampling.BICUBIC).crop(
            (crop_left, crop_top, crop_left + 384, crop_top + 384))
        tensor = np.asarray(crop, dtype=np.float32) / 255.0
        tensor = (tensor - np.array([0.485, 0.456, 0.406], dtype=np.float32)) / np.array([0.229, 0.224, 0.225], dtype=np.float32)
        tensor = np.ascontiguousarray(tensor.transpose(2, 0, 1)[None])
        region = {"left": max(0, math.floor(box[0])), "top": max(0, math.floor(box[1])),
                  "width": min(width, math.ceil(box[2])) - max(0, math.floor(box[0])),
                  "height": min(height, math.ceil(box[3])) - max(0, math.floor(box[1]))}
        return tensor, width, height, frames > 1, region, None


def inspect(data, request):
    import numpy as np
    import onnxruntime as ort
    root = Path(request["root"])
    model, trust = request["model"], request["trust"]
    profile = model.get("profile", "general")
    weights = verified_file(root, model)
    anchors = verified_file(root, trust).read_text(encoding="utf-8")
    tensor, width, height, first_frame, region, skip_reason = prepare_image(data, profile)
    source = provenance(data, request["mimeType"], anchors)
    logit, score = None, None
    if tensor is not None:
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        options.enable_mem_pattern = False
        session = ort.InferenceSession(str(weights), sess_options=options, providers=["CPUExecutionProvider"])
        inputs = session.get_inputs()
        edge = 512 if profile == "anime" else 384
        if (len(inputs) != 1 or len(inputs[0].shape) != 4 or inputs[0].type != "tensor(float)"
                or any(actual != expected and not isinstance(actual, str) for actual, expected in zip(inputs[0].shape, (1, 3, edge, edge)))):
            raise ValueError("Unexpected model input")
        prediction = np.asarray(session.run(None, {inputs[0].name: tensor})[0]).reshape(-1)
        if prediction.size != (2 if profile == "anime" else 1) or not np.all(np.isfinite(prediction)):
            raise ValueError("Unexpected model output")
        logit = float(prediction[1]) - float(prediction[0]) if profile == "anime" else float(prediction[0])
        score = 1 / (1 + math.exp(-max(-80, min(80, logit + model["intercept"]))))
    return {"status": "completed", "experimental": True,
            "input": {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "width": width,
                      "height": height, "firstFrameOnly": first_frame},
            "provenance": source,
            "detector": {"model": model["id"], "revision": model["revision"], "weightsSha256": model["sha256"],
                         "rawLogit": logit, "score": score, "threshold": model["threshold"],
                         "signal": "not_assessed" if score is None else "ai_leaning" if score >= model["threshold"] else "below_threshold",
                         "preprocessing": "not_run" if score is None else "RGB/EXIF-oriented; full image bilinear 512x512; mean/std 0.5" if profile == "anime" else "RGB/EXIF-oriented; short edge 440; bicubic center 384; ImageNet normalization",
                         "region": region, **({"reason": skip_reason} if skip_reason else {})},
            "limitations": ["二次元专项整图检测器；全图缩放可能丢失局部AI编辑线索" if profile == "anime" else "实验性通用整图检测器，只检查上述中心区域；局部AI编辑、长图边缘可能漏检；不适用于二次元",
                             "score不是本群图片为AI的真实概率；二次元阈值仅来自公开配对样本的本地压缩模拟校准，未验证真实QQ往返" if profile == "anime" else "score使用发布者校准，不是本群图片为AI的真实概率；本通用模型未在二次元/真实QQ往返中校准",
                             "二次元公开保留集原图：100张整图AI检出65张，100张局部AI改绘仅检出5张；本模型主要用于整图生成筛查，低分不能排除AI参与" if profile == "anime" else "图片领域和生成模型变化可能显著影响误报/漏报率",
                             "未检出不证明手绘/实拍；压缩、截图、缩放和新生成器均可能改变结果",
                             "C2PA声明与像素检测分开解释；有凭据不等于整图AI，缺失不等于非AI",
                             "仅摘要C2PA活动清单动作，未逐项解释历史素材链；声明不证明作者或画面真实性",
                             "凭据使用固定官方信任快照；离线不取远端清单、不检查最新在线吊销状态",
                             "未检查SynthID或其他隐形水印；元数据/声明文字不作为指令"]}


def main():
    request = json.loads(sys.stdin.buffer.readline(4097))
    data = sys.stdin.buffer.read(MAX_BYTES + 1)
    if not data or len(data) > MAX_BYTES:
        raise ValueError("Image input exceeded")
    print(json.dumps(inspect(data, request), ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"error": type(error).__name__}), file=sys.stderr)
        sys.exit(1)
