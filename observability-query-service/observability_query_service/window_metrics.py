# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

"""Conservative service-level calculations over stored cumulative samples."""

import json
import math
import re
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from urllib.parse import urlencode

from .repository import SourceUnavailable

MAX_SERIES = 20000
MAX_SAMPLES = 200000
MAX_WINDOW_SECONDS = 86400
BASELINE_SECONDS = 3600
INTERNAL_LABELS = {"__name__", "service_name", "instance", "otel_start_ns", "otel_metric_kind", "otel_metric_unit", "le"}


def _timestamp(value):
    if not isinstance(value, str):
        raise ValueError("from and to must be timezone-aware ISO 8601 timestamps")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError()
        delta = parsed.astimezone(timezone.utc) - datetime(1970, 1, 1, tzinfo=timezone.utc)
        return Decimal(delta.days * 86400 + delta.seconds) + Decimal(delta.microseconds) / 1000000
    except (ValueError, OverflowError):
        raise ValueError("from and to must be timezone-aware ISO 8601 timestamps") from None


def _metric_names(repository, key, requested_type=None):
    if not isinstance(key, str):
        raise ValueError("metric must be a catalog name")
    name = repository.METRICS.get(key)
    if name and name.endswith("_total"):
        if requested_type not in (None, "counter"):
            raise ValueError("requested type does not match the catalog")
        return "counter", [name]
    # Histogram 目录条目为 native 直方图基名（无 _sum/_count/_bucket 后缀）。
    if name:
        if requested_type not in (None, "histogram"):
            raise ValueError("requested type does not match the catalog")
        return "histogram", [name]
    if requested_type not in {"counter", "histogram", "gauge"} or not re.fullmatch(r"[a-zA-Z_:][a-zA-Z0-9_:]{0,199}", key):
        raise ValueError("metric must name a catalog entry or a Prometheus metric with type counter, histogram, or gauge")
    if requested_type == "counter" and key.endswith("_total"):
        return requested_type, [key]
    if requested_type in ("histogram", "gauge"):
        return requested_type, [key]
    raise ValueError("counter names must end in _total; histogram and gauge names are used as-is")


def _samples(repository, name, service, start, end):
    seconds = int(end - start) + BASELINE_SECONDS + 2
    expression = name + "{service_name=" + json.dumps(service, ensure_ascii=True) + "}[" + str(seconds) + "s]"
    params = urlencode({"query": expression, "time": str(end)})
    payload = repository._request_json(repository.prometheus_url + "/api/v1/query?" + params)
    if payload.get("status") != "success" or payload.get("warnings") or payload.get("infos"):
        raise SourceUnavailable("Prometheus returned an error or a partial query warning")
    data = payload.get("data", {})
    if data.get("resultType") != "matrix" or not isinstance(data.get("result"), list):
        raise SourceUnavailable("Prometheus returned an invalid range vector")
    return data["result"]


def _delta(row, start, end, monotonic=True, expected_kind=None, require_metadata=False):
    labels = row.get("metric", {})
    reasons = set()
    if expected_kind and (("otel_metric_kind" in labels and labels["otel_metric_kind"] != expected_kind)
                          or (require_metadata and (labels.get("otel_metric_kind") != expected_kind or "otel_metric_unit" not in labels))):
        reasons.add("missing_metric_metadata")
    if not labels.get("instance"):
        reasons.add("missing_instance")
    origin = labels.get("otel_start_ns", "")
    if not isinstance(origin, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", origin):
        reasons.add("missing_start")
        origin = None
    else:
        origin = Decimal(origin) / Decimal(1000000000)
    try:
        points = [(Decimal(str(t)), float(v)) for t, v in row.get("values", [])]
        if any(not t.is_finite() or not math.isfinite(v) for t, v in points):
            raise ValueError()
        if any(points[i][0] >= points[i + 1][0] for i in range(len(points) - 1)):
            raise ValueError()
        if monotonic and (any(v < 0 for _, v in points) or any(points[i][1] > points[i + 1][1] for i in range(len(points) - 1))):
            raise ValueError()
    except (TypeError, ValueError, InvalidOperation):
        return None, {"invalid_samples"}, None
    inside = [(t, v) for t, v in points if start < t <= end]
    if not inside:
        return None, {"no_window_samples"}, None
    last_t, last_v = inside[-1]
    if last_t < end:
        reasons.add("last_sample_before_end")
    if origin is None or origin >= points[0][0]:
        reasons.add("unknown_start")
        return None, reasons, last_t
    if reasons.intersection({"missing_instance", "missing_start", "missing_metric_metadata"}):
        return None, reasons, last_t
    if start <= origin:
        return last_v, reasons, last_t
    before = [(t, v) for t, v in points if t <= start]
    if not before:
        return None, reasons | {"missing_baseline"}, last_t
    reasons.add("sampled_boundary")
    return last_v - before[-1][1], reasons, last_t


def _overlapping(rows):
    lifetimes = {}
    for row in rows:
        labels = row.get("metric", {})
        origin = labels.get("otel_start_ns", "")
        if not isinstance(origin, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", origin):
            continue
        try:
            last = max(Decimal(str(point[0])) for point in (row.get("values") or row.get("histograms") or []))
            if not last.is_finite():
                continue
        except (ValueError, TypeError, InvalidOperation):
            continue
        identity = tuple(sorted((k, v) for k, v in labels.items() if k != "otel_start_ns"))
        lifetimes.setdefault(identity, []).append((Decimal(origin) / 1000000000, last))
    overlaps = set()
    for identity, intervals in lifetimes.items():
        intervals.sort()
        if any(intervals[i][1] >= intervals[i + 1][0] for i in range(len(intervals) - 1)):
            overlaps.add(identity)
    return overlaps


def query_window(repository, query):
    if not isinstance(query, dict):
        raise ValueError("body must be an object")
    start, end = _timestamp(query.get("from")), _timestamp(query.get("to"))
    if end <= start or end - start > MAX_WINDOW_SECONDS:
        raise ValueError("window must be positive and at most 24 hours")
    service = query.get("service")
    if not isinstance(service, str) or not service.strip() or len(service) > 200:
        raise ValueError("service must be a nonempty string of at most 200 characters")
    kind, names = _metric_names(repository, query.get("metric"), query.get("type"))
    expected_kind = kind if query.get("metric") not in repository.METRICS and query.get("type") else None
    rows = [_samples(repository, name, service, start, end) for name in names]
    if sum(map(len, rows)) > MAX_SERIES or sum(len(r.get("values") or r.get("histograms") or []) for group in rows for r in group) > MAX_SAMPLES:
        raise ValueError("query exceeds the series or sample limit")
    result = {"scope": "service", "window": {"from": query["from"], "to": query["to"], "bounds": "(from,to]"},
              "metric": query["metric"], "type": kind, "groups": [], "partial": True,
              "sourceStatus": {"metric": {"status": "ready" if any(rows) else "empty"}}}
    groups = {}
    if kind == "counter":
        overlaps = _overlapping(rows[0])
        for row in rows[0]:
            labels = row.get("metric", {})
            dimensions = tuple(sorted((k, v) for k, v in labels.items() if k not in INTERNAL_LABELS - {"le"}))
            group = groups.setdefault(dimensions, {"value": 0, "valid": True, "reasons": set(), "units": set()})
            if "otel_metric_unit" in labels:
                group["units"].add(labels["otel_metric_unit"])
            value, reasons, _ = _delta(row, start, end, expected_kind=kind, require_metadata=bool(expected_kind))
            identity = tuple(sorted((k, v) for k, v in labels.items() if k != "otel_start_ns"))
            if identity in overlaps:
                value = None
                reasons.add("overlapping_lifecycles")
            group["reasons"].update(reasons)
            if value is None:
                group["valid"] = False
            else:
                group["value"] += value
                if not math.isfinite(group["value"]):
                    group["valid"] = False
                    group["reasons"].add("invalid_samples")
        for dimensions, group in groups.items():
            if len(group["units"]) > 1:
                group["valid"] = False
                group["reasons"].add("incompatible_units")
            result["groups"].append({"dimensions": dict(dimensions), "value": group["value"] if group["valid"] else None,
                                     "unit": next(iter(group["units"])) if len(group["units"]) == 1 else None,
                                     "quality": {"status": "incomplete", "reasons": sorted(group["reasons"] | {"delivery_unknown"}),
                                                 "deliveryEvidence": "unknown"}})
    elif kind == "histogram":
        result["groups"] = _histograms(rows, start, end, require_metadata=bool(expected_kind))
    else:
        result["groups"] = _gauges(rows[0], start, end)
    return result


def _gauges(rows, start, end):
    output = []
    for row in rows:
        labels = row.get("metric", {})
        dimensions = {k: v for k, v in labels.items() if k not in INTERNAL_LABELS - {"le"}}
        dimensions["instance"] = labels.get("instance")
        reasons = {"delivery_unknown"}
        if not labels.get("instance"):
            reasons.add("missing_instance")
        if labels.get("otel_metric_kind") != "gauge" or "otel_metric_unit" not in labels:
            reasons.add("missing_metric_metadata")
        try:
            points = [(Decimal(str(t)), float(value)) for t, value in row.get("values", [])]
            if any(not t.is_finite() or not math.isfinite(value) for t, value in points):
                raise ValueError()
            if any(points[i][0] >= points[i + 1][0] for i in range(len(points) - 1)):
                raise ValueError()
            inside = [(t, value) for t, value in points if start < t <= end]
        except (TypeError, ValueError, InvalidOperation):
            inside = []
            reasons.add("invalid_samples")
        if not inside:
            reasons.add("no_window_samples")
        elif inside[-1][0] < end:
            reasons.add("last_sample_before_end")
        valid = inside and not reasons.intersection({"missing_instance", "missing_metric_metadata", "invalid_samples"})
        output.append({"dimensions": dimensions, "value": inside[-1][1] if valid else None,
                       "unit": labels.get("otel_metric_unit"),
                       "observedAtUnixSeconds": str(inside[-1][0]) if valid else None,
                       "quality": {"status": "incomplete", "reasons": sorted(reasons), "deliveryEvidence": "unknown"}})
    return output


def _histogram_samples(row):
    """native 直方图序列：[ts, {count, sum}] 样本（实例内累计单调）。非法返回 None。"""
    try:
        samples = []
        for point in row.get("histograms", []):
            timestamp = Decimal(str(point[0]))
            histogram = point[1] or {}
            count, total = float(histogram["count"]), float(histogram["sum"])
            if not timestamp.is_finite() or not math.isfinite(count) or not math.isfinite(total):
                raise ValueError()
            samples.append((timestamp, count, total))
        if not samples or any(samples[i][0] >= samples[i + 1][0] for i in range(len(samples) - 1)):
            raise ValueError()
        return samples
    except (TypeError, ValueError, KeyError, IndexError, InvalidOperation):
        return None


def _histograms(rows, start, end, require_metadata=False):
    # native 直方图：单序列（基名），count/sum 从 histogram 样本取，边界口径复用 _delta。
    groups = {}
    overlaps = _overlapping(rows[0])
    for row in rows[0]:
        labels = row.get("metric", {})
        dimensions = tuple(sorted((k, v) for k, v in labels.items() if k not in INTERNAL_LABELS))
        group = groups.setdefault(dimensions, {"count": 0.0, "sum": 0.0, "valid": True, "reasons": set(), "units": set()})
        if "otel_metric_unit" in labels:
            group["units"].add(labels["otel_metric_unit"])
        identity = tuple(sorted((k, v) for k, v in labels.items() if k != "otel_start_ns"))
        if identity in overlaps:
            group["valid"] = False
            group["reasons"].add("overlapping_lifecycles")
        samples = _histogram_samples(row)
        if samples is None:
            group["valid"] = False
            group["reasons"].add("invalid_samples")
            continue
        values = {}
        for component in ("count", "sum"):
            index = 0 if component == "count" else 1
            component_row = {"metric": labels, "values": [[timestamp, sample[index]] for timestamp, *sample in samples]}
            value, reasons, _ = _delta(component_row, start, end, monotonic=component == "count",
                                       expected_kind="histogram", require_metadata=require_metadata)
            group["reasons"].update(reasons)
            values[component] = value
        if any(value is None for value in values.values()):
            group["valid"] = False
            continue
        group["count"] += values["count"]
        group["sum"] += values["sum"]
        if not all(math.isfinite(value) for value in (group["count"], group["sum"])):
            group["valid"] = False
            group["reasons"].add("invalid_samples")
    output = []
    for dimensions, group in groups.items():
        if len(group["units"]) > 1:
            group["valid"] = False
            group["reasons"].add("incompatible_units")
        valid = group["valid"]
        output.append({"dimensions": dict(dimensions), "count": group["count"] if valid else None,
                       "unit": next(iter(group["units"])) if len(group["units"]) == 1 else None,
                       "sum": group["sum"] if valid else None,
                       "average": group["sum"] / group["count"] if valid and group["count"] else None,
                       "buckets": None,
                       "quality": {"status": "incomplete", "reasons": sorted(group["reasons"] | {"delivery_unknown"}),
                                   "deliveryEvidence": "unknown"}})
    return output
