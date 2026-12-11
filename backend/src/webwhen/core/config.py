from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict

# Project root directory (used for locating static files, templates, etc.)
PROJECT_ROOT = Path(__file__).parent.parent.parent.parent


class Settings(BaseSettings):
    """
    Application settings loaded from environment variables.

    The .env file is loaded by justfile/docker-compose, so we just
    read from the environment. This works in all environments.
    """

    model_config = SettingsConfigDict(extra="ignore")

    database_url: str = "postgresql://torale:torale@localhost:5432/torale"
    # Upper bound of the asyncpg pool. A shadow sharing the Cloud SQL instance runs small.
    db_pool_max: int = 10

    # Shadow deployment: runs real watches against a scrubbed copy of the data and
    # never contacts users or shared state. Emails and webhooks are recorded but not
    # sent, analytics are off, and memory hygiene and the research job do not run.
    webwhen_shadow: bool = False

    clerk_secret_key: str = ""
    clerk_publishable_key: str = ""

    agent_url: str = "http://localhost:8001"
    # Weekly watch-memory hygiene: off, dryrun (plan and export only) or on (also delete).
    memory_hygiene: Literal["off", "dryrun", "on"] = "off"
    # Rewrite over-cap watch notes into summaries (one cheap model call per watch):
    # off, dryrun (plan and store the summaries) or on (apply, when hygiene is on too).
    memory_consolidation: Literal["off", "dryrun", "on"] = "off"

    openai_api_key: str | None = None
    anthropic_api_key: str | None = None

    # Composio — hosted MCP gateway for custom connectors (Notion/Linear/GitHub).
    # See backend/src/webwhen/connectors/registry.py for the toolkit registry.
    composio_api_key: str | None = None

    # Novu Cloud configuration
    novu_secret_key: str | None = None
    novu_workflow_id: str = "torale-condition-met"
    novu_verification_workflow_id: str = "torale-email-verification"
    novu_welcome_workflow_id: str = "torale-task-welcome"
    novu_api_url: str = "https://eu.api.novu.co"

    gcp_project_id: str | None = None
    gcp_region: str = "us-central1"

    api_host: str = "0.0.0.0"
    api_port: int = 8000
    api_reload: bool = False

    # Frontend URL for SEO (sitemap, OpenGraph, etc.)
    frontend_url: str = "https://webwhen.ai"

    # Public API URL — used to build callback URLs for third-party redirects
    # (e.g. Composio OAuth callbacks). Populated from the API_URL env var in
    # k8s (see helm/torale/templates/configmap.yaml). Falls back to the local
    # dev default only when API_URL is unset.
    api_url: str = "http://localhost:8000"

    # Path to changelog.json file (relative to project root or absolute path)
    changelog_json_path: str = "static/changelog.json"

    # Development/testing mode - disable authentication.
    webwhen_noauth: bool = False
    webwhen_noauth_email: str = "test@example.com"

    # Platform capacity limits
    max_users: int = 100
    max_active_tasks_per_user: int = 50

    # Redis (optional — for async view counting)
    redis_host: str | None = None
    redis_port: int = 6379
    redis_password: str | None = None

    # PostHog analytics
    posthog_api_key: str | None = None
    posthog_host: str = "https://app.posthog.com"
    posthog_enabled: bool = True


settings = Settings()
