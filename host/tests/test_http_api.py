import asyncio
import socket
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest
from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer

from interviewer.__main__ import _serve_config
from interviewer.config import load_config
from interviewer.focus import INTENT
from interviewer.http_api import RUNTIME_KEY, create_app


def make_config(tmp_path):
    return load_config(
        tmp_path / ".env",
        environ={"GEMINI_API_KEY": "test-key", "LOCAL_PORT": "8765"},
    )


def start_payload(*, code="class Solution: pass", version=1):
    return {
        "protocolVersion": 1,
        "pageUrl": "https://leetcode.com/problems/two-sum/",
        "problemSlug": "two-sum",
        "problemTitle": "Two Sum",
        "problemText": "Find two numbers that add to a target. " * 20,
        "language": "python3",
        "code": code,
        "codeVersion": version,
    }


class FakeController:
    def __init__(self, starter=None):
        self.starter = starter
        self.volume = 1.0

    async def start(self, payload, state):
        if self.starter is not None:
            await self.starter(payload, state)

    async def stop(self):
        return None

    def log_code_update(self, result, state, **kwargs):
        del result, state, kwargs

    def log_interaction_mode(self, source, state):
        pass

    def get_volume(self):
        return self.volume

    def set_volume(self, value):
        self.volume = value


def make_app(config, starter=None):
    return create_app(config, controller=FakeController(starter))


@pytest.mark.asyncio
async def test_health_and_status_endpoints(tmp_path):
    client = TestClient(TestServer(make_app(make_config(tmp_path))))
    await client.start_server()
    try:
        health = await client.get("/health")
        assert health.status == 200
        assert await health.json() == {
            "ok": True,
            "protocolVersion": 1,
            "hostVersion": "0.1.8",
            "sessionStatus": "stopped",
            "port": 8765,
        }

        status = await client.get("/session/status")
        status_body = await status.json()
        assert status.status == 200
        assert status_body["status"] == "stopped"
        assert status_body["running"] is False
        assert status_body["model"] == "gemini-live-1"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_decisions_follow_completed_calls_and_clear_when_stopped(tmp_path):
    app = make_app(make_config(tmp_path))
    state = app[RUNTIME_KEY].state
    async with TestClient(TestServer(app)) as client:
        await client.post("/session/start", json=start_payload())
        initial = await (await client.get("/session/decisions")).json()
        assert initial["running"] and initial["decision"] is None
        assert initial["criteria"] == INTENT["criteria"]
        assert initial["model"] == "gemini-decision-2"
        assert "code" not in initial and "history" not in initial

        async def follow(revision):
            response = await client.get(f"/session/decisions?after={revision}")
            assert response.headers["Cache-Control"] == "no-store"
            return await response.json()

        pending = asyncio.create_task(follow(initial["revision"]))
        await asyncio.sleep(0.05)
        assert not pending.done()
        decision = {"choice": "quiet", "probabilities": {"quiet": 1}, "source": "gemini"}
        state.publish_decision(decision)
        update = await asyncio.wait_for(pending, timeout=1)
        assert update["decision"] == decision
        assert update["revision"] != initial["revision"]
        assert (await (await client.get("/session/decisions")).json()) == update

        pending = asyncio.create_task(follow(update["revision"]))
        await asyncio.sleep(0.02)
        state.set_voice_status("speaking")
        update = await asyncio.wait_for(pending, timeout=1)
        assert update["voiceStatus"] == "speaking" and update["decision"] == decision

        state.set_interaction_mode("focus", automatic=True)
        state.set_voice_status("focused")
        update = await follow(update["revision"])
        assert update["automaticFocus"] is True

        pending = asyncio.create_task(follow(update["revision"]))
        await client.post("/session/stop", json={})
        stopped = await asyncio.wait_for(pending, timeout=1)
        assert not stopped["running"] and stopped["decision"] is None
        assert stopped["voiceStatus"] is None
        assert state.latest_decision is None


@pytest.mark.asyncio
async def test_audio_volume_endpoint_round_trips_volume(tmp_path):
    client = TestClient(TestServer(make_app(make_config(tmp_path))))
    await client.start_server()
    try:
        initial = await client.get("/audio/volume")
        assert initial.status == 200
        assert (await initial.json())["volume"] == 1.0

        updated = await client.post("/audio/volume", json={"volume": 0.35})
        assert updated.status == 200
        assert (await updated.json())["volume"] == 0.35

        invalid = await client.post("/audio/volume", json={"volume": 1.1})
        assert invalid.status == 400
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_malformed_json_is_rejected(tmp_path):
    client = TestClient(TestServer(make_app(make_config(tmp_path))))
    await client.start_server()
    try:
        response = await client.post(
            "/session/code",
            data=b"{not-json",
            headers={"Content-Type": "application/json"},
        )
        assert response.status == 400
        assert "Malformed JSON" in (await response.json())["error"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_extension_cors_preflight_is_allowed(tmp_path):
    client = TestClient(TestServer(make_app(make_config(tmp_path))))
    await client.start_server()
    try:
        response = await client.options(
            "/session/not-a-route",
            headers={"Origin": "moz-extension://test-extension"},
        )
        assert response.status == 204
        assert response.headers["Access-Control-Allow-Origin"] == "moz-extension://test-extension"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_second_simultaneous_session_replaces_active_session(tmp_path):
    async def fake_starter(payload, state):
        return None

    client = TestClient(
        TestServer(make_app(make_config(tmp_path), fake_starter))
    )
    await client.start_server()
    try:
        first = await client.post("/session/start", json=start_payload())
        second = await client.post("/session/start", json=start_payload(version=2))
        assert first.status == 200
        assert second.status == 200
        assert (await second.json())["ok"] is True
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_activity_endpoint_marks_typing(tmp_path):
    async def fake_starter(payload, state):
        return None

    app = make_app(make_config(tmp_path), fake_starter)
    client = TestClient(TestServer(app))
    await client.start_server()
    try:
        await client.post("/session/start", json=start_payload())
        response = await client.post(
            "/session/activity",
            json={"protocolVersion": 1, "activity": "typing"},
        )
        assert response.status == 200
        assert (await response.json())["ok"] is True
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_startup_failure_is_not_overwritten_as_running(tmp_path):
    async def fake_starter(payload, state):
        del payload
        state.mark_error("Gemini free-tier quota is unavailable or exhausted. No paid fallback was attempted.")

    client = TestClient(
        TestServer(make_app(make_config(tmp_path), fake_starter))
    )
    await client.start_server()
    try:
        response = await client.post("/session/start", json=start_payload())
        body = await response.json()
        assert response.status == 502
        assert body["ok"] is False
        assert "free-tier quota" in body["error"]

        status = await client.get("/session/status")
        status_body = await status.json()
        assert status_body["status"] == "error"
        assert status_body["running"] is False
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_stop_is_idempotent(tmp_path):
    client = TestClient(TestServer(make_app(make_config(tmp_path))))
    await client.start_server()
    try:
        first = await client.post("/session/stop")
        second = await client.post("/session/stop")
        assert first.status == 200
        assert second.status == 200
        assert (await second.json())["status"] == "stopped"
    finally:
        await client.close()


@pytest.mark.parametrize(("initial_url", "same_problem_url", "different_problem_url"), [
    (
        "https://leetcode.com/problems/two-sum/",
        "https://leetcode.com/problems/two-sum/description/",
        "https://leetcode.com/problems/valid-parentheses/",
    ),
    (
        "https://neetcode.io/problems/two-sum/question?list=neetcode150",
        "https://neetcode.io/problems/two-sum/submissions",
        "https://leetcode.com/problems/two-sum/",
    ),
])
@pytest.mark.asyncio
async def test_problem_change_is_visible_in_host_status(
    tmp_path, initial_url, same_problem_url, different_problem_url,
):
    async def fake_starter(payload, state):
        del payload, state

    client = TestClient(
        TestServer(make_app(make_config(tmp_path), fake_starter))
    )
    await client.start_server()
    try:
        started = await client.post("/session/start", json={**start_payload(), "pageUrl": initial_url})
        assert started.status == 200
        code_update = {
            "protocolVersion": 1,
            "pageUrl": same_problem_url,
            "language": "python3",
            "code": "pass",
            "codeVersion": 2,
        }
        updated = await client.post("/session/code", json=code_update)
        assert updated.status == 200
        changed = await client.post(
            "/session/code",
            json={**code_update, "pageUrl": different_problem_url, "codeVersion": 3},
        )
        assert changed.status == 409
        assert "active problem changed" in (await changed.json())["error"]

        status = await client.get("/session/status")
        status_body = await status.json()
        assert "active problem changed" in status_body["lastError"]
        assert status_body["status"] == "running"
    finally:
        await client.post("/session/stop")
        await client.close()


@pytest.mark.asyncio
async def test_auto_focus_preference_and_review_status(tmp_path):
    app = make_app(make_config(tmp_path))
    state = app[RUNTIME_KEY].state
    async with TestClient(TestServer(app)) as client:
        payload = start_payload()
        payload["autoFocusEnabled"] = "false"
        assert (await client.post("/session/start", json=payload)).status == 400
        payload["autoFocusEnabled"] = False
        assert (await client.post("/session/start", json=payload)).status == 200
        assert not state.auto_focus_enabled
        for enabled in (True, False):
            state.set_interaction_mode("focus", automatic=not enabled)
            change = {"protocolVersion": 1, "autoFocusEnabled": enabled}
            assert (await client.post("/session/mode", json=change)).status == 200
            status = await (await client.get("/session/status")).json()
            assert status["autoFocusEnabled"] is enabled
            assert status["interactionMode"] == ("focus" if enabled else "conversation")
        state.set_review_status("unavailable")
        assert (await (await client.get("/session/decisions")).json())["reviewStatus"] == "unavailable"
        await client.post("/session/stop")
        assert state.auto_focus_enabled and state.review_status is None


@pytest.mark.asyncio
async def test_interaction_mode_endpoint_updates_public_status(tmp_path):
    async def fake_starter(payload, state):
        del payload, state

    client = TestClient(TestServer(make_app(make_config(tmp_path), fake_starter)))
    await client.start_server()
    try:
        await client.post("/session/start", json=start_payload())
        changed = await client.post(
            "/session/mode",
            json={"protocolVersion": 1, "mode": "focus"},
        )
        assert changed.status == 200
        assert (await changed.json())["interactionMode"] == "focus"
        status = await client.get("/session/status")
        assert (await status.json())["interactionMode"] == "focus"
        invalid = await client.post(
            "/session/mode",
            json={"protocolVersion": 1, "mode": "quiet"},
        )
        assert invalid.status == 400
    finally:
        await client.post("/session/stop")
        await client.close()


@pytest.mark.asyncio
async def test_ordinary_browser_origin_is_rejected(tmp_path):
    client = TestClient(TestServer(make_app(make_config(tmp_path))))
    await client.start_server()
    try:
        response = await client.get(
            "/health", headers={"Origin": "https://example.com"}
        )
        assert response.status == 403
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_stop_drains_response_and_allows_fresh_host(tmp_path, monkeypatch):
    config = replace(make_config(tmp_path), local_port=0)
    start_site = web.TCPSite.start
    ports = asyncio.Queue()

    async def notify_started(site):
        await start_site(site)
        ports.put_nowait(site._runner.addresses[0][1])

    monkeypatch.setattr(web.TCPSite, "start", notify_started)
    async with ClientSession() as client:
        for _ in range(2):
            controller = FakeController()
            controller.stop = AsyncMock()
            app = create_app(config, controller=controller)
            server = asyncio.create_task(_serve_config(config, app, controller))
            try:
                port = await asyncio.wait_for(ports.get(), 5)
                config = replace(config, local_port=port)
                base = f"http://127.0.0.1:{port}"
                async with client.post(base + "/session/start", json=start_payload()) as response:
                    assert response.status == 200
                async with client.post(base + "/session/stop", json={}) as response:
                    assert await response.json() == {"ok": True, "status": "stopped"}
                await asyncio.wait_for(server, 5)
                controller.stop.assert_awaited_once()
            finally:
                if not server.done():
                    server.cancel()
                    await asyncio.gather(server, return_exceptions=True)


@pytest.mark.asyncio
async def test_occupied_port_has_actionable_startup_error(tmp_path):
    blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    blocker.bind(("127.0.0.1", 0))
    blocker.listen(1)
    port = blocker.getsockname()[1]
    config = load_config(
        tmp_path / ".env",
        environ={"GEMINI_API_KEY": "test-key", "LOCAL_PORT": str(port)},
    )
    try:
        with pytest.raises(RuntimeError, match="because the port is already in use"):
            await _serve_config(config, make_app(config))
    finally:
        blocker.close()
