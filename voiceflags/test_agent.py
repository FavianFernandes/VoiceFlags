"""
test_agent.py — Lightweight Regression Tests for VoiceFlags
===========================================================
Covers:
1. Groq strict nullable tool parameter alignment.
2. Flagsmith update read-back verification (PATCH returning None vs real value,
   nested value dicts, and read-back mismatch rejection).
3. Consecutive duplicate sentence suppression in tts_node.
4. Half-duplex echo suppression without clearing pending actions.
5. Multi-turn structured clarification for missing feature, environment,
   project, and remote configuration value (including cascading clarification).
6. Concise confirmation prompts with all required fields.
7. False success prevention when verification fails.
8. Distinct LLM error classification (tool_validation vs rate_limit vs network vs outage)
   with zero retries on tool_validation errors.
"""

from __future__ import annotations

import inspect
import time
import unittest
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

from livekit.agents import Agent, llm

from agent import (
    SYSTEM_PROMPT,
    VoiceFlagsAgent,
    VoiceFlagsSessionData,
    _classify_llm_error,
    _is_likely_echo,
    _record_assistant_utterance,
    _turn_allows_write_tools,
)
from flagsmith_client import FlagsmithAPIError, FlagsmithClient


class FakeFlagsmithClient:
    """In-memory stub mirroring FlagsmithClient with verified=True read-back semantics."""

    def __init__(
        self,
        projects: list[dict[str, Any]] | None = None,
        *,
        return_verified: bool = True,
        corrupt_value: bool = False,
    ) -> None:
        self.projects = projects or [{"id": 1, "name": "VoiceFlags Demo", "organisation": 1}]
        self.return_verified = return_verified
        self.corrupt_value = corrupt_value
        self.environments_by_project: dict[int, list[dict[str, Any]]] = {
            p["id"]: [
                {"id": p["id"] * 10 + 1, "name": "Development", "project": p["id"]},
                {"id": p["id"] * 10 + 2, "name": "Production", "project": p["id"]},
            ]
            for p in self.projects
        }
        self.features: dict[str, dict[tuple[int, int], dict[str, Any]]] = {
            "dark_mode": {
                (p["id"], p["id"] * 10 + 1): {"enabled": True, "value": None}
                for p in self.projects
            }
            | {
                (p["id"], p["id"] * 10 + 2): {"enabled": False, "value": None}
                for p in self.projects
            },
            "accent_color": {
                (p["id"], p["id"] * 10 + 1): {"enabled": True, "value": "indigo"}
                for p in self.projects
            }
            | {
                (p["id"], p["id"] * 10 + 2): {"enabled": True, "value": "indigo"}
                for p in self.projects
            },
        }
        self.write_calls: list[tuple[str, dict[str, Any]]] = []

    def list_projects(self, organisation: Any = None) -> list[dict[str, Any]]:
        return list(self.projects)

    def list_environments(self, project: Any = None) -> list[dict[str, Any]]:
        if project is None:
            return [e for envs in self.environments_by_project.values() for e in envs]
        return list(self.environments_by_project.get(int(project), []))

    def list_feature_flags(self, environment: Any, project: Any = None) -> list[dict[str, Any]]:
        proj_id = int(project) if project is not None else self.projects[0]["id"]
        env_obj = self._resolve_env(proj_id, environment)
        proj_obj = self._resolve_proj(proj_id)
        out = []
        for idx, (fname, states) in enumerate(self.features.items(), start=1):
            st = states[(proj_id, env_obj["id"])]
            out.append(
                {
                    "feature_id": idx,
                    "name": fname,
                    "enabled": st["enabled"],
                    "value": st["value"],
                    "is_archived": False,
                    "environment_id": env_obj["id"],
                    "environment_name": env_obj["name"],
                    "project_id": proj_obj["id"],
                    "project_name": proj_obj["name"],
                }
            )
        return out

    def inspect_feature_flag(
        self,
        feature: Any,
        environment: Any = None,
        project: Any = None,
    ) -> dict[str, Any]:
        proj_id = int(project) if project is not None else self.projects[0]["id"]
        proj_obj = self._resolve_proj(proj_id)
        fname = str(feature)
        if fname not in self.features:
            raise FlagsmithAPIError(f"Feature '{fname}' not found.")

        envs = (
            [self._resolve_env(proj_id, environment)]
            if environment is not None
            else self.environments_by_project[proj_id]
        )
        feature_id = list(self.features.keys()).index(fname) + 1
        return {
            "project_id": proj_obj["id"],
            "project_name": proj_obj["name"],
            "feature_id": feature_id,
            "name": fname,
            "description": "",
            "environments": [
                {
                    "environment_id": e["id"],
                    "environment_name": e["name"],
                    "enabled": self.features[fname][(proj_id, e["id"])]["enabled"],
                    "value": self.features[fname][(proj_id, e["id"])]["value"],
                }
                for e in envs
            ],
        }

    def disable_feature_flag(self, feature: Any, environment: Any, project: Any = None) -> dict[str, Any]:
        proj_id = int(project)
        env_obj = self._resolve_env(proj_id, environment)
        proj_obj = self._resolve_proj(proj_id)
        fname = list(self.features.keys())[int(feature) - 1]
        self.features[fname][(proj_id, env_obj["id"])]["enabled"] = False
        payload = {
            "project_id": proj_id,
            "project_name": proj_obj["name"],
            "environment_id": env_obj["id"],
            "environment_name": env_obj["name"],
            "name": fname,
            "enabled": False,
            "verified": self.return_verified,
        }
        self.write_calls.append(("disable_feature_flag", payload))
        return payload

    def enable_feature_flag(self, feature: Any, environment: Any, project: Any = None) -> dict[str, Any]:
        proj_id = int(project)
        env_obj = self._resolve_env(proj_id, environment)
        proj_obj = self._resolve_proj(proj_id)
        fname = list(self.features.keys())[int(feature) - 1]
        self.features[fname][(proj_id, env_obj["id"])]["enabled"] = True
        payload = {
            "project_id": proj_id,
            "project_name": proj_obj["name"],
            "environment_id": env_obj["id"],
            "environment_name": env_obj["name"],
            "name": fname,
            "enabled": True,
            "verified": self.return_verified,
        }
        self.write_calls.append(("enable_feature_flag", payload))
        return payload

    def update_feature_flag_value(
        self, feature: Any, value: Any, environment: Any, project: Any = None
    ) -> dict[str, Any]:
        proj_id = int(project)
        env_obj = self._resolve_env(proj_id, environment)
        proj_obj = self._resolve_proj(proj_id)
        fname = list(self.features.keys())[int(feature) - 1]
        self.features[fname][(proj_id, env_obj["id"])]["value"] = value
        payload = {
            "project_id": proj_id,
            "project_name": proj_obj["name"],
            "environment_id": env_obj["id"],
            "environment_name": env_obj["name"],
            "name": fname,
            "value": None if self.corrupt_value else value,
            "verified": self.return_verified,
        }
        self.write_calls.append(("update_feature_flag_value", payload))
        return payload

    def _resolve_proj(self, proj_id: int) -> dict[str, Any]:
        for p in self.projects:
            if p["id"] == proj_id:
                return p
        raise FlagsmithAPIError(f"Project {proj_id} not found.")

    def _resolve_env(self, proj_id: int, env_ref: Any) -> dict[str, Any]:
        for e in self.environments_by_project[proj_id]:
            if e["id"] == env_ref or e["name"].lower() == str(env_ref).lower():
                return e
        raise FlagsmithAPIError(f"Environment '{env_ref}' not found.")


class FlagsmithReadBackTests(unittest.TestCase):
    """Bug #2 & #7: Verify FlagsmithClient response parsing and read-back verification."""

    def test_patch_returns_none_value_but_readback_verifies_purple(self) -> None:
        client = FlagsmithClient(api_url="http://localhost:8000/api/v1/", api_token="test-token")
        try:
            def fake_request(method: str, endpoint: str, *, params=None, json_body=None):
                if method == "GET" and endpoint == "projects/":
                    return [{"id": 1, "name": "VoiceFlags Demo", "organisation": 1}]
                if method == "GET" and endpoint == "projects/1/features/":
                    return [{"id": 5, "name": "accent_color", "default_enabled": True, "initial_value": "indigo"}]
                if method == "GET" and endpoint == "environments/":
                    return [{"id": 11, "name": "Development", "project": 1, "api_key": "dev-key"}]
                if method == "GET" and endpoint == "environments/dev-key/featurestates/":
                    return [{"id": 99, "feature": 5, "enabled": True, "feature_state_value": "indigo", "feature_segment": None, "identity": None}]
                if method == "PATCH" and endpoint == "environments/dev-key/featurestates/99/":
                    # Simulates the exact Flagsmith PATCH response returning None for feature_state_value.
                    return {"id": 99, "feature": 5, "enabled": True, "feature_state_value": None}
                if method == "GET" and endpoint == "environments/dev-key/featurestates/99/":
                    # Read-back GET returns the actual persisted value.
                    return {"id": 99, "feature": 5, "enabled": True, "feature_state_value": "purple"}
                raise AssertionError(f"Unexpected request: {method} {endpoint}")

            with patch.object(client, "_request", side_effect=fake_request):
                res = client.update_feature_flag_value("accent_color", "purple", "Development")

            self.assertTrue(res["verified"])
            self.assertEqual(res["value"], "purple")
        finally:
            client.close()

    def test_nested_feature_state_value_extraction_and_mismatch_raises(self) -> None:
        nested = {"feature_state_value": {"type": "unicode", "string_value": "purple", "integer_value": None}}
        self.assertEqual(FlagsmithClient._extract_state_value(nested), "purple")

        client = FlagsmithClient(api_url="http://localhost:8000/api/v1/", api_token="test-token")
        try:
            def fake_mismatch(method: str, endpoint: str, *, params=None, json_body=None):
                if method == "GET" and endpoint == "projects/":
                    return [{"id": 1, "name": "VoiceFlags Demo", "organisation": 1}]
                if method == "GET" and endpoint == "projects/1/features/":
                    return [{"id": 5, "name": "accent_color"}]
                if method == "GET" and endpoint == "environments/":
                    return [{"id": 11, "name": "Development", "project": 1, "api_key": "dev-key"}]
                if method == "GET" and endpoint == "environments/dev-key/featurestates/":
                    return [{"id": 99, "feature": 5, "enabled": True, "feature_state_value": "indigo", "feature_segment": None, "identity": None}]
                if method == "PATCH" and endpoint == "environments/dev-key/featurestates/99/":
                    return {"id": 99, "feature": 5, "enabled": True, "feature_state_value": None}
                if method == "GET" and endpoint == "environments/dev-key/featurestates/99/":
                    return {"id": 99, "feature": 5, "enabled": True, "feature_state_value": "indigo"}
                raise AssertionError(f"Unexpected request: {method} {endpoint}")

            with patch.object(client, "_request", side_effect=fake_mismatch):
                with self.assertRaises(FlagsmithAPIError):
                    client.update_feature_flag_value("accent_color", "purple", "Development")
        finally:
            client.close()


class VoiceFlagsRegressionTests(unittest.IsolatedAsyncioTestCase):
    def _make_agent(
        self,
        projects: list[dict[str, Any]] | None = None,
        *,
        return_verified: bool = True,
        corrupt_value: bool = False,
        half_duplex: bool = True,
    ):
        client = FakeFlagsmithClient(
            projects=projects,
            return_verified=return_verified,
            corrupt_value=corrupt_value,
        )
        data = VoiceFlagsSessionData(client=client, half_duplex=half_duplex)  # type: ignore[arg-type]
        published: list[str] = []
        agent = VoiceFlagsAgent(
            session_data=data,
            is_closing=lambda: False,
            on_assistant_sentence=published.append,
        )
        ctx = SimpleNamespace(userdata=data)
        return agent, data, client, ctx, published

    async def _commit_turn(self, agent: VoiceFlagsAgent, text: str) -> None:
        msg = SimpleNamespace(text_content=text, content=text)
        await agent.on_user_turn_completed(llm.ChatContext(), msg)  # type: ignore[arg-type]

    async def _collect_llm_node(self, agent: VoiceFlagsAgent) -> str:
        chunks = []
        async for chunk in agent.llm_node(llm.ChatContext(), [], None):
            chunks.append(chunk)
        return "".join(chunks)

    def test_nullable_tool_schemas_and_prompt_alignment(self) -> None:
        """Bug #1: Prompt instructs passing null; list_environments accepts project=None."""
        self.assertIn("pass null", SYSTEM_PROMPT.lower())
        sig = inspect.signature(VoiceFlagsAgent.list_environments)
        self.assertIn("project", sig.parameters)
        self.assertIsNone(sig.parameters["project"].default)

    async def test_duplicate_sentence_suppression_in_tts_node(self) -> None:
        """Bug #3: Consecutive identical sentences ('VoiceFlags. VoiceFlags.') are spoken once."""
        agent, _, _, _, published = self._make_agent()
        captured_tts_inputs: list[str] = []

        async def fake_default_tts_node(_agent, text_stream, _settings):
            async for piece in text_stream:
                captured_tts_inputs.append(piece.strip())
                yield SimpleNamespace(frame=piece)

        async def source_chunks():
            yield "VoiceFlags. VoiceFlags. Ready to help."

        with patch.object(Agent.default, "tts_node", side_effect=fake_default_tts_node):
            frames = [f async for f in agent.tts_node(source_chunks(), None)]

        self.assertEqual(len(frames), 2)
        self.assertEqual(published, ["VoiceFlags.", "Ready to help."])
        self.assertEqual(captured_tts_inputs, ["VoiceFlags.", "Ready to help."])

    async def test_half_duplex_echo_blocks_authorization_and_preserves_pending(self) -> None:
        """Bug #4: Mic echo during playback or matching assistant prompt cannot confirm or clear state."""
        agent, data, client, ctx, _ = self._make_agent(half_duplex=True)

        await self._commit_turn(agent, "Disable dark mode in Development.")
        await agent.request_disable_feature_flag(ctx, feature="dark_mode", environment="Development")
        prompt = await self._collect_llm_node(agent)
        assert data.pending_action is not None
        data.pending_action.presented_to_user = True
        _record_assistant_utterance(data, prompt)

        # While assistant is actively speaking, even 'Yes' must be ignored as echo.
        data.assistant_speaking = True
        await self._commit_turn(agent, "Yes")
        self.assertTrue(data.turn_is_echo)
        echo_reply = await self._collect_llm_node(agent)
        self.assertEqual(echo_reply, "")
        self.assertEqual(client.write_calls, [])
        self.assertIsNotNone(data.pending_action)

        # After playback ends, echoed prompt phrase is ignored without clearing pending_action.
        data.assistant_speaking = False
        data.assistant_speech_ended_at = time.monotonic()
        self.assertTrue(_is_likely_echo("Confirm disable dark mode in Development", data))
        await self._commit_turn(agent, "Confirm disable dark mode in Development")
        self.assertEqual(await self._collect_llm_node(agent), "")
        self.assertIsNotNone(data.pending_action)

        # Real user 'Yes' after playback completes executes cleanly.
        await self._commit_turn(agent, "Yes")
        final_reply = await self._collect_llm_node(agent)
        self.assertIn("Done", final_reply)
        self.assertEqual(len(client.write_calls), 1)

    async def test_cascading_clarification_for_missing_environment_and_value(self) -> None:
        """Bug #5 & #6: Missing environment + missing value -> concise prompt -> verified purple."""
        agent, data, client, ctx, _ = self._make_agent()

        # Turn 1: User omits both environment and value.
        await self._commit_turn(agent, "Update accent color.")
        res = await agent.request_update_feature_flag_value(
            ctx, feature="accent_color", value=None, environment=None, project=None
        )
        self.assertEqual(res["status"], "clarification_required")
        self.assertEqual(res["missing_field"], "environment")
        t1 = await self._collect_llm_node(agent)
        self.assertIn("Which environment", t1)
        self.assertTrue(_turn_allows_write_tools("In Development.", data))

        # Turn 2: User supplies environment -> agent now asks for value.
        await self._commit_turn(agent, "In Development.")
        t2 = await self._collect_llm_node(agent)
        self.assertIn("What value", t2)
        self.assertIsNotNone(data.pending_clarification)
        self.assertEqual(data.pending_clarification.missing_field, "value")

        # Turn 3: User supplies value -> concise confirmation prompt with all required fields.
        await self._commit_turn(agent, "purple")
        t3 = await self._collect_llm_node(agent)
        self.assertLess(len(t3), 140)
        self.assertIn("VoiceFlags Demo", t3)
        self.assertIn("Development", t3)
        self.assertIn("accent_color", t3)
        self.assertIn("purple", t3)
        self.assertIn("Say yes or no", t3)
        self.assertIsNotNone(data.pending_action)

        # Turn 4: Confirm -> executes and reports 'purple' (never None).
        data.pending_action.presented_to_user = True
        await self._commit_turn(agent, "Yes")
        t4 = await self._collect_llm_node(agent)
        self.assertIn("Done", t4)
        self.assertIn("purple", t4)
        self.assertNotIn("None", t4)

    async def test_missing_feature_and_multi_project_clarification(self) -> None:
        """Bug #5: Clarify missing project and missing feature while preserving write intent."""
        agent, data, client, ctx, _ = self._make_agent(
            projects=[
                {"id": 1, "name": "Alpha", "organisation": 1},
                {"id": 2, "name": "Beta", "organisation": 1},
            ]
        )

        # Missing project AND missing feature.
        await self._commit_turn(agent, "Disable a flag in Development.")
        res = await agent.request_disable_feature_flag(
            ctx, feature=None, environment="Development", project=None
        )
        self.assertEqual(res["status"], "clarification_required")
        self.assertEqual(res["missing_field"], "project")
        self.assertIn("Alpha", await self._collect_llm_node(agent))

        # Clarify project -> asks for missing feature.
        await self._commit_turn(agent, "Beta")
        t2 = await self._collect_llm_node(agent)
        self.assertIn("Which feature flag", t2)

        # Clarify feature -> stages in Beta / Development.
        await self._commit_turn(agent, "dark mode")
        t3 = await self._collect_llm_node(agent)
        self.assertIn("Confirm: disable dark_mode in Development (Beta)?", t3)
        self.assertEqual(client.write_calls, [])

    async def test_false_success_prevented_when_verification_fails(self) -> None:
        """Bug #7: Never report 'Done' if Flagsmith result is unverified or value mismatches."""
        agent, data, _, ctx, _ = self._make_agent(corrupt_value=True)

        await self._commit_turn(agent, "Set accent color to purple in Development.")
        await agent.request_update_feature_flag_value(
            ctx, feature="accent_color", value="purple", environment="Development", project=None
        )
        _ = await self._collect_llm_node(agent)
        assert data.pending_action is not None
        data.pending_action.presented_to_user = True

        await self._commit_turn(agent, "Yes")
        reply = await self._collect_llm_node(agent)
        self.assertNotIn("Done", reply)
        self.assertIn("Could not verify", reply)

    async def test_tool_validation_error_is_distinct_and_never_retried(self) -> None:
        """Bug #8: HTTP 400 missing required property is classified as tool_validation and not retried."""
        class FakeBadRequest(Exception):
            status_code = 400

        class FakeRateLimit(Exception):
            status_code = 429

        class FakeOutage(Exception):
            status_code = 503

        self.assertEqual(
            _classify_llm_error(FakeBadRequest("missing required property 'project'"))[0],
            "tool_validation",
        )
        self.assertEqual(_classify_llm_error(FakeRateLimit("429 try again in 2s"))[0], "rate_limit")
        self.assertEqual(_classify_llm_error(TimeoutError("timed out"))[0], "network")
        self.assertEqual(_classify_llm_error(FakeOutage("service unavailable"))[0], "provider_outage")

        agent, _, _, _, _ = self._make_agent()
        await self._commit_turn(agent, "List environments.")
        call_count = 0

        async def failing_llm_node(*_args, **_kwargs):
            nonlocal call_count
            call_count += 1
            raise FakeBadRequest("tool_use_failed: missing required property 'project'")
            yield ""  # pragma: no cover

        with patch.object(Agent.default, "llm_node", side_effect=failing_llm_node):
            reply = await self._collect_llm_node(agent)

        self.assertEqual(call_count, 1)
        self.assertIn("validate", reply.lower())
        self.assertNotIn("unavailable", reply.lower())


if __name__ == "__main__":
    unittest.main()