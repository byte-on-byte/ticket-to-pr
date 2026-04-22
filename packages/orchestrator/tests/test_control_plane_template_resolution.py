from pathlib import Path
import json

import src.workflows.control_plane as control_plane
from src.workflows.control_plane import (
    _read_mcp_server_descriptor,
    _default_codex_bundle_catalog_home,
    _default_local_codex_catalog_home,
    _resolve_codex_bundle_catalog_homes,
    _resolve_codex_home_template,
)


def test_resolve_codex_home_template_defaults_to_bundled_template():
    resolved = _resolve_codex_home_template("")

    assert resolved != Path.home() / ".codex"
    assert resolved.name == "codex_home_template"


def test_resolve_codex_bundle_catalog_home_defaults_to_managed_bundle_home():
    resolved = _resolve_codex_bundle_catalog_homes("", "")

    expected = [_default_codex_bundle_catalog_home()]
    local_root = _default_local_codex_catalog_home()
    if local_root.exists():
        expected.append(local_root)
    assert resolved == expected


def test_resolve_codex_bundle_catalog_home_includes_explicit_bundle_root(tmp_path: Path):
    (tmp_path / "skills").mkdir(parents=True, exist_ok=True)

    resolved = _resolve_codex_bundle_catalog_homes("", str(tmp_path))

    assert resolved == [_default_codex_bundle_catalog_home(), tmp_path]


def test_resolve_codex_bundle_catalog_home_includes_local_codex_home_when_present(monkeypatch, tmp_path: Path):
    local_root = tmp_path / "home-codex"
    (local_root / "skills").mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(control_plane, "_default_local_codex_catalog_home", lambda: local_root)

    resolved = _resolve_codex_bundle_catalog_homes("", "")

    assert resolved == [_default_codex_bundle_catalog_home(), local_root]


def test_read_mcp_server_descriptor_returns_config_object(tmp_path: Path):
    descriptor_path = tmp_path / "playwright.json"
    descriptor_path.write_text(
        json.dumps(
            {
                "slug": "playwright",
                "displayName": "Playwright",
                "transport": "stdio",
                "config": {
                    "command": "npx",
                    "args": ["-y", "@playwright/mcp", "--headless"],
                },
            }
        ),
        encoding="utf-8",
    )

    assert _read_mcp_server_descriptor(descriptor_path, "playwright") == {
        "command": "npx",
        "args": ["-y", "@playwright/mcp", "--headless"],
    }
