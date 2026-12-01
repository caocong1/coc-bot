"""Native-library boundary checks. Run with the dedicated installed offline interpreter."""
import importlib.util
import io
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("image_authenticity", Path(__file__).with_name("inspect.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class EvidenceTests(unittest.TestCase):
    def image(self, size=(640, 480)):
        from PIL import Image
        stream = io.BytesIO()
        Image.new("RGB", size, (128, 64, 32)).save(stream, format="PNG")
        return stream.getvalue()

    def test_real_unsigned_file_is_missing_not_trusted_or_ai(self):
        anchors = (Path(__file__).resolve().parents[3] / "data/chat/image-authenticity/trust.pem").read_text(encoding="utf-8")
        result = worker.provenance(self.image(), "image/png", anchors)
        self.assertEqual(result["status"], "missing")
        self.assertEqual(result["signerTrust"], "not_verified")
        self.assertEqual(result["claims"], [])

    def test_only_active_manifest_claims_are_attributed(self):
        fake = {"validation_state": "Trusted", "active_manifest": "current", "manifests": {
            "current": {"assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [{"action": "c2pa.edited", "digitalSourceType": "compositeWithTrainedAlgorithmicMedia"}]}}]},
            "unrelated": {"assertions": [{"label": "c2pa.actions", "data": {"actions": [{"action": "c2pa.created", "digitalSourceType": "trainedAlgorithmicMedia"}]}}]},
        }}
        result = worker.summarize_provenance(fake)
        self.assertEqual(result["activeManifest"], "current")
        self.assertEqual(len(result["claims"]), 1)
        self.assertEqual(result["claims"][0]["action"], "c2pa.edited")
        fake["validation_state"] = "Valid"
        self.assertEqual(worker.summarize_provenance(fake)["signerTrust"], "untrusted")
        fake["validation_state"] = "Invalid"
        self.assertEqual(worker.summarize_provenance(fake)["signerTrust"], "not_verified")

    def test_center_input_is_bounded_and_normalized(self):
        tensor, width, height, first_frame, region, reason = worker.prepare_image(self.image())
        self.assertIsNone(reason)
        self.assertEqual(tensor.shape, (1, 3, 384, 384))
        self.assertEqual(str(tensor.dtype), "float32")
        self.assertEqual((width, height), (640, 480))
        self.assertFalse(first_frame)
        self.assertGreater(region["left"], 0)
        self.assertGreater(region["top"], 0)
        self.assertLessEqual(region["left"] + region["width"], width)
        self.assertAlmostEqual(float(tensor[0, 0, 0, 0]), (128 / 255 - 0.485) / 0.229, places=5)

    def test_extreme_aspect_does_not_allocate_huge_resize(self):
        result = worker.prepare_image(self.image((256, 32768)))
        self.assertIsNone(result[0])
        self.assertIsNone(result[4])
        self.assertIsNotNone(result[5])

    def test_low_resolution_is_not_upscaled_into_a_detection(self):
        result = worker.prepare_image(self.image((96, 96)))
        self.assertIsNone(result[0])
        self.assertEqual(result[1:3], (96, 96))
        self.assertIsNone(result[4])
        self.assertIn("256", result[5])

    def test_anime_profile_uses_whole_image_and_vit_normalization(self):
        tensor, width, height, first_frame, region, reason = worker.prepare_image(self.image(), "anime")
        self.assertEqual(tensor.shape, (1, 3, 512, 512))
        self.assertEqual(region, {"left": 0, "top": 0, "width": 640, "height": 480})
        self.assertAlmostEqual(float(tensor[0, 0, 0, 0]), (128 / 255 - 0.5) / 0.5, places=6)
        self.assertIsNone(reason)
        self.assertIsNone(worker.prepare_image(self.image((96, 96)), "anime")[0])

    def test_bad_encoding_is_not_an_authenticity_result(self):
        with self.assertRaises(Exception):
            worker.prepare_image(b"<html>not an image</html>")


if __name__ == "__main__":
    unittest.main()
