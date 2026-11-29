"""
flagsmith_client.py — Flagsmith Management API v1 Client for VoiceFlags
=======================================================================
Provides clean, reusable Python methods for inspecting and managing a
self-hosted Flagsmith instance via the official Management API.

Environment variables (.env):
    FLAGSMITH_API_URL    e.g. http://localhost:8000/api/v1/
    FLAGSMITH_API_TOKEN  Organisation API Key (used with Authorization: Api-Key)

Running this file directly executes a read-only diagnostic check and never
creates, toggles, or modifies any feature flags.
"""

from __future__ import annotations

import os
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from dotenv import load_dotenv

load_dotenv()


class FlagsmithAPIError(Exception):
    """Raised when a Flagsmith Management API request or resource lookup fails."""

    def __init__(
        self,
        message: str,
        status_code: int | None = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.details = details


class FlagsmithClient:
    """Reusable client for the Flagsmith Management API v1."""

    def __init__(
        self,
        api_url: str | None = None,
        api_token: str | None = None,
        timeout: float = 15.0,
    ) -> None:
        raw_url = (api_url or os.getenv("FLAGSMITH_API_URL", "")).strip()
        raw_token = (api_token or os.getenv("FLAGSMITH_API_TOKEN", "")).strip()

        if not raw_url:
            raise FlagsmithAPIError(
                "FLAGSMITH_API_URL is not set. Add it to your .env file."
            )
        if not raw_token or raw_token.startswith("your_"):
            raise FlagsmithAPIError(
                "FLAGSMITH_API_TOKEN is missing or still a placeholder in .env."
            )

        self.base_url = raw_url.rstrip("/")
        self.timeout = timeout
        self._client = httpx.Client(
            base_url=f"{self.base_url}/",
            headers={
                "Authorization": f"Api-Key {raw_token}",
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
            timeout=httpx.Timeout(timeout),
        )

    def __enter__(self) -> FlagsmithClient:
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.close()

    def close(self) -> None:
        """Close the underlying HTTP connection pool."""
        self._client.close()

    # ------------------------------------------------------------------
    # Low-Level HTTP, Parsing & Pagination Helpers
    # ------------------------------------------------------------------

    def _normalize_next_url(self, next_url: str) -> str:
        """
        Keep pagination working cleanly in self-hosted Docker setups where the
        API's `next` link may contain an internal hostname or port.
        """
        parsed_next = urlsplit(next_url)
        if not parsed_next.scheme:
            return next_url.lstrip("/")

        parsed_base = urlsplit(self.base_url)
        return urlunsplit(
            (
                parsed_base.scheme,
                parsed_base.netloc,
                parsed_next.path,
                parsed_next.query,
                parsed_next.fragment,
            )
        )

    def _request(
        self,
        method: str,
        endpoint: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> Any:
        target = endpoint if endpoint.startswith(("http://", "https://")) else endpoint.lstrip("/")
        try:
            response = self._client.request(
                method=method,
                url=target,
                params=params,
                json=json_body,
            )
        except httpx.TimeoutException as exc:
            raise FlagsmithAPIError(
                f"Request timed out after {self.timeout}s: {method} {target}"
            ) from exc
        except httpx.RequestError as exc:
            raise FlagsmithAPIError(
                f"Network error calling Flagsmith API ({method} {target}): {exc}"
            ) from exc

        if response.status_code >= 400:
            try:
                error_payload = response.json()
            except ValueError:
                error_payload = response.text.strip()

            raise FlagsmithAPIError(
                message=(
                    f"Flagsmith API error {response.status_code} on "
                    f"{method} {target}: {error_payload}"
                ),
                status_code=response.status_code,
                details=error_payload,
            )

        if response.status_code == 204 or not response.content:
            return None

        try:
            return response.json()
        except ValueError as exc:
            raise FlagsmithAPIError(
                f"Invalid JSON returned from Flagsmith API on {method} {target}.",
                status_code=response.status_code,
            ) from exc

    def _get_paginated(
        self,
        endpoint: str,
        params: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """Fetch all pages from a DRF paginated endpoint (or return a raw list)."""
        items: list[dict[str, Any]] = []
        next_target: str | None = endpoint.lstrip("/")
        query_params = dict(params) if params else None

        while next_target:
            data = self._request("GET", next_target, params=query_params)
            # Subsequent `next` URLs already include query parameters.
            query_params = None

            if isinstance(data, list):
                items.extend(data)
                break

            if isinstance(data, dict) and isinstance(data.get("results"), list):
                items.extend(data["results"])
                raw_next = data.get("next")
                next_target = self._normalize_next_url(raw_next) if raw_next else None
            else:
                raise FlagsmithAPIError(
                    f"Unexpected list response shape from GET {endpoint}: {type(data).__name__}"
                )

        return items

    @staticmethod
    def _extract_feature_id(state: dict[str, Any]) -> int | None:
        feature_ref = state.get("feature")
        if isinstance(feature_ref, int):
            return feature_ref
        if isinstance(feature_ref, dict) and isinstance(feature_ref.get("id"), int):
            return feature_ref["id"]
        return None

    @staticmethod
    def _extract_state_value(state: dict[str, Any] | None) -> Any:
        """
        Parse Flagsmith feature_state_value across serializer formats:
        - Scalar value (str, int, float, bool, None)
        - Structured FeatureStateValue dict (type + string_value/integer_value/boolean_value)
        """
        if not isinstance(state, dict):
            return None

        raw = state.get("feature_state_value")
        if raw is None and "value" in state:
            raw = state.get("value")

        if isinstance(raw, dict):
            val_type = str(raw.get("type", "")).lower()
            if val_type in ("unicode", "string") and "string_value" in raw:
                return raw.get("string_value")
            if val_type in ("int", "integer") and "integer_value" in raw:
                return raw.get("integer_value")
            if val_type in ("bool", "boolean") and "boolean_value" in raw:
                return raw.get("boolean_value")
            for key in ("string_value", "integer_value", "boolean_value", "value"):
                if raw.get(key) is not None:
                    return raw.get(key)
            return None

        return raw

    @staticmethod
    def _values_match(actual: Any, expected: Any) -> bool:
        if expected is None:
            return actual is None or actual == ""
        if actual == expected:
            return True
        if actual is not None and str(actual) == str(expected):
            return True
        return False

    @staticmethod
    def _is_environment_default_state(state: dict[str, Any]) -> bool:
        """Exclude segment and identity overrides when reading environment defaults."""
        return (
            state.get("feature_segment") is None
            and state.get("identity") is None
        )

    @staticmethod
    def _match_by_id_or_name(
        items: list[dict[str, Any]],
        identifier: int | str | None,
        resource_label: str,
        extra_keys: tuple[str, ...] = (),
    ) -> dict[str, Any]:
        if not items:
            raise FlagsmithAPIError(f"No {resource_label}s found in Flagsmith.")

        if identifier is None:
            if len(items) == 1:
                return items[0]
            names = ", ".join(str(item.get("name", item.get("id"))) for item in items)
            raise FlagsmithAPIError(
                f"Multiple {resource_label}s found ({names}). "
                f"Specify which {resource_label} to use."
            )

        if isinstance(identifier, int):
            for item in items:
                if item.get("id") == identifier:
                    return item
            raise FlagsmithAPIError(
                f"{resource_label.capitalize()} with ID {identifier} was not found."
            )

        needle = str(identifier).strip().lower()
        for item in items:
            if str(item.get("id", "")).lower() == needle:
                return item
            if str(item.get("name", "")).strip().lower() == needle:
                return item
            for key in extra_keys:
                if str(item.get(key, "")).strip().lower() == needle:
                    return item

        available = ", ".join(str(item.get("name", item.get("id"))) for item in items)
        raise FlagsmithAPIError(
            f"{resource_label.capitalize()} '{identifier}' not found. "
            f"Available {resource_label}s: {available}."
        )

    # ------------------------------------------------------------------
    # Auto-Discovery Resolvers
    # ------------------------------------------------------------------

    def resolve_organisation(
        self,
        organisation: int | str | None = None,
    ) -> dict[str, Any]:
        organisations = self.list_organisations()
        return self._match_by_id_or_name(organisations, organisation, "organisation")

    def resolve_project(
        self,
        project: int | str | None = None,
        organisation: int | str | None = None,
    ) -> dict[str, Any]:
        projects = self.list_projects(organisation=organisation)
        return self._match_by_id_or_name(projects, project, "project")

    def resolve_environment(
        self,
        environment: int | str | None = None,
        project: int | str | None = None,
    ) -> dict[str, Any]:
        environments = self.list_environments(project=project)
        return self._match_by_id_or_name(
            environments,
            environment,
            "environment",
            extra_keys=("api_key",),
        )

    def resolve_feature(
        self,
        feature: int | str,
        project: int | str | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        proj = self.resolve_project(project=project)
        features = self._get_paginated(f"projects/{proj['id']}/features/")
        matched = self._match_by_id_or_name(features, feature, "feature")
        return proj, matched

    def _get_environment_feature_state(
        self,
        environment_api_key: str,
        feature_id: int,
    ) -> dict[str, Any]:
        states = self._get_paginated(
            f"environments/{environment_api_key}/featurestates/",
            params={"feature": feature_id},
        )
        for state in states:
            if (
                self._extract_feature_id(state) == feature_id
                and self._is_environment_default_state(state)
            ):
                return state

        raise FlagsmithAPIError(
            f"No environment-level feature state found for feature ID {feature_id}."
        )

    def _read_back_feature_state(
        self,
        environment_api_key: str,
        feature_id: int,
        feature_state_id: int,
    ) -> dict[str, Any]:
        """Read back the persisted feature state from Flagsmith after a write."""
        try:
            direct = self._request(
                "GET",
                f"environments/{environment_api_key}/featurestates/{feature_state_id}/",
            )
            if isinstance(direct, dict) and direct.get("id") is not None:
                return direct
        except FlagsmithAPIError:
            pass

        return self._get_environment_feature_state(environment_api_key, feature_id)

    def _update_feature_state(
        self,
        feature: int | str,
        environment: int | str,
        payload: dict[str, Any],
        project: int | str | None = None,
    ) -> dict[str, Any]:
        proj, feat = self.resolve_feature(feature=feature, project=project)
        env = self.resolve_environment(environment=environment, project=proj["id"])

        if env.get("use_v2_feature_versioning"):
            raise FlagsmithAPIError(
                f"Environment '{env['name']}' has Feature Versioning v2 enabled. "
                "Direct PATCH to /featurestates/ is rejected by Flagsmith on v2 environments."
            )

        state = self._get_environment_feature_state(env["api_key"], feat["id"])
        updated = self._request(
            "PATCH",
            f"environments/{env['api_key']}/featurestates/{state['id']}/",
            json_body=payload,
        )
        target_state_id = (
            updated.get("id", state["id"])
            if isinstance(updated, dict)
            else state["id"]
        )

        # Always perform read-back verification so stale or incomplete PATCH
        # serializer payloads (such as feature_state_value: None) never cause
        # false success or incorrect spoken values.
        verified_state = self._read_back_feature_state(
            env["api_key"],
            feat["id"],
            target_state_id,
        )
        verified_enabled = verified_state.get("enabled")
        verified_value = self._extract_state_value(verified_state)

        if (
            "feature_state_value" in payload
            and not self._values_match(verified_value, payload["feature_state_value"])
        ):
            fallback_state = self._get_environment_feature_state(env["api_key"], feat["id"])
            verified_state = fallback_state
            verified_enabled = fallback_state.get("enabled")
            verified_value = self._extract_state_value(fallback_state)

        if "enabled" in payload and bool(verified_enabled) != bool(payload["enabled"]):
            raise FlagsmithAPIError(
                f"Verification failed for '{feat['name']}' in '{env['name']}': "
                f"expected enabled={payload['enabled']!r}, read back {verified_enabled!r}."
            )

        if "feature_state_value" in payload and not self._values_match(
            verified_value,
            payload["feature_state_value"],
        ):
            raise FlagsmithAPIError(
                f"Verification failed for '{feat['name']}' in '{env['name']}': "
                f"expected value={payload['feature_state_value']!r}, "
                f"read back {verified_value!r}."
            )

        return {
            "project_id": proj["id"],
            "project_name": proj["name"],
            "environment_id": env["id"],
            "environment_name": env["name"],
            "feature_id": feat["id"],
            "feature_state_id": verified_state.get("id", target_state_id),
            "name": feat["name"],
            "enabled": verified_enabled,
            "value": verified_value,
            "verified": True,
        }

    # ------------------------------------------------------------------
    # 1. List Organisations
    # ------------------------------------------------------------------

    def list_organisations(self) -> list[dict[str, Any]]:
        """List all organisations accessible to the API token."""
        return self._get_paginated("organisations/")

    # ------------------------------------------------------------------
    # 2. List Projects
    # ------------------------------------------------------------------

    def list_projects(
        self,
        organisation: int | str | None = None,
    ) -> list[dict[str, Any]]:
        """List all projects, optionally filtered by organisation ID or name."""
        org_id: int | None = None
        params: dict[str, Any] | None = None

        if organisation is not None:
            org = self.resolve_organisation(organisation)
            org_id = org["id"]
            params = {"organisation": org_id}

        projects = self._get_paginated("projects/", params=params)
        if org_id is not None:
            projects = [p for p in projects if p.get("organisation") == org_id]
        return projects

    # ------------------------------------------------------------------
    # 3. List Environments
    # ------------------------------------------------------------------

    def list_environments(
        self,
        project: int | str | None = None,
    ) -> list[dict[str, Any]]:
        """List environments for one project or discover them across all projects."""
        if project is not None:
            proj = self.resolve_project(project)
            proj_id = proj["id"]
            environments = self._get_paginated(
                "environments/", params={"project": proj_id}
            )
            return [e for e in environments if e.get("project") == proj_id]

        all_environments: list[dict[str, Any]] = []
        seen_ids: set[Any] = set()
        for proj in self.list_projects():
            proj_id = proj["id"]
            for env in self._get_paginated(
                "environments/", params={"project": proj_id}
            ):
                if env.get("project") != proj_id:
                    continue
                env_id = env.get("id")
                if env_id in seen_ids:
                    continue
                seen_ids.add(env_id)
                all_environments.append(env)
        return all_environments

    # ------------------------------------------------------------------
    # 4. List All Feature Flags in a Selected Environment
    # ------------------------------------------------------------------

    def list_feature_flags(
        self,
        environment: int | str,
        project: int | str | None = None,
    ) -> list[dict[str, Any]]:
        """
        List all feature flags and their active state/value in a given
        environment (resolved by name, ID, or environment API key).
        """
        proj = self.resolve_project(project=project)
        env = self.resolve_environment(environment=environment, project=proj["id"])

        features = self._get_paginated(f"projects/{proj['id']}/features/")
        states = self._get_paginated(f"environments/{env['api_key']}/featurestates/")

        state_by_feature_id: dict[int, dict[str, Any]] = {}
        for state in states:
            if not self._is_environment_default_state(state):
                continue
            fid = self._extract_feature_id(state)
            if fid is not None:
                state_by_feature_id[fid] = state

        results: list[dict[str, Any]] = []
        for feat in features:
            state = state_by_feature_id.get(feat["id"])
            value = (
                self._extract_state_value(state)
                if state is not None
                else feat.get("initial_value")
            )
            results.append(
                {
                    "feature_id": feat["id"],
                    "feature_state_id": state.get("id") if state else None,
                    "name": feat["name"],
                    "enabled": (
                        state.get("enabled", feat.get("default_enabled", False))
                        if state is not None
                        else feat.get("default_enabled", False)
                    ),
                    "value": value,
                    "type": feat.get("type"),
                    "description": feat.get("description") or "",
                    "is_archived": feat.get("is_archived", False),
                    "environment_id": env["id"],
                    "environment_name": env["name"],
                    "project_id": proj["id"],
                    "project_name": proj["name"],
                }
            )

        return results

    # ------------------------------------------------------------------
    # 5. Inspect a Specific Feature Flag
    # ------------------------------------------------------------------

    def inspect_feature_flag(
        self,
        feature: int | str,
        environment: int | str | None = None,
        project: int | str | None = None,
    ) -> dict[str, Any]:
        """
        Inspect a specific feature flag's definition and its state in one
        environment (or across every environment in the project if omitted).
        """
        proj, feat_summary = self.resolve_feature(feature=feature, project=project)
        feat = self._request(
            "GET",
            f"projects/{proj['id']}/features/{feat_summary['id']}/",
        )

        if environment is not None:
            target_envs = [
                self.resolve_environment(environment=environment, project=proj["id"])
            ]
        else:
            target_envs = self.list_environments(project=proj["id"])

        env_states: list[dict[str, Any]] = []
        for env in target_envs:
            state = self._get_environment_feature_state(env["api_key"], feat["id"])
            env_states.append(
                {
                    "environment_id": env["id"],
                    "environment_name": env["name"],
                    "feature_state_id": state["id"],
                    "enabled": state.get("enabled"),
                    "value": self._extract_state_value(state),
                }
            )

        return {
            "project_id": proj["id"],
            "project_name": proj["name"],
            "feature_id": feat["id"],
            "name": feat["name"],
            "type": feat.get("type"),
            "description": feat.get("description") or "",
            "default_enabled": feat.get("default_enabled"),
            "initial_value": feat.get("initial_value"),
            "is_archived": feat.get("is_archived", False),
            "created_date": feat.get("created_date"),
            "environments": env_states,
        }

    # ------------------------------------------------------------------
    # 6. Create a New Feature Flag (With Read-Back Verification)
    # ------------------------------------------------------------------

    def create_feature_flag(
        self,
        name: str,
        *,
        project: int | str | None = None,
        default_enabled: bool = False,
        initial_value: Any = None,
        description: str = "",
        feature_type: str = "STANDARD",
    ) -> dict[str, Any]:
        """Create a new feature flag in a project and verify it via read-back."""
        cleaned_name = name.strip()
        if not cleaned_name:
            raise FlagsmithAPIError("Feature flag name cannot be empty.")

        proj = self.resolve_project(project=project)
        payload: dict[str, Any] = {
            "name": cleaned_name,
            "default_enabled": bool(default_enabled),
            "initial_value": initial_value,
            "description": description,
            "type": feature_type,
        }

        created = self._request(
            "POST",
            f"projects/{proj['id']}/features/",
            json_body=payload,
        )
        if not isinstance(created, dict) or created.get("id") is None:
            raise FlagsmithAPIError(
                f"Flagsmith did not return a valid feature ID when creating '{cleaned_name}'."
            )

        verified_feat = self._request(
            "GET",
            f"projects/{proj['id']}/features/{created['id']}/",
        )
        if (
            not isinstance(verified_feat, dict)
            or str(verified_feat.get("name", "")).strip() != cleaned_name
        ):
            raise FlagsmithAPIError(
                f"Verification failed after creating feature flag '{cleaned_name}'."
            )

        return {
            "project_id": proj["id"],
            "project_name": proj["name"],
            "feature_id": verified_feat["id"],
            "name": verified_feat["name"],
            "type": verified_feat.get("type"),
            "default_enabled": verified_feat.get("default_enabled"),
            "initial_value": verified_feat.get("initial_value"),
            "description": verified_feat.get("description") or "",
            "verified": True,
        }

    # ------------------------------------------------------------------
    # 7. Enable a Feature Flag
    # ------------------------------------------------------------------

    def enable_feature_flag(
        self,
        feature: int | str,
        environment: int | str,
        project: int | str | None = None,
    ) -> dict[str, Any]:
        """Enable a feature flag in the specified environment."""
        return self._update_feature_state(
            feature=feature,
            environment=environment,
            payload={"enabled": True},
            project=project,
        )

    # ------------------------------------------------------------------
    # 8. Disable a Feature Flag
    # ------------------------------------------------------------------

    def disable_feature_flag(
        self,
        feature: int | str,
        environment: int | str,
        project: int | str | None = None,
    ) -> dict[str, Any]:
        """Disable a feature flag in the specified environment."""
        return self._update_feature_state(
            feature=feature,
            environment=environment,
            payload={"enabled": False},
            project=project,
        )

    # ------------------------------------------------------------------
    # 9. Update a Feature Flag's Value
    # ------------------------------------------------------------------

    def update_feature_flag_value(
        self,
        feature: int | str,
        value: Any,
        environment: int | str,
        project: int | str | None = None,
    ) -> dict[str, Any]:
        """Update a feature flag's remote configuration value in an environment."""
        return self._update_feature_state(
            feature=feature,
            environment=environment,
            payload={"feature_state_value": value},
            project=project,
        )

    # ------------------------------------------------------------------
    # 10. Compare Feature Flags Between Two Environments
    # ------------------------------------------------------------------

    def compare_environments(
        self,
        environment_a: int | str,
        environment_b: int | str,
        project: int | str | None = None,
    ) -> dict[str, Any]:
        """Compare enabled status and values of all feature flags across two environments."""
        proj = self.resolve_project(project=project)
        env_a = self.resolve_environment(environment=environment_a, project=proj["id"])
        env_b = self.resolve_environment(environment=environment_b, project=proj["id"])

        flags_a = {
            f["name"]: f
            for f in self.list_feature_flags(environment=env_a["id"], project=proj["id"])
        }
        flags_b = {
            f["name"]: f
            for f in self.list_feature_flags(environment=env_b["id"], project=proj["id"])
        }

        all_names = sorted(set(flags_a) | set(flags_b))
        differences: list[dict[str, Any]] = []
        matching: list[str] = []

        for name in all_names:
            item_a = flags_a.get(name)
            item_b = flags_b.get(name)

            state_a = {
                "enabled": item_a["enabled"] if item_a else None,
                "value": item_a["value"] if item_a else None,
            }
            state_b = {
                "enabled": item_b["enabled"] if item_b else None,
                "value": item_b["value"] if item_b else None,
            }

            if state_a != state_b:
                differences.append(
                    {
                        "name": name,
                        env_a["name"]: state_a,
                        env_b["name"]: state_b,
                    }
                )
            else:
                matching.append(name)

        return {
            "project_id": proj["id"],
            "project_name": proj["name"],
            "environment_a": env_a["name"],
            "environment_b": env_b["name"],
            "total_flags": len(all_names),
            "differences_count": len(differences),
            "differences": differences,
            "matching": matching,
        }


# ----------------------------------------------------------------------
# Read-Only Terminal Verification Test
# ----------------------------------------------------------------------

def _run_readonly_test() -> None:
    print("=== Flagsmith Management API Read-Only Test ===")
    with FlagsmithClient() as client:
        organisations = client.list_organisations()
        print(f"\nOrganisations ({len(organisations)}):")
        for org in organisations:
            print(f"  - [{org['id']}] {org['name']}")

        projects = client.list_projects()
        print(f"\nProjects ({len(projects)}):")
        for proj in projects:
            print(f"  - [{proj['id']}] {proj['name']} (org={proj.get('organisation')})")

        if not projects:
            print("\nNo projects found.")
            return

        selected_project = projects[0]
        environments = client.list_environments(project=selected_project["id"])
        print(f"\nEnvironments in '{selected_project['name']}' ({len(environments)}):")
        for env in environments:
            print(
                f"  - [{env['id']}] {env['name']} "
                f"(v2_versioning={env.get('use_v2_feature_versioning', False)})"
            )

        for env in environments:
            flags = client.list_feature_flags(
                environment=env["id"],
                project=selected_project["id"],
            )
            print(f"\nFeature Flags in '{env['name']}' ({len(flags)}):")
            if not flags:
                print("  (none)")
            for flag in flags:
                status = "ENABLED" if flag["enabled"] else "DISABLED"
                print(
                    f"  - {flag['name']} (id={flag['feature_id']}, "
                    f"state_id={flag['feature_state_id']}): "
                    f"{status} | value={flag['value']!r}"
                )

        if len(environments) >= 2:
            comparison = client.compare_environments(
                environment_a=environments[0]["id"],
                environment_b=environments[1]["id"],
                project=selected_project["id"],
            )
            print(
                f"\nComparison ({comparison['environment_a']} vs {comparison['environment_b']}): "
                f"{comparison['differences_count']} difference(s) out of {comparison['total_flags']} flag(s)"
            )
            for diff in comparison["differences"]:
                print(f"  - {diff}")

    print("\nRead-only test completed successfully (no flags were modified).")


if __name__ == "__main__":
    try:
        _run_readonly_test()
    except FlagsmithAPIError as err:
        print(f"\n[ERROR] {err.message}")
        raise SystemExit(1) from err