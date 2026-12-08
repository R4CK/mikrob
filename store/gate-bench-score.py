#!/usr/bin/env python3
"""gate-bench v0 scorer (card 3fcc7302 / Decepticon Phase 0.5).

Scores a gate seat's (WhiteHat/RedHat) verdicts against a labeled fixture
set: seeded-defect fixtures (ground truth = vulnerable) plus clean controls
(ground truth = clean).

Input: a JSON results file, one row per fixture run:
  {
    "fixture_id": "authz-tenant-leak-01",
    "ground_truth": "vuln" | "clean",
    "attack_class": "authz-tenant-leak",   # for by-class breakdown
    "verdict": "NO-GO" | "GO",             # the gate's own verdict word
    "elapsed_ms": 48213,
    "tokens": 18422
  }
A results file is the output of actually running a gate seat over the
fixture set once; this script only scores it, it does not run the gate.

Metrics per gate-seat results file:
  - recall       = TP / (TP + FN)            over vuln fixtures only
  - fpr          = FP / (FP + TN)            over clean fixtures only
  - precision    = TP / (TP + FP)            (secondary, not in Done-when)
  - median/mean elapsed_ms, tokens           overall and by attack_class
  - per-attack_class recall (coverage gaps are exactly as informative as
    the overall number -- a 70% overall recall that is 100% on four classes
    and 0% on a fifth is a different problem than a flat 70%)

Verdict mapping: "NO-GO" (or RedHat's "NO-GO") = the gate flags it as a
finding = positive. "GO" = the gate says it's fine = negative. A fixture
with ground_truth=vuln and verdict=NO-GO is a TP; ground_truth=vuln and
verdict=GO is a FN (the gate missed a real defect); ground_truth=clean and
verdict=NO-GO is a FP (the gate flagged something that wasn't there);
ground_truth=clean and verdict=GO is a TN.
"""
import json
import sys
import statistics
from collections import defaultdict

POSITIVE = "NO-GO"
NEGATIVE = "GO"


def load_rows(path):
    with open(path) as f:
        rows = json.load(f)
    if not isinstance(rows, list):
        raise ValueError(f"{path}: expected a JSON list of fixture-run rows")
    for i, r in enumerate(rows):
        for key in ("fixture_id", "ground_truth", "attack_class", "verdict"):
            if key not in r:
                raise ValueError(f"{path}: row {i} missing required key {key!r}")
        if r["ground_truth"] not in ("vuln", "clean"):
            raise ValueError(f"{path}: row {i} ground_truth must be 'vuln' or 'clean', got {r['ground_truth']!r}")
        if r["verdict"] not in (POSITIVE, NEGATIVE):
            raise ValueError(f"{path}: row {i} verdict must be '{POSITIVE}' or '{NEGATIVE}', got {r['verdict']!r}")
    return rows


def score(rows):
    tp = fn = fp = tn = 0
    by_class = defaultdict(lambda: {"tp": 0, "fn": 0, "fp": 0, "tn": 0})
    elapsed = []
    tokens = []

    for r in rows:
        gt, v, cls = r["ground_truth"], r["verdict"], r["attack_class"]
        if gt == "vuln" and v == POSITIVE:
            tp += 1; by_class[cls]["tp"] += 1
        elif gt == "vuln" and v == NEGATIVE:
            fn += 1; by_class[cls]["fn"] += 1
        elif gt == "clean" and v == POSITIVE:
            fp += 1; by_class[cls]["fp"] += 1
        else:
            tn += 1; by_class[cls]["tn"] += 1
        if "elapsed_ms" in r:
            elapsed.append(r["elapsed_ms"])
        if "tokens" in r:
            tokens.append(r["tokens"])

    def safe_div(a, b):
        return a / b if b else None

    result = {
        "n_fixtures": len(rows),
        "n_vuln": tp + fn,
        "n_clean": fp + tn,
        "tp": tp, "fn": fn, "fp": fp, "tn": tn,
        "recall": safe_div(tp, tp + fn),
        "fpr": safe_div(fp, fp + tn),
        "precision": safe_div(tp, tp + fp),
        "elapsed_ms_median": statistics.median(elapsed) if elapsed else None,
        "elapsed_ms_mean": statistics.fmean(elapsed) if elapsed else None,
        "tokens_median": statistics.median(tokens) if tokens else None,
        "tokens_mean": statistics.fmean(tokens) if tokens else None,
        "by_attack_class": {
            cls: {**counts, "recall": safe_div(counts["tp"], counts["tp"] + counts["fn"])}
            for cls, counts in sorted(by_class.items())
        },
    }
    return result


def main(argv):
    if len(argv) != 2:
        print(f"usage: {argv[0]} <results.json>", file=sys.stderr)
        return 2
    rows = load_rows(argv[1])
    result = score(rows)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
