"""Person DTOs."""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_validator

from mock_server.schemas.identifier import CreateIdentifier, IdentifierOut
from mock_server.schemas.identity_document import IdentityDocumentOut
from mock_server.vocabularies import ISO_5218_GENDERS, MARITAL_STATUSES, validate_vocab


class PersonMembershipOut(BaseModel):
    """Embedded membership view inside a Person response."""

    model_config = ConfigDict(from_attributes=True)

    group_uuid: str
    role: str | None = None
    joined_at: datetime
    ended_at: datetime | None = None

    @computed_field  # type: ignore[prop-decorator]
    @property
    def start_date(self) -> datetime:
        """PublicSchema alias for ``joined_at``."""
        return self.joined_at

    @computed_field  # type: ignore[prop-decorator]
    @property
    def end_date(self) -> datetime | None:
        """PublicSchema alias for ``ended_at``."""
        return self.ended_at


class PersonOut(BaseModel):
    """Person as returned to API consumers (flat PublicSchema-ish JSON)."""

    model_config = ConfigDict(from_attributes=True)

    uuid: str
    given_name: str | None = None
    family_name: str | None = None
    preferred_name: str | None = None
    given_name_at_birth: str | None = None
    family_name_at_birth: str | None = None
    date_of_birth: date | None = None
    gender: str | None = Field(default=None, description="ISO 5218 numeric code.")
    nationality: str | None = Field(default=None, description="ISO 3166 country code.")
    marital_status: str | None = None
    contact_phone: str | None = None
    contact_email: str | None = None
    address: dict[str, Any] | str | None = None
    created_at: datetime
    updated_at: datetime

    identifiers: list[IdentifierOut] = Field(default_factory=list)
    identity_documents: list[IdentityDocumentOut] = Field(default_factory=list)
    memberships: list[PersonMembershipOut] = Field(default_factory=list)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def name(self) -> str | None:
        """Computed display name from ``given_name`` and ``family_name``."""
        parts = [p for p in (self.given_name, self.family_name) if p]
        return " ".join(parts) if parts else None


class CreatePerson(BaseModel):
    """Payload for ``POST /v1/persons``."""

    given_name: str | None = None
    family_name: str | None = None
    preferred_name: str | None = None
    given_name_at_birth: str | None = None
    family_name_at_birth: str | None = None
    date_of_birth: date | None = None
    gender: str | None = None
    nationality: str | None = Field(default=None, max_length=16)
    marital_status: str | None = None
    contact_phone: str | None = Field(default=None, max_length=64)
    contact_email: str | None = Field(default=None, max_length=255)
    address: dict[str, Any] | str | None = None
    identifiers: list[CreateIdentifier] = Field(default_factory=list)

    @field_validator("gender")
    @classmethod
    def _validate_gender(cls, v: str | None) -> str | None:
        return validate_vocab(v, ISO_5218_GENDERS, "gender")

    @field_validator("marital_status")
    @classmethod
    def _validate_marital_status(cls, v: str | None) -> str | None:
        return validate_vocab(v, MARITAL_STATUSES, "marital_status")


class UpdatePerson(BaseModel):
    """Payload for ``PATCH /v1/persons/{uuid}``.

    All fields optional; only provided fields are updated. The ``updated_at``
    column is refreshed by SQLAlchemy's ``onupdate`` hook.
    """

    given_name: str | None = None
    family_name: str | None = None
    preferred_name: str | None = None
    given_name_at_birth: str | None = None
    family_name_at_birth: str | None = None
    date_of_birth: date | None = None
    gender: str | None = None
    nationality: str | None = Field(default=None, max_length=16)
    marital_status: str | None = None
    contact_phone: str | None = Field(default=None, max_length=64)
    contact_email: str | None = Field(default=None, max_length=255)
    address: dict[str, Any] | str | None = None

    @field_validator("gender")
    @classmethod
    def _validate_gender(cls, v: str | None) -> str | None:
        return validate_vocab(v, ISO_5218_GENDERS, "gender")

    @field_validator("marital_status")
    @classmethod
    def _validate_marital_status(cls, v: str | None) -> str | None:
        return validate_vocab(v, MARITAL_STATUSES, "marital_status")
