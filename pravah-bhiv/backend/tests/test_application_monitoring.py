import json
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from monitoring import application_monitoring as monitoring
from security.auth import TokenAuth


@pytest.fixture
def monitoring_client(tmp_path, monkeypatch):
    monkeypatch.setenv("PRAVAH_APPLICATION_MONITORING_ENABLED", "true")
    monkeypatch.setenv("PRAVAH_APPLICATION_REGISTRY_FILE", str(tmp_path / "applications.json"))
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("JWT_SECRET_KEY", "unit-test-monitoring-secret-with-32-bytes")
    auth = TokenAuth(secret_key="unit-test-monitoring-secret-with-32-bytes")
    monkeypatch.setattr(monitoring, "get_auth", lambda: auth)

    app = FastAPI()
    app.include_router(monitoring.router)
    return TestClient(app), auth, tmp_path / "applications.json"


def register_application(registry_path, authorized_users=("ishan",)):
    registry_path.write_text(
        json.dumps([{
            "id": "pilot-app",
            "name": "Pilot App",
            "deployment": "docker-compose",
            "authorized_users": list(authorized_users),
        }]),
        encoding="utf-8",
    )


def bearer(auth, user_id="ishan"):
    return {"Authorization": f"Bearer {auth.generate_token(user_id)}"}


def test_monitoring_requires_a_bearer_token(monitoring_client):
    client, _, registry_path = monitoring_client
    register_application(registry_path)

    response = client.get("/api/monitoring/applications")

    assert response.status_code == 401


def test_monitoring_routes_are_registered_on_observer():
    import observer_server

    response = TestClient(observer_server.app).get("/api/monitoring/applications")

    assert response.status_code == 401


def test_monitoring_fails_closed_when_disabled_or_registry_is_invalid(
    monitoring_client, monkeypatch
):
    client, auth, registry_path = monitoring_client
    register_application(registry_path)
    monkeypatch.setenv("PRAVAH_APPLICATION_MONITORING_ENABLED", "false")

    disabled = client.get("/api/monitoring/applications", headers=bearer(auth))
    assert disabled.status_code == 503

    monkeypatch.setenv("PRAVAH_APPLICATION_MONITORING_ENABLED", "true")
    registry_path.write_text("{}", encoding="utf-8")
    invalid_registry = client.get("/api/monitoring/applications", headers=bearer(auth))
    assert invalid_registry.status_code == 503


def test_metrics_are_allowlisted_and_user_analytics_are_not_fabricated(
    monitoring_client, monkeypatch
):
    client, auth, registry_path = monitoring_client
    register_application(registry_path)
    monkeypatch.setenv("PRAVAH_PROMETHEUS_URL", "http://prometheus.test")
    queries = []

    def fake_get(url, params, timeout):
        query = params["query"]
        queries.append(query)
        if query.startswith("up{"):
            result = [
                {"metric": {"pravah_application": "pilot-app"}, "value": [1, "1"]},
                {"metric": {"pravah_application": "unregistered"}, "value": [1, "1"]},
            ]
        elif "container_cpu_usage_seconds_total" in query:
            result = [{"metric": {"pravah_application": "pilot-app"}, "value": [1, "0.25"]}]
        elif "container_memory_working_set_bytes" in query:
            result = [{"metric": {"pravah_application": "pilot-app"}, "value": [1, "1024"]}]
        else:
            result = []
        return SimpleNamespace(
            raise_for_status=lambda: None,
            json=lambda: {"status": "success", "data": {"result": result}},
        )

    monkeypatch.setattr(monitoring.requests, "get", fake_get)

    response = client.get("/api/monitoring/applications", headers=bearer(auth))

    assert response.status_code == 200
    payload = response.json()
    assert len(payload["applications"]) == 1
    assert payload["applications"][0]["id"] == "pilot-app"
    assert payload["applications"][0]["status"] == "healthy"
    assert payload["applications"][0]["cpu_cores"] == 0.25
    assert payload["applications"][0]["memory_bytes"] == 1024
    assert payload["applications"][0]["requests_per_second"] is None
    assert payload["applications"][0]["user_analytics"] == "not_integrated"
    assert all('pravah_application=~"^(pilot-app)$"' in query for query in queries)


def test_logs_are_scoped_to_authorized_apps_and_bounded(
    monitoring_client, monkeypatch
):
    client, auth, registry_path = monitoring_client
    register_application(registry_path, authorized_users=("ishan",))
    monkeypatch.setenv("PRAVAH_LOKI_URL", "http://loki.test")
    captured = {}

    def fake_get(url, params, timeout):
        captured.update(params)
        return SimpleNamespace(
            raise_for_status=lambda: None,
            json=lambda: {
                "status": "success",
                "data": {
                    "result": [{
                        "stream": {"stream": "stdout", "container_name": "web-1"},
                        "values": [
                            ["2", "latest password=secret Bearer example.jwt.value"],
                            ["1", "earlier"],
                        ]
                    }]
                },
            },
        )

    monkeypatch.setattr(monitoring.requests, "get", fake_get)

    denied = client.get(
        "/api/monitoring/applications/pilot-app/logs",
        headers=bearer(auth, "someone-else"),
    )
    assert denied.status_code == 404

    invalid_limit = client.get(
        "/api/monitoring/applications/pilot-app/logs?limit=1001",
        headers=bearer(auth),
    )
    assert invalid_limit.status_code == 422

    response = client.get(
        "/api/monitoring/applications/pilot-app/logs?limit=1&lookback_minutes=30",
        headers=bearer(auth),
    )
    assert response.status_code == 200
    assert response.json()["logs"] == [{
        "timestamp": "2",
        "line": "latest password=[REDACTED] Bearer [REDACTED]",
        "stream": "stdout",
        "container": "web-1",
    }]
    assert captured["query"] == '{pravah_application="pilot-app"}'
    assert captured["limit"] == 1
    assert captured["direction"] == "backward"


def test_live_log_sse_is_authenticated_bounded_and_resumable(
    monitoring_client, monkeypatch
):
    client, auth, registry_path = monitoring_client
    register_application(registry_path)
    monkeypatch.setenv("PRAVAH_LOKI_URL", "http://loki.test")
    timestamp = str(time.time_ns() - 1_000_000)
    captured = {}

    def fake_get(url, params, timeout):
        captured.update(params)
        return SimpleNamespace(
            raise_for_status=lambda: None,
            json=lambda: {
                "status": "success",
                "data": {
                    "result": [{
                        "stream": {"stream": "stderr"},
                        "values": [[timestamp, "password=secret live event"]],
                    }]
                },
            },
        )

    monkeypatch.setattr(monitoring.requests, "get", fake_get)

    invalid_cursor = client.get(
        "/api/monitoring/applications/pilot-app/logs/live?duration_seconds=1",
        headers={**bearer(auth), "Last-Event-ID": "not-a-cursor"},
    )
    assert invalid_cursor.status_code == 400

    with client.stream(
        "GET",
        "/api/monitoring/applications/pilot-app/logs/live?duration_seconds=1",
        headers={**bearer(auth), "Last-Event-ID": f"{timestamp}:0123456789ab"},
    ) as response:
        body = "".join(response.iter_text())

    assert response.status_code == 200
    assert "event: log" in body
    assert "password=[REDACTED] live event" in body
    assert "stderr" in body
    assert captured["direction"] == "forward"
    assert captured["limit"] == 100
    assert captured["start"] == timestamp
