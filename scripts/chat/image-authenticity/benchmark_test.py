"""Research validity checks: rejected inputs, non-independent variants and closed holdout."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("benchmark", Path(__file__).with_name("benchmark.py"))
benchmark = importlib.util.module_from_spec(spec)
spec.loader.exec_module(benchmark)


class BenchmarkChecks(unittest.TestCase):
    def test_abstention_is_not_counted_as_correct_human_or_recalled_ai(self):
        rows = [{"label": 0, "frontier": None}, {"label": 1, "frontier": None},
                {"label": 0, "frontier": 0.9}, {"label": 1, "frontier": 0.9}]
        result = benchmark.metrics(rows, {"method": "frontier", "threshold": 0.65})
        self.assertEqual(result["fp"], 1)
        self.assertEqual(result["tn"], 0)
        self.assertEqual(result["humanUnknown"], 1)
        self.assertEqual(result["aiUnknown"], 1)
        self.assertEqual(result["aiRecall"], 0.5)
        self.assertEqual(result["fpr"], 0.5)
        self.assertEqual(result["fprAssessed"], 1)
        self.assertEqual(result["coverage"], 0.5)

    def test_disagreement_is_distinct_from_a_negative_detector_result(self):
        policy = {"method": "agree", "threshold": 0.9, "frontierThreshold": 0.65}
        self.assertIsNone(benchmark.decision({"frontier": 0.99, "anime": 0.2}, policy))
        self.assertTrue(benchmark.decision({"frontier": 0.99, "anime": 0.99}, policy))
        self.assertFalse(benchmark.decision({"frontier": 0.2, "anime": 0.2}, policy))

    def test_incomplete_or_duplicate_scores_cannot_be_reported(self):
        with tempfile.TemporaryDirectory(prefix="coc-image-eval-") as directory:
            root = Path(directory)
            source = {"id": "sample", "split": "holdout", "group": "origin", "category": "real", "label": 0}
            benchmark.save_json(root / "manifest.json", {"rows": [source]})
            path = root / "scores-holdout.jsonl"
            values = [{**source, "variant": variant} for variant in benchmark.VARIANTS]
            path.write_text("\n".join(json.dumps(row) for row in values[:-1]), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                benchmark.read_scores(root, ["holdout"])
            path.write_text("\n".join(json.dumps(row) for row in values + values[:1]), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicate"):
                benchmark.read_scores(root, ["holdout"])

    def test_threshold_selection_refuses_already_opened_holdout(self):
        with tempfile.TemporaryDirectory(prefix="coc-image-eval-") as directory:
            root = Path(directory)
            (root / "scores-holdout.jsonl").write_text("", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Holdout already opened"):
                benchmark.select(root)

    def test_zero_errors_in_small_sample_has_nonzero_upper_bound(self):
        lower, upper = benchmark.wilson(0, 100)
        self.assertAlmostEqual(lower, 0, places=10)
        self.assertGreater(upper, 0.03)


if __name__ == "__main__":
    unittest.main()
