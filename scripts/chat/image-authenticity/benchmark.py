"""Reproducible anime/codec study, not a training or production runtime.

Run through Bun: scripts/chat/benchmark-image-authenticity.ts.
Dedicated venv dependencies: onnxruntime==1.31.1 pillow==13.0.0 numpy==2.5.4
requests==2.34.2 pyzipper==0.3.6. Collection does not run dataset-supplied code.
AniPrO images: Liu, Huang, Wang, Xie, CGI 2026, CC-BY-NC-4.0; source rights remain.
Compression variants are LOCAL SIMULATIONS, never actual QQ round trips.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import hashlib
import importlib.util
import io
import json
import math
from pathlib import Path
import re
import statistics
import threading
import time
from urllib.parse import urlparse

DATASET = "YAN-LIU05/AniPro"
REVISION = "6741e22575b54f951881161506c48cb3665135d5"
BASE = f"https://huggingface.co/datasets/{DATASET}/resolve/{REVISION}/"
SEED = "coc-bot-anime-compression-20261106-v1"
VARIANTS = ("original", "jpeg85", "jpeg60", "resize720_jpeg60", "double_jpeg80_60", "thumbnail240_jpeg60")
ANIME_MODEL = {"id": "onnx-community/AI-Anime-Image-Detector-ViT-ONNX",
               "revision": "8bf474b0c20e159b36225661c54153af047396e6", "file": "onnx/model_int8.onnx",
               "size": 88943600, "sha256": "c0b61e3cb4b070c14cc19bcf0a3228b4f88cad89d3f93b90721abd4df7dc4899",
               "license": "Apache-2.0", "input_size": 512, "resize": "bilinear-square", "ai_class": 1}
LOCK = threading.Lock()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def save_json(path, value):
    path = Path(path)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    temporary.replace(path)


def get(url, limit=1024 * 1024, params=None):
    for attempt in range(4):
        try:
            return get_once(url, limit, params)
        except Exception:
            if attempt == 3:
                raise
            time.sleep(0.5 * (attempt + 1))


def get_once(url, limit, params):
    import requests
    with requests.get(url, params=params, timeout=(15, 60), stream=True,
                      headers={"User-Agent": "CoCBotImageForensicsResearch/1.0 (local noncommercial benchmark)"}) as response:
        response.raise_for_status()
        chunks, count = [], 0
        for part in response.iter_content(65536):
            count += len(part)
            if count > limit:
                raise ValueError("Public resource exceeded byte limit")
            chunks.append(part)
        return b"".join(chunks)


class RangeFile(io.RawIOBase):
    """Seekable, bounded HTTP range access. Reject full-archive fallbacks."""
    def __init__(self, url, size):
        import requests
        self.session = requests.Session()
        self.url, self.size, self.position = url, size, 0
        self.cache_start, self.cache = 0, b""
        self.downloaded = 0

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        value = offset if whence == 0 else self.position + offset if whence == 1 else self.size + offset
        if value < 0 or value > self.size:
            raise ValueError("Invalid archive seek")
        self.position = value
        return value

    def prefetch(self, start, length):
        start, length = int(start), min(int(length), self.size - int(start))
        if length <= 0 or length > 32 * 1024 * 1024:
            raise ValueError("Range request outside bounded image size")
        end = start + length - 1
        for attempt in range(4):
            try:
                with self.session.get(self.url, headers={"Range": f"bytes={start}-{end}"}, stream=True, timeout=(15, 60)) as response:
                    if response.status_code != 206 or response.headers.get("Content-Range") != f"bytes {start}-{end}/{self.size}":
                        raise ValueError("Server did not honor exact HTTP range")
                    data = response.raw.read(length + 1)
                    if len(data) != length:
                        raise ValueError("Truncated or oversized archive range")
                    self.downloaded += len(data)
                    self.cache_start, self.cache = start, data
                    return
            except Exception:
                if attempt == 3:
                    raise
                time.sleep(0.5 * (attempt + 1))

    def read(self, size=-1):
        size = self.size - self.position if size < 0 else min(size, self.size - self.position)
        if not size:
            return b""
        if not (self.cache_start <= self.position and self.position + size <= self.cache_start + len(self.cache)):
            self.prefetch(self.position, max(size, 128 * 1024))
        start = self.position - self.cache_start
        self.position += size
        return self.cache[start:start + size]

    def close(self):
        self.session.close()
        super().close()


def historical_controls(root, count=24):
    """Pre-2021 Commons revisions, with creator/license/date evidence; audit-only, no tuning."""
    rows = []
    query = {"action": "query", "generator": "categorymembers", "gcmtitle": "Category:Wikipe-tan",
             "gcmtype": "file", "gcmlimit": "100", "prop": "imageinfo", "iiprop": "url|timestamp|extmetadata",
             "iistart": "2020-12-31T23:59:59Z", "iilimit": "1", "format": "json"}
    all_pages = {}
    for index, category in enumerate(("Category:Wikipe-tan", "Category:Drawings of Wikipe-tan",
                                      "Category:Portraits of Wikipe-tan at full length", "Category:Wikipe-tan (manga)")):
        query["gcmtitle"] = category
        response = json.loads(get("https://commons.wikimedia.org/w/api.php", params=query))
        save_json(root / f"sources/commons-query-{index}.json", response)
        all_pages.update(response.get("query", {}).get("pages", {}))
    candidates = sorted(all_pages.values(), key=lambda item: digest((SEED + item["title"]).encode()))
    from PIL import Image
    for page in candidates:
        infos = page.get("imageinfo", [])
        if not infos:
            continue
        info = infos[0]
        url = info.get("url", "")
        extension = Path(urlparse(url).path).suffix.lower()
        if extension not in (".png", ".jpg", ".jpeg") or info.get("timestamp", "9999") >= "2021":
            continue
        meta = info.get("extmetadata", {})
        if not meta.get("Artist", {}).get("value"):
            continue
        try:
            data = get(url, 30 * 1024 * 1024)
            with Image.open(io.BytesIO(data)) as image:
                width, height = image.size
            if min(width, height) < 256:
                continue
        except Exception:
            continue
        key = "commons-" + str(page["pageid"])
        path = root / "images" / (key + extension)
        path.write_bytes(data)
        artist = re.sub("<[^>]*>", "", meta["Artist"]["value"]).strip()
        rows.append({"id": key, "group": "commons-artist:" + artist, "split": "audit", "label": 0,
                     "category": "historical_human", "path": str(path.relative_to(root)), "sha256": digest(data),
                     "source": {"publisher": "Wikimedia Commons", "page": "https://commons.wikimedia.org/wiki/" + page["title"].replace(" ", "_"),
                                "fileUrl": url, "revisionTimestamp": info["timestamp"], "artist": artist,
                                "license": meta.get("LicenseShortName", {}).get("value", "see source"),
                                "evidence": "dated pre-2021 file revision and credited illustrator; no individual creation-process audit"}})
        if len(rows) >= count:
            break
    return rows


def collect(root, groups):
    import pyzipper
    if not 2 <= groups <= 5000 or groups % 2:
        raise ValueError("Choose an even source-group count between 2 and 5000")
    (root / "sources").mkdir(exist_ok=True)
    (root / "images").mkdir(exist_ok=True)
    manifest_path = root / "manifest.json"
    if manifest_path.exists():
        print("Frozen manifest already exists; refusing to change sample selection", flush=True)
        return
    source_files = ["README.md", "DATA_LICENSE", "anime_dataset_zip/MANIFEST.csv", "anime_dataset_zip/PASSWORDS.csv"]
    materials = {name: get(BASE + name) for name in source_files}
    for name, data in materials.items():
        (root / "sources" / Path(name).name).write_bytes(data)
    archives = list(csv.DictReader(io.StringIO(materials[source_files[2]].decode("utf-8-sig"))))
    passwords = {row["archive"]: row["password"].encode() for row in csv.DictReader(io.StringIO(materials[source_files[3]].decode("utf-8-sig")))}
    ordered = sorted(range(1, 5001), key=lambda value: digest((SEED + ":" + str(value)).encode()))
    chosen = {value: "calibration" if index < groups // 2 else "holdout" for index, value in enumerate(ordered[:groups])}
    save_json(root / "protocol.json", {"seed": SEED, "requestedGroups": groups, "selection": chosen,
              "variants": VARIANTS, "qqRoundTrip": False, "sourceRevision": REVISION,
              "labelBasis": "publisher research provenance labels; real labels not independently verified per artist",
              "selectionBeforeScores": True, "pairedSamplesNeverSplit": True})

    def extract_archive(archive):
        name = archive["archive"]
        listing = get(BASE + "anime_dataset_zip/_filelists/" + name + ".lst").decode("utf-8-sig")
        selected = []
        for line in listing.splitlines():
            components = line.strip().replace("\\", "/").split("/")
            if len(components) < 2:
                continue
            number = components[1].split(".")[0]
            if number.isdigit() and int(number) in chosen:
                selected.append((int(number), "/".join(components)))
        if not selected:
            return []
        remote = RangeFile(BASE + "anime_dataset_zip/" + name, int(archive["zip_bytes"]))
        result = []
        try:
            with pyzipper.AESZipFile(remote) as zipped:
                by_name = {item.filename.replace("\\", "/"): item for item in zipped.infolist()}
                for number, filename in selected:
                    item = by_name[filename]
                    if item.file_size > 30 * 1024 * 1024:
                        raise ValueError("Dataset image exceeds production input cap")
                    key = f"anipro-{archive['class']}-{number}"
                    path = root / "images" / (key + Path(filename).suffix.lower())
                    if path.exists() and path.stat().st_size == item.file_size:
                        data = path.read_bytes()  # Resume bytes authenticated by this collector's earlier AES extraction.
                    else:
                        remote.prefetch(item.header_offset, min(item.compress_size + 4096, remote.size - item.header_offset))
                        data = zipped.read(item, pwd=passwords[name])
                        path.write_bytes(data)
                    result.append({"id": key, "group": f"anipro:{number}", "split": chosen[number],
                                   "label": 0 if archive["class"] == "real" else 1, "category": archive["class"],
                                   "path": str(path.relative_to(root)), "sha256": digest(data),
                                   "source": {"dataset": DATASET, "revision": REVISION, "archive": name, "member": filename,
                                              "url": BASE + "anime_dataset_zip/" + name, "license": "CC-BY-NC-4.0",
                                              "evidence": "publisher human / controlled FLUX, SD, SDXL generation or inpainting labels"}})
        finally:
            remote.close()
        print(json.dumps({"archive": name, "selectedImages": len(result), "downloadedBytes": remote.downloaded}), flush=True)
        return result

    rows = []
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(extract_archive, archive) for archive in archives]
        for future in as_completed(futures):
            rows.extend(future.result())
    if len(rows) != groups * 3:
        raise ValueError(f"Incomplete paired sample collection: {len(rows)} vs {groups * 3}")
    # Drop entire source groups if exact source bytes leak across roles/categories.
    hashes, dropped = {}, set()
    for row in rows:
        if row["sha256"] in hashes:
            dropped.update((row["group"], hashes[row["sha256"]]))
        hashes[row["sha256"]] = row["group"]
    rows = [row for row in rows if row["group"] not in dropped]
    # Historical controls have their own audit manifest and are never folded into calibration.
    manifest = {"version": 1, "dataset": DATASET, "revision": REVISION, "seed": SEED,
                "droppedDuplicateGroups": sorted(dropped), "qqRoundTrip": False, "rows": sorted(rows, key=lambda item: item["id"])}
    save_json(manifest_path, manifest)
    print(json.dumps({"collected": len(rows), "groups": groups, "duplicatesDropped": len(dropped),
                      "manifestSha256": digest(manifest_path.read_bytes()), "qqRoundTrip": False}), flush=True)


def load_worker():
    spec = importlib.util.spec_from_file_location("production_image_inspector", Path(__file__).with_name("inspect.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def transformed(data, variant):
    if variant == "original":
        return data
    from PIL import Image, ImageOps
    with Image.open(io.BytesIO(data)) as original:
        image = ImageOps.exif_transpose(original).convert("RGB")
        if variant == "resize720_jpeg60":
            image.thumbnail((720, 720), Image.Resampling.LANCZOS)
        if variant == "thumbnail240_jpeg60":
            image.thumbnail((240, 240), Image.Resampling.LANCZOS)
        if variant == "double_jpeg80_60":
            temporary = io.BytesIO()
            image.save(temporary, format="JPEG", quality=80, subsampling=2)
            image = Image.open(io.BytesIO(temporary.getvalue())).convert("RGB")
        output = io.BytesIO()
        image.save(output, format="JPEG", quality=85 if variant == "jpeg85" else 60, subsampling=2)
        return output.getvalue()


def download_candidate(root):
    path = root / "anime-int8.onnx"
    if path.exists() and path.stat().st_size == ANIME_MODEL["size"] and digest(path.read_bytes()) == ANIME_MODEL["sha256"]:
        return path
    data = get(f"https://huggingface.co/{ANIME_MODEL['id']}/resolve/{ANIME_MODEL['revision']}/{ANIME_MODEL['file']}", ANIME_MODEL["size"])
    if len(data) != ANIME_MODEL["size"] or digest(data) != ANIME_MODEL["sha256"]:
        raise ValueError("Candidate weights failed pinned verification")
    path.write_bytes(data)
    save_json(root / "anime-model.json", ANIME_MODEL)
    return path


def score(root, runtime, split):
    import numpy as np
    import onnxruntime as ort
    from PIL import Image, ImageOps
    output = root / f"scores-{split}.jsonl"
    if output.exists():
        raise ValueError("Score file already exists; do not silently replace a frozen evaluation")
    if split != "calibration" and not (root / "policy.json").exists():
        raise ValueError("Freeze the calibration-only policy before opening held-out scores")
    manifest = json.loads((root / ("audit-manifest.json" if split == "audit" else "manifest.json")).read_text(encoding="utf-8"))
    worker = load_worker()
    settings = json.loads((runtime / "runtime.json").read_text(encoding="utf-8"))
    baseline = worker.verified_file(runtime, settings["model"])
    candidate = download_candidate(root)
    options = ort.SessionOptions()
    options.intra_op_num_threads, options.inter_op_num_threads = 2, 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    sessions = {"frontier": ort.InferenceSession(str(baseline), sess_options=options, providers=["CPUExecutionProvider"]),
                "anime": ort.InferenceSession(str(candidate), sess_options=options, providers=["CPUExecutionProvider"])}
    save_json(root / "models.json", {"frontier": settings["model"], "anime": ANIME_MODEL})
    started = time.monotonic()
    rows = [row for row in manifest["rows"] if row["split"] == split]
    def score_one(row):
        original = (root / row["path"]).read_bytes()
        if digest(original) != row["sha256"]:
            raise ValueError("Frozen sample changed")
        results = []
        for variant in VARIANTS:
            timer = time.monotonic()
            result = {"id": row["id"], "group": row["group"], "split": split, "category": row["category"], "label": row["label"],
                      "variant": variant, "sha256": None, "bytes": None, "width": None, "height": None,
                      "frontier": None, "anime": None, "skipReason": None}
            try:
                data = transformed(original, variant)
                tensor, width, height, first_frame, region, reason = worker.prepare_image(data)
                result.update(sha256=digest(data), bytes=len(data), width=width, height=height, skipReason=reason)
                if tensor is not None:
                    raw = float(sessions["frontier"].run(None, {sessions["frontier"].get_inputs()[0].name: tensor})[0].reshape(-1)[0])
                    adjusted = max(-80, min(80, raw + settings["model"]["intercept"]))
                    result["frontier"] = 1 / (1 + math.exp(-adjusted))
                    with Image.open(io.BytesIO(data)) as image:
                        image = ImageOps.exif_transpose(image).convert("RGB").resize((512, 512), Image.Resampling.BILINEAR)
                        pixels = (np.asarray(image, dtype=np.float32) / 255.0 - 0.5) / 0.5
                        pixels = np.ascontiguousarray(pixels.transpose(2, 0, 1)[None])
                    logits = sessions["anime"].run(None, {sessions["anime"].get_inputs()[0].name: pixels})[0].reshape(-1)
                    probability = np.exp(logits - np.max(logits))
                    result["anime"] = float((probability / probability.sum())[1])
            except Exception as error:
                result.update(frontier=None, anime=None, skipReason="input_or_inference_failed:" + type(error).__name__)
            result["elapsedMs"] = round((time.monotonic() - timer) * 1000)
            results.append(result)
        return results

    with output.open("x", encoding="utf-8") as stream, ThreadPoolExecutor(max_workers=2) as pool:
        for index, results in enumerate(pool.map(score_one, rows)):
            for result in results:
                stream.write(json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n")
            stream.flush()
            if (index + 1) % 10 == 0 or index + 1 == len(rows):
                print(json.dumps({"split": split, "completed": index + 1, "total": len(rows), "elapsedSeconds": round(time.monotonic() - started)}), flush=True)


def read_scores(root, splits):
    rows = [json.loads(line) for split in splits for line in (root / f"scores-{split}.jsonl").read_text(encoding="utf-8").splitlines()]
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    if "audit" in splits and (root / "audit-manifest.json").exists():
        manifest["rows"].extend(json.loads((root / "audit-manifest.json").read_text(encoding="utf-8"))["rows"])
    ids = [row["id"] for row in manifest["rows"]]
    if len(set(ids)) != len(ids):
        raise ValueError("Source manifests contain duplicate sample IDs")
    expected = {(row["id"], variant) for row in manifest["rows"] if row["split"] in splits for variant in VARIANTS}
    actual = [(row["id"], row["variant"]) for row in rows]
    if set(actual) != expected or len(actual) != len(expected):
        raise ValueError("Incomplete or duplicate scored cases; do not report survivor-only accuracy")
    sources = {row["id"]: row for row in manifest["rows"]}
    for row in rows:
        source = sources[row["id"]]
        if any(row.get(key) != source.get(key) for key in ("group", "split", "category", "label")):
            raise ValueError("Scored case labels or split do not match frozen provenance")
        for model in ("frontier", "anime"):
            value = row.get(model)
            if value is not None and (not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 1):
                raise ValueError("Invalid detector score")
    return rows


def decision(row, policy):
    if row["frontier"] is None:
        return None
    if policy["method"] == "frontier":
        return row["frontier"] >= policy["threshold"]
    if policy["method"] == "anime":
        return row["anime"] >= policy["threshold"]
    if policy["method"] == "agree":
        high = row["frontier"] >= policy["frontierThreshold"] and row["anime"] >= policy["threshold"]
        low = row["frontier"] < policy["frontierThreshold"] and row["anime"] < policy["threshold"]
        return True if high else False if low else None
    raise ValueError("Unknown policy")


def metrics(rows, policy):
    counts = {"tp": 0, "fp": 0, "tn": 0, "fn": 0, "humanUnknown": 0, "aiUnknown": 0}
    for row in rows:
        verdict = decision(row, policy)
        key = ("aiUnknown" if row["label"] else "humanUnknown") if verdict is None else ("tp" if row["label"] else "fp") if verdict else ("fn" if row["label"] else "tn")
        counts[key] += 1
    human = counts["fp"] + counts["tn"] + counts["humanUnknown"]
    ai = counts["tp"] + counts["fn"] + counts["aiUnknown"]
    return {**counts, "human": human, "ai": ai,
            "fpr": counts["fp"] / human if human else None, "aiRecall": counts["tp"] / ai if ai else None,
            "fprAssessed": counts["fp"] / (counts["fp"] + counts["tn"]) if counts["fp"] + counts["tn"] else None,
            "coverage": (human + ai - counts["humanUnknown"] - counts["aiUnknown"]) / (human + ai) if human + ai else 0,
            "balancedAccuracy": (counts["tn"] / human + counts["tp"] / ai) / 2 if human and ai else None}


def select(root):
    if (root / "policy.json").exists():
        raise ValueError("Policy already frozen")
    if (root / "scores-holdout.jsonl").exists() or (root / "scores-audit.jsonl").exists():
        raise ValueError("Holdout already opened; use a genuinely new holdout for further tuning")
    rows = [row for row in read_scores(root, ["calibration"]) if row["variant"] != "thumbnail240_jpeg60"]
    candidates = [{"method": method, "threshold": threshold, "frontierThreshold": 0.65}
                  for method in ("frontier", "anime", "agree") for threshold in (0.5, 0.65, 0.8, 0.9, 0.95, 0.98, 0.99, 0.995)]
    records = []
    for policy in candidates:
        by_variant = {variant: metrics([row for row in rows if row["variant"] == variant], policy) for variant in VARIANTS if variant != "thumbnail240_jpeg60"}
        # Predeclared selection: <=5% observed human false alarms in EVERY codec condition.
        # Optimize whole-generation recall first, then inpainting recall; don't hide abstentions.
        eligible = all(value["fpr"] is not None and value["fpr"] <= 0.05 for value in by_variant.values())
        whole = metrics([row for row in rows if row["category"] in ("real", "text2image")], policy)
        partial = metrics([row for row in rows if row["category"] in ("real", "inpainting")], policy)
        records.append({"policy": policy, "eligible": eligible, "whole": whole, "partial": partial, "byVariant": by_variant})
    eligible = [record for record in records if record["eligible"]]
    if not eligible:
        chosen = {"method": "frontier", "threshold": 0.65, "noImprovement": True}
    else:
        eligible.sort(key=lambda record: (record["whole"]["aiRecall"], record["partial"]["aiRecall"], -record["whole"]["fpr"], record["whole"]["coverage"]), reverse=True)
        chosen = eligible[0]["policy"]
    save_json(root / "calibration-comparison.json", records)
    save_json(root / "policy.json", {"selected": chosen, "selection": "calibration-only; worst codec FPR<=5%; maximize T2I then inpainting recall",
              "manifestSha256": digest((root / "manifest.json").read_bytes()), "calibrationScoresSha256": digest((root / "scores-calibration.jsonl").read_bytes()),
              "qqRoundTrip": False, "frozenBeforeHoldout": not (root / "scores-holdout.jsonl").exists(),
              "promotionGate": "held-out original and main codec FPR no worse than baseline; whole-generation recall may drop at most 10 percentage points; preserve photo route"})
    print(json.dumps(chosen), flush=True)


def wilson(successes, total):
    if not total:
        return None
    z = 1.959963984540054
    p = successes / total
    middle = (p + z * z / (2 * total)) / (1 + z * z / total)
    distance = z * math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / (1 + z * z / total)
    return [max(0, middle - distance), min(1, middle + distance)]


def report(root):
    frozen = json.loads((root / "policy.json").read_text(encoding="utf-8"))
    if frozen["manifestSha256"] != digest((root / "manifest.json").read_bytes()):
        raise ValueError("Manifest changed after calibration")
    if not frozen["frozenBeforeHoldout"] or frozen["calibrationScoresSha256"] != digest((root / "scores-calibration.jsonl").read_bytes()):
        raise ValueError("Calibration evidence changed or policy was not frozen before holdout")
    scores = read_scores(root, ["holdout", "audit"])
    policies = {"baseline": {"method": "frontier", "threshold": 0.65}, "candidateDefault": {"method": "anime", "threshold": 0.5}, "optimized": frozen["selected"]}
    results = []
    for variant in VARIANTS:
        for category in ("text2image", "inpainting", "historical_human"):
            rows = [row for row in scores if row["variant"] == variant and row["category"] in (("real", category) if category != "historical_human" else (category,))]
            for name, policy in policies.items():
                value = metrics(rows, policy)
                value.update(variant=variant, category=category, policy=name,
                             fprWilson95=wilson(value["fp"], value["human"]), aiRecallWilson95=wilson(value["tp"], value["ai"]))
                results.append(value)
    summary = {"qqRoundTrip": False, "compression": "local Pillow simulations, not actual QQ transport",
               "selectedPolicy": frozen, "metrics": results,
               "limitations": ["research dataset labels, not a per-image creation-process audit", "same source variants are paired; variant counts are not independent image counts",
                               "intervals are per-image Wilson approximations; historical controls share artists", "no universal accuracy or <1% FPR claim", "local inpainting is a distinct detection task"]}
    gate_path = root / "promotion-gate-v2.json"
    if gate_path.exists():
        gate = json.loads(gate_path.read_text(encoding="utf-8"))
        if not gate["beforeHoldout"] or gate["policySha256"] != digest((root / "policy.json").read_bytes()):
            raise ValueError("Invalid promotion criterion freeze")
        checks = []
        for variant in ("original", "jpeg60", "resize720_jpeg60"):
            baseline = next(row for row in results if row["policy"] == "baseline" and row["category"] == "text2image" and row["variant"] == variant)
            optimized = next(row for row in results if row["policy"] == "optimized" and row["category"] == "text2image" and row["variant"] == variant)
            checks.append({"variant": variant, "fprReduction": baseline["fpr"] - optimized["fpr"],
                           "balancedAccuracyGain": optimized["balancedAccuracy"] - baseline["balancedAccuracy"],
                           "passed": baseline["fpr"] - optimized["fpr"] >= 0.1 and optimized["balancedAccuracy"] - baseline["balancedAccuracy"] >= 0.1})
        summary["promotion"] = {"criterion": gate, "checks": checks, "passed": all(check["passed"] for check in checks)}
    save_json(root / "report.json", summary)
    print(json.dumps({"report": str(root / "report.json"), "promotion": summary.get("promotion"),
                      "metrics": [row for row in results if row["policy"] in ("baseline", "optimized") and row["category"] == "text2image"]}, ensure_ascii=False), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("collect", "collect-audit", "score", "select", "report"))
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--groups", type=int, default=200)
    parser.add_argument("--split", choices=("calibration", "holdout", "audit"), default="calibration")
    args = parser.parse_args()
    args.root.mkdir(parents=True, exist_ok=True)
    if args.command == "collect":
        collect(args.root, args.groups)
    elif args.command == "collect-audit":
        if (args.root / "audit-manifest.json").exists() or (args.root / "scores-audit.jsonl").exists():
            raise ValueError("Historical audit already frozen")
        rows = historical_controls(args.root)
        save_json(args.root / "audit-manifest.json", {"rows": rows, "selectionBeforeAuditScores": True, "qqRoundTrip": False})
        print(json.dumps({"historicalControls": len(rows)}), flush=True)
    elif args.command == "score":
        score(args.root, args.runtime, args.split)
    elif args.command == "select":
        select(args.root)
    else:
        report(args.root)


if __name__ == "__main__":
    main()
