"""Read-only, allowlisted integrations for application monitoring data."""

import hashlib
import json
import logging
import math
import os
import re
import time
from pathlib import Path
from typing import Any

import requests
from fastapi import APIRouter, Depends, Header, HTTPException, Query

from security.auth import get_auth


router = APIRouter(prefix="/api/monitoring", tags=["application-monitoring"])
logger = logging.getLogger("pravah.application_monitoring")
_APP_ID = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")
_DEFAULT_REGISTRY = Path(__file__).with_name("applications.json")
_BEARER_SECRET = re.compile(r"(?i)\b(authorization\s*[:=]\s*bearer\s+|bearer\s+)[A-Za-z0-9._~+/-]+=*")
_SECRET_ASSIGNMENT = re.compile(
    r"""(?i)\b(password|passwd|secret|client[_-]?secret|credential|token|api[_-]?key)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)"""
)


def _redact_log_line(value: Any) -> str:
    line = str(value)
    line = _BEARER_SECRET.sub(r"\1[REDACTED]", line)
    line = _SECRET_ASSIGNMENT.sub(r"\1\2[REDACTED]", line)
    return line[:4096]


def _actor_id(authorization: str | None = Header(default=None)) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="A valid bearer token is required")

    token = authorization[7:].strip()
    if not token:
        raise HTTPException(status_code=401, detail="A valid bearer token is required")

    try:
        result = get_auth().verify_token(token)
    except ValueError as exc:
        logger.warning("Application monitoring authentication is unavailable: %s", exc)
        raise HTTPException(status_code=503, detail="Application monitoring authentication is not configured") from exc

    if not result.get("valid"):
        raise HTTPException(status_code=401, detail="Invalid or expired bearer token")
    actor = result.get("payload", {}).get("user_id")
    if not isinstance(actor, str) or not actor.strip() or len(actor.strip()) > 128:
        raise HTTPException(status_code=401, detail="Bearer token has no operator identity")
    return actor.strip()


def _load_registry() -> list[dict[str, Any]]:
    if os.getenv("PRAVAH_APPLICATION_MONITORING_ENABLED", "false").strip().lower() not in {"1", "true", "yes"}:
        raise HTTPException(status_code=503, detail="Application monitoring is disabled")

    registry_path = Path(os.getenv("PRAVAH_APPLICATION_REGISTRY_FILE", str(_DEFAULT_REGISTRY)))
    try:
        with registry_path.open(encoding="utf-8") as registry_file:
            applications = json.load(registry_file)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="Application registry is unavailable") from exc
    except (OSError, json.JSONDecodeError) as exc:
        logger.exception("Could not read the application monitoring registry")
        raise HTTPException(status_code=503, detail="Application registry is invalid") from exc

    if not isinstance(applications, list):
        raise HTTPException(status_code=503, detail="Application registry must contain a list")

    seen: set[str] = set()
    for application in applications:
        if not isinstance(application, dict):
            raise HTTPException(status_code=503, detail="Application registry entry is invalid")
        app_id = application.get("id")
        authorized_users = application.get("authorized_users")
        if (
            not isinstance(app_id, str)
            or not _APP_ID.fullmatch(app_id)
            or app_id in seen
            or not isinstance(application.get("name"), str)
            or not isinstance(authorized_users, list)
            or not all(isinstance(user, str) and user.strip() for user in authorized_users)
        ):
            raise HTTPException(status_code=503, detail="Application registry entry is invalid")
        seen.add(app_id)
    return applications


def _authorized_applications(actor: str) -> list[dict[str, Any]]:
    return [
        application
        for application in _load_registry()
        if actor in application["authorized_users"]
    ]


def _prometheus_results(query: str) -> list[dict[str, Any]]:
    base_url = os.getenv("PRAVAH_PROMETHEUS_URL", "").strip().rstrip("/")
    if not base_url:
        return []
    try:
        response = requests.get(
            f"{base_url}/api/v1/query",
            params={"query": query},
            timeout=(2, 5),
        )
        response.raise_for_status()
        payload = response.json()
    except (requests.RequestException, ValueError) as exc:
        logger.warning("Prometheus monitoring query failed: %s", type(exc).__name__)
        raise HTTPException(status_code=502, detail="Prometheus metrics are unavailable") from exc

    if (
        not isinstance(payload, dict)
        or payload.get("status") != "success"
        or not isinstance(payload.get("data"), dict)
        or not isinstance(payload["data"].get("result"), list)
        or not all(
            isinstance(series, dict) and isinstance(series.get("metric"), dict)
            for series in payload["data"]["result"]
        )
    ):
        raise HTTPException(status_code=502, detail="Prometheus returned an invalid metrics response")
    return payload["data"]["result"]


def _metric_value(series: dict[str, Any]) -> float | None:
    try:
        value = float(series["value"][1])
    except (KeyError, IndexError, TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


@router.get("/applications")
def list_applications(actor: str = Depends(_actor_id)):
    applications = _authorized_applications(actor)
    logger.info(
        "application_monitoring_access actor=%s action=list_applications count=%d",
        hashlib.sha256(actor.encode()).hexdigest()[:16],
        len(applications),
    )

    if not applications:
        return {
            "status": "not_configured" if not _load_registry() else "no_authorized_applications",
            "sources": {
                "prometheus": "configured" if os.getenv("PRAVAH_PROMETHEUS_URL") else "not_configured",
                "analytics": "not_integrated",
            },
            "applications": [],
        }

    prometheus_url = os.getenv("PRAVAH_PROMETHEUS_URL", "").strip()
    metrics: dict[str, dict[str, Any]] = {
        app["id"]: {"targets": [], "cpu_cores": None, "memory_bytes": None, "requests_per_second": None}
        for app in applications
    }

    if prometheus_url:
        application_selector = (
            'pravah_application=~"^('
            + "|".join(application["id"] for application in applications)
            + ')$"'
        )
        query_results = {
            "targets": _prometheus_results(f"up{{{application_selector}}}"),
            "cpu_cores": _prometheus_results(
                f"sum by (pravah_application) (rate(container_cpu_usage_seconds_total{{{application_selector}}}[5m]))"
            ),
            "memory_bytes": _prometheus_results(
                f"sum by (pravah_application) (container_memory_working_set_bytes{{{application_selector}}})"
            ),
            "requests_per_second": _prometheus_results(
                f"sum by (pravah_application) (rate(http_requests_total{{{application_selector}}}[5m]))"
            ),
        }
        for metric, series_list in query_results.items():
            for series in series_list:
                app_id = series.get("metric", {}).get("pravah_application")
                if app_id in metrics:
                    if metric == "targets":
                        metrics[app_id]["targets"].append(_metric_value(series))
                    else:
                        metrics[app_id][metric] = _metric_value(series)

    result = []
    for application in applications:
        app_metrics = metrics[application["id"]]
        targets = app_metrics.pop("targets")
        target_count = len(targets)
        status = "unknown" if not target_count or any(value is None for value in targets) else (
            "unhealthy" if any(value != 1 for value in targets) else "healthy"
        )
        result.append({
            "id": application["id"],
            "name": application["name"],
            "deployment": application.get("deployment", "unknown"),
            "status": status,
            "monitored_targets": target_count if target_count else None,
            "cpu_cores": app_metrics["cpu_cores"],
            "memory_bytes": app_metrics["memory_bytes"],
            "requests_per_second": app_metrics["requests_per_second"],
            "user_analytics": "not_integrated",
        })

    return {
        "status": "available" if prometheus_url else "not_configured",
        "sources": {
            "prometheus": "configured" if prometheus_url else "not_configured",
            "analytics": "not_integrated",
        },
        "applications": result,
    }


@router.get("/applications/{app_id}/logs")
def get_application_logs(
    app_id: str,
    limit: int = Query(default=100, ge=1, le=1000),
    lookback_minutes: int = Query(default=60, ge=1, le=360),
    actor: str = Depends(_actor_id),
):
    application = next(
        (app for app in _authorized_applications(actor) if app["id"] == app_id),
        None,
    )
    if application is None:
        raise HTTPException(status_code=404, detail="Application not found")

    loki_url = os.getenv("PRAVAH_LOKI_URL", "").strip().rstrip("/")
    if not loki_url:
        raise HTTPException(status_code=503, detail="Application log source is not configured")

    end_ns = time.time_ns()
    start_ns = end_ns - lookback_minutes * 60 * 1_000_000_000
    query = '{pravah_application="' + application["id"] + '"}'
    try:
        response = requests.get(
            f"{loki_url}/loki/api/v1/query_range",
            params={
                "query": query,
                "start": str(start_ns),
                "end": str(end_ns),
                "limit": limit,
                "direction": "backward",
            },
            timeout=(2, 5),
        )
        response.raise_for_status()
        payload = response.json()
    except (requests.RequestException, ValueError) as exc:
        logger.warning("Loki log query failed: %s", type(exc).__name__)
        raise HTTPException(status_code=502, detail="Application logs are unavailable") from exc

    if (
        not isinstance(payload, dict)
        or payload.get("status") != "success"
        or not isinstance(payload.get("data"), dict)
        or not isinstance(payload["data"].get("result"), list)
    ):
        raise HTTPException(status_code=502, detail="Loki returned an invalid log response")

    streams = payload["data"]["result"]
    if any(not isinstance(stream, dict) or not isinstance(stream.get("values"), list) for stream in streams):
        raise HTTPException(status_code=502, detail="Loki returned an invalid log stream")

    logs = []
    for stream in streams:
        for entry in stream["values"]:
            if (
                isinstance(entry, list)
                and len(entry) == 2
                and isinstance(entry[0], str)
            ):
                logs.append({"timestamp": entry[0], "line": _redact_log_line(entry[1])})
    logs.sort(key=lambda entry: entry["timestamp"], reverse=True)
    logs = logs[:limit]
    logger.info(
        "application_monitoring_access actor=%s action=read_logs app_id=%s line_count=%d",
        hashlib.sha256(actor.encode()).hexdigest()[:16],
        application["id"],
        len(logs),
    )
    return {
        "application_id": application["id"],
        "application_name": application["name"],
        "status": "available" if logs else "no_logs_in_retention",
        "lookback_minutes": lookback_minutes,
        "limit": limit,
        "logs": logs,
    }
