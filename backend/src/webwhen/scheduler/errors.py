"""Error classification and retry strategy for task execution failures."""

import logging
from enum import StrEnum

import asyncpg.exceptions as asyncpg_ex

logger = logging.getLogger(__name__)


class AgentBudgetExceeded(RuntimeError):
    """The agent run reached its own token or request budget (UsageLimitExceeded).

    Raised from the agent's structured error type, so a provider message that
    merely mentions a limit is not mistaken for it. A retry starts from scratch,
    so it gets one.
    """


class ErrorCategory(StrEnum):
    """Categories of execution errors for different handling strategies."""

    RATE_LIMIT = "rate_limit"
    BILLING = "billing"  # Provider credits exhausted; retrying cannot help
    LIMIT = "limit"  # The agent run reached its token budget
    TIMEOUT = "timeout"
    NETWORK = "network"
    AGENT_ERROR = "agent_error"
    USER_ERROR = "user_error"
    SYSTEM_ERROR = "system_error"
    UNKNOWN = "unknown"


# --- Classification patterns ---

# Checked before rate limits: these bodies also say "quota", but they mean an
# account is out of credits (Gemini 402, Perplexity insufficient_quota), which
# no backoff fixes. Seen in prod Oct-Nov 2026.
_BILLING_PATTERNS = (
    "insufficient_quota",
    "credits are depleted",
    "status_code: 402",
)
_RATE_LIMIT_PATTERNS = ("429", "rate limit", "quota")
_TIMEOUT_PATTERNS = ("timeout", "timed out")
_NETWORK_PATTERNS = (
    "connection refused",
    "connection reset",
    "connection error",
    "failed to send",
    "all connection attempts",
)
_AGENT_PATTERNS = ("agent task failed", "agent returned error")
_USER_PATTERNS = ("invalid", "malformed")


def classify_error(error: Exception) -> ErrorCategory:
    """Classify an exception into a category for retry strategy."""
    if isinstance(error, AgentBudgetExceeded):
        return ErrorCategory.LIMIT

    error_type = type(error).__name__.lower()
    error_str = str(error).lower()

    # Prioritize string-based matching for specific error types that can be
    # nested in generic exceptions, like billing and rate limits.
    if any(p in error_str for p in _BILLING_PATTERNS):
        return ErrorCategory.BILLING
    if any(p in error_str for p in _RATE_LIMIT_PATTERNS):
        return ErrorCategory.RATE_LIMIT

    # Then, check for more reliable exception types and their string fallbacks.
    if (
        isinstance(error, TimeoutError)
        or "timeout" in error_type
        or any(p in error_str for p in _TIMEOUT_PATTERNS)
    ):
        return ErrorCategory.TIMEOUT

    # Check for network/connection errors using specific exception types
    if isinstance(
        error,
        (
            asyncpg_ex.PostgresConnectionError,
            asyncpg_ex.ConnectionDoesNotExistError,
            asyncpg_ex.ConnectionFailureError,
            asyncpg_ex.CannotConnectNowError,
        ),
    ):
        return ErrorCategory.NETWORK

    # Fallback: generic connection errors and string patterns
    if (
        isinstance(error, ConnectionError)
        or "connection" in error_type
        or any(p in error_str for p in _NETWORK_PATTERNS)
    ):
        return ErrorCategory.NETWORK

    # Check for database/system errors using specific exception types
    if isinstance(
        error,
        (
            asyncpg_ex.PostgresSystemError,
            asyncpg_ex.InsufficientResourcesError,
            asyncpg_ex.OutOfMemoryError,
            asyncpg_ex.DiskFullError,
        ),
    ):
        return ErrorCategory.SYSTEM_ERROR

    # Fallback: string-based detection for database errors
    if (
        "asyncpg" in error_type
        or "psycopg" in error_type
        or "database" in error_type
        or "operational" in error_type
        or "postgres" in error_type
    ):
        return ErrorCategory.SYSTEM_ERROR

    # Fall back to broader string pattern matching for other cases.
    if any(p in error_str for p in _AGENT_PATTERNS):
        return ErrorCategory.AGENT_ERROR
    if any(p in error_str for p in _USER_PATTERNS):
        return ErrorCategory.USER_ERROR

    # Log when classification falls through to UNKNOWN
    logger.warning(
        f"Error classified as UNKNOWN - may need new category: "
        f"type={type(error).__name__}, message={str(error)[:200]}"
    )
    return ErrorCategory.UNKNOWN


# --- User-facing messages ---

_USER_MESSAGES: dict[ErrorCategory, str] = {
    ErrorCategory.RATE_LIMIT: "Temporarily unable to process due to high demand. We'll retry automatically.",
    ErrorCategory.BILLING: "Temporarily unable to run this check. We'll try again at the next scheduled run.",
    ErrorCategory.LIMIT: "This check needed more searching than one run allows. We'll try again.",
    ErrorCategory.TIMEOUT: "The search took longer than expected. We'll try again shortly.",
    ErrorCategory.NETWORK: "Temporary connection issue. Retrying automatically.",
    ErrorCategory.AGENT_ERROR: "Unable to complete the search. We'll try again.",
}

_DEFAULT_USER_MESSAGE = "An unexpected error occurred. We'll retry automatically."


def get_user_friendly_message(error: Exception, category: ErrorCategory) -> str:
    """Convert technical error to user-friendly message."""
    if category == ErrorCategory.USER_ERROR:
        # Sanitize user errors - don't expose raw exception strings that may leak internal details
        error_str = str(error).lower()
        if "invalid" in error_str:
            return "The request contains invalid data. Please check your input and try again."
        if "malformed" in error_str:
            return "The request is malformed. Please check the format and try again."
        # Fallback for other user errors
        return "Unable to process your request. Please check your input and try again."
    return _USER_MESSAGES.get(category, _DEFAULT_USER_MESSAGE)


# --- Retry strategy ---
# (base_seconds, multiplier, max_seconds)

_RETRY_DELAYS: dict[ErrorCategory, tuple[int, int, int]] = {
    ErrorCategory.RATE_LIMIT: (30, 4, 3600),  # 30s, 2min, 8min, 32min
    ErrorCategory.TIMEOUT: (10, 3, 300),  # 10s, 30s, 90s
    ErrorCategory.NETWORK: (10, 3, 300),  # 10s, 30s, 90s
    ErrorCategory.AGENT_ERROR: (60, 3, 900),  # 1min, 3min, 9min (capped at 15min)
}

_DEFAULT_RETRY_DELAY = (300, 3, 3600)  # 5min, 15min, 45min

_MAX_RETRIES: dict[ErrorCategory, int] = {
    ErrorCategory.RATE_LIMIT: 5,
    ErrorCategory.BILLING: 0,
    ErrorCategory.LIMIT: 1,
    ErrorCategory.TIMEOUT: 3,
    ErrorCategory.NETWORK: 3,
    ErrorCategory.AGENT_ERROR: 2,
    ErrorCategory.USER_ERROR: 0,
    ErrorCategory.SYSTEM_ERROR: 1,
    ErrorCategory.UNKNOWN: 2,
}


def get_retry_delay(category: ErrorCategory, attempt: int) -> int:
    """Get retry delay in seconds based on error category and attempt number."""
    base, multiplier, cap = _RETRY_DELAYS.get(category, _DEFAULT_RETRY_DELAY)
    return min(base * (multiplier**attempt), cap)


def should_retry(category: ErrorCategory, attempt: int) -> bool:
    """Determine if error should be retried based on category and attempt count."""
    return attempt < _MAX_RETRIES.get(category, 2)
