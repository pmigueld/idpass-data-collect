"""Controlled vocabulary validation for PublicSchema fields.

All vocabularies allow custom ``urn:`` URIs for extensibility, while rejecting
unknown non-URN codes with a clear HTTP 422 validation error.
"""

from __future__ import annotations

ISO_5218_GENDERS: frozenset[str] = frozenset({"0", "1", "2", "9"})

GROUP_TYPES: frozenset[str] = frozenset(
    {
        "household",
        "family",
        "cooperative",
        "informal_group",
    }
)

DOCUMENT_TYPES: frozenset[str] = frozenset(
    {
        "passport",
        "national_id_card",
        "birth_certificate",
        "beneficiary_card",
    }
)

ENROLLMENT_STATUSES: frozenset[str] = frozenset(
    {
        "pending",
        "active",
        "suspended",
        "exited",
    }
)

ENROLLMENT_EXIT_REASONS: frozenset[str] = frozenset(
    {
        "graduated",
        "voluntary_withdrawal",
        "ineligible",
        "deceased",
        "relocated",
        "program_ended",
        "fraud",
        "other",
    }
)

MARITAL_STATUSES: frozenset[str] = frozenset(
    {
        "single",
        "married",
        "divorced",
        "widowed",
        "separated",
        "domestic_partner",
        "unknown",
    }
)


def validate_vocab(value: str | None, allowed: frozenset[str], field_name: str) -> str | None:
    """Validate ``value`` against ``allowed`` or a custom ``urn:`` URI.

    Returns ``value`` unchanged if valid (or ``None``), otherwise raises
    ``ValueError`` (which Pydantic turns into an HTTP 422 validation error).
    """
    if value is None:
        return None
    if value in allowed or value.startswith("urn:"):
        return value
    allowed_str = ", ".join(sorted(allowed))
    raise ValueError(
        f"Invalid {field_name} {value!r}. Expected one of [{allowed_str}] or a custom 'urn:' URI."
    )
