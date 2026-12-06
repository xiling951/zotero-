"""集中管理每周自动化流水线的路径与运行参数。"""

from __future__ import annotations

import dataclasses
import json
import os
import pathlib
from typing import Any

DEFAULT_PREFERRED_MODELS: tuple[str, ...] = (
    "gemini-4-hydrogen-low",
    "gemini-4-carbon-low",
    "gemini-4-neon-low",
)

DEFAULT_NOTIFY_URL = "http://127.0.0.1:23119/zai/weekly-ops/notify"
DEFAULT_NOTEBOOK_NAME = "Zotero 每周复习提纲"
DEFAULT_AUTHOR = "Author"
DEFAULT_BLOG_CATEGORY = "学习笔记"


def detect_repo_root() -> pathlib.Path:
    """自动定位 Zotero-next 仓库根目录。"""
    env_root = os.environ.get("ZOTERO_WEEKLY_REPO_ROOT", "").strip()
    if env_root:
        return pathlib.Path(env_root).expanduser().resolve()
    return pathlib.Path(__file__).resolve().parent.parent


def _env_path(env_name: str, default: pathlib.Path) -> pathlib.Path:
    raw = os.environ.get(env_name, "").strip()
    if raw:
        return pathlib.Path(raw).expanduser()
    return default


def resolve_default_taxonomy_file(pkg_dir: pathlib.Path | None = None) -> pathlib.Path:
    """优先使用本地 taxonomy.json，不存在时自动回退至公开模板 taxonomy.json.example。"""
    base_dir = pkg_dir if pkg_dir is not None else pathlib.Path(__file__).resolve().parent
    local_file = base_dir / "taxonomy.json"
    if local_file.is_file():
        return local_file
    example_file = base_dir / "taxonomy.json.example"
    if example_file.is_file():
        return example_file
    return local_file


@dataclasses.dataclass
class WeeklyAutomationConfig:
    """每周自动化全量路径与行为配置。"""

    repo_root: pathlib.Path
    zotero_sqlite: pathlib.Path
    zotero_storage_dir: pathlib.Path
    runtime_dir: pathlib.Path
    translated_cache_dir: pathlib.Path
    blog_drafts_dir: pathlib.Path
    deeptutor_home: pathlib.Path
    deeptutor_sync_dir: pathlib.Path
    deeptutor_python: pathlib.Path
    taxonomy_file: pathlib.Path
    agy_path: str | None = None
    preferred_models: tuple[str, ...] = DEFAULT_PREFERRED_MODELS
    zotero_notify_url: str = DEFAULT_NOTIFY_URL
    blog_min_note_chars: int = 300
    blog_min_annotations: int = 5
    notebook_name: str = DEFAULT_NOTEBOOK_NAME
    author_name: str = DEFAULT_AUTHOR
    default_blog_category: str = DEFAULT_BLOG_CATEGORY
    max_kept_conversations: int = 10

    @property
    def state_file(self) -> pathlib.Path:
        return self.runtime_dir / "state.json"

    @property
    def pending_ops_file(self) -> pathlib.Path:
        return self.runtime_dir / "pending-zotero-ops.json"

    @property
    def applied_log_file(self) -> pathlib.Path:
        return self.runtime_dir / "applied-zotero-ops-log.jsonl"

    @property
    def agy_gemini_dir(self) -> pathlib.Path:
        return self.runtime_dir / "agy-gemini"

    @property
    def agy_work_dir(self) -> pathlib.Path:
        return self.runtime_dir / "agy-work"

    @classmethod
    def from_env(
        cls,
        *,
        repo_root: pathlib.Path | str | None = None,
        zotero_sqlite: pathlib.Path | str | None = None,
        zotero_storage_dir: pathlib.Path | str | None = None,
        runtime_dir: pathlib.Path | str | None = None,
        translated_cache_dir: pathlib.Path | str | None = None,
        blog_drafts_dir: pathlib.Path | str | None = None,
        deeptutor_home: pathlib.Path | str | None = None,
        deeptutor_sync_dir: pathlib.Path | str | None = None,
        deeptutor_python: pathlib.Path | str | None = None,
        taxonomy_file: pathlib.Path | str | None = None,
        agy_path: str | None = None,
        zotero_notify_url: str | None = None,
        author_name: str | None = None,
        blog_min_note_chars: int | None = None,
        blog_min_annotations: int | None = None,
    ) -> "WeeklyAutomationConfig":
        root = pathlib.Path(repo_root).expanduser().resolve() if repo_root else detect_repo_root()
        pkg_dir = pathlib.Path(__file__).resolve().parent

        dt_home_default = _env_path(
            "ZOTERO_WEEKLY_DEEPTUTOR_HOME",
            _env_path("DEEPTUTOR_HOME", root.parent),
        )
        resolved_dt_home = pathlib.Path(deeptutor_home).expanduser() if deeptutor_home else dt_home_default

        resolved_sqlite = (
            pathlib.Path(zotero_sqlite).expanduser()
            if zotero_sqlite
            else _env_path("ZOTERO_WEEKLY_SQLITE", root / "runtime" / "library" / "zotero.sqlite")
        )
        if zotero_storage_dir:
            resolved_storage = pathlib.Path(zotero_storage_dir).expanduser()
        else:
            default_storage = resolved_sqlite.parent / "storage"
            resolved_storage = _env_path("ZOTERO_WEEKLY_STORAGE_DIR", default_storage)

        resolved_runtime = (
            pathlib.Path(runtime_dir).expanduser()
            if runtime_dir
            else _env_path("ZOTERO_WEEKLY_RUNTIME_DIR", root / "runtime" / "weekly-automation")
        )
        resolved_translated = (
            pathlib.Path(translated_cache_dir).expanduser()
            if translated_cache_dir
            else _env_path("ZOTERO_WEEKLY_TRANSLATED_DIR", root / "pdf2zh" / "server" / "translated")
        )
        resolved_blog = (
            pathlib.Path(blog_drafts_dir).expanduser()
            if blog_drafts_dir
            else _env_path("ZOTERO_WEEKLY_BLOG_DRAFTS_DIR", root / "runtime" / "blog-drafts")
        )
        resolved_dt_sync = (
            pathlib.Path(deeptutor_sync_dir).expanduser()
            if deeptutor_sync_dir
            else _env_path("ZOTERO_WEEKLY_DEEPTUTOR_SYNC_DIR", resolved_dt_home / "data" / "zotero_sync")
        )
        resolved_dt_py = (
            pathlib.Path(deeptutor_python).expanduser()
            if deeptutor_python
            else _env_path(
                "ZOTERO_WEEKLY_DEEPTUTOR_PYTHON",
                resolved_dt_home / ".venv" / "Scripts" / "python.exe",
            )
        )
        resolved_taxonomy = (
            pathlib.Path(taxonomy_file).expanduser()
            if taxonomy_file
            else _env_path("ZOTERO_WEEKLY_TAXONOMY_FILE", resolve_default_taxonomy_file(pkg_dir))
        )

        env_models = os.environ.get("ZOTERO_WEEKLY_MODELS", "").strip()
        models = (
            tuple(m.strip() for m in env_models.split(",") if m.strip())
            if env_models
            else DEFAULT_PREFERRED_MODELS
        )

        resolved_notify = (
            zotero_notify_url
            or os.environ.get("ZOTERO_WEEKLY_NOTIFY_URL", "").strip()
            or DEFAULT_NOTIFY_URL
        )
        resolved_author = (
            author_name
            or os.environ.get("ZOTERO_WEEKLY_AUTHOR", "").strip()
            or DEFAULT_AUTHOR
        )

        return cls(
            repo_root=root,
            zotero_sqlite=resolved_sqlite,
            zotero_storage_dir=resolved_storage,
            runtime_dir=resolved_runtime,
            translated_cache_dir=resolved_translated,
            blog_drafts_dir=resolved_blog,
            deeptutor_home=resolved_dt_home,
            deeptutor_sync_dir=resolved_dt_sync,
            deeptutor_python=resolved_dt_py,
            taxonomy_file=resolved_taxonomy,
            agy_path=agy_path or os.environ.get("ANTIGRAVITY_CLI_PATH", "").strip() or None,
            preferred_models=models,
            zotero_notify_url=resolved_notify,
            author_name=resolved_author,
            blog_min_note_chars=(
                blog_min_note_chars
                if blog_min_note_chars is not None
                else int(os.environ.get("ZOTERO_WEEKLY_MIN_NOTE_CHARS", "300"))
            ),
            blog_min_annotations=(
                blog_min_annotations
                if blog_min_annotations is not None
                else int(os.environ.get("ZOTERO_WEEKLY_MIN_ANNOTATIONS", "5"))
            ),
        )


def load_taxonomy(taxonomy_file: pathlib.Path) -> dict[str, Any]:
    """读取并校验固定分类与学科映射配置。"""
    with taxonomy_file.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"taxonomy 配置格式无效：{taxonomy_file}")
    top_levels = data.get("topLevelCategories")
    if not isinstance(top_levels, dict) or len(top_levels) != 3:
        raise ValueError("taxonomy.json 必须包含锁定的 3 个一级分类。")
    return data
