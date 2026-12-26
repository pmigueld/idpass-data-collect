"""Group DTOs."""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_validator

from mock_server.schemas.identifier import CreateIdentifier, IdentifierOut
from mock_server.vocabularies import GROUP_TYPES, validate_vocab


class GroupMembershipOut(BaseModel):
    """Membership view inside a Group response (focuses on the Person side)."""

    model_config = ConfigDict(from_attributes=True)

    person_uuid: str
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


class GroupOut(BaseModel):
    """Group as returned to API consumers."""

    model_config = ConfigDict(from_attributes=True)

    uuid: str
    name: str
    group_type: str
    formation_date: date | None = None
    address: dict[str, Any] | str | None = None
    created_at: datetime
    updated_at: datetime

    identifiers: list[IdentifierOut] = Field(default_factory=list)
    memberships: list[GroupMembershipOut] = Field(default_factory=list)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def member_count(self) -> int:
        """Count of active memberships (``ended_at`` is None)."""
        return sum(1 for m in self.memberships if m.ended_at is None)


class CreateGroup(BaseModel):
    """Payload for ``POST /v1/groups``."""

    name: str = Field(min_length=1, max_length=255)
    group_type: str = Field(default="household", min_length=1, max_length=64)
    formation_date: date | None = None
    address: dict[str, Any] | str | None = None
    identifiers: list[CreateIdentifier] = Field(default_factory=list)

    @field_validator("group_type")
    @classmethod
    def _validate_group_type(cls, v: str) -> str:
        validated = validate_vocab(v, GROUP_TYPES, "group_type")
        assert validated is not None
        return validated


class UpdateGroup(BaseModel):
    """Payload for ``PATCH /v1/groups/{uuid}``."""

    name: str | None = Field(default=None, min_length=1, max_length=255)
    group_type: str | None = Field(default=None, min_length=1, max_length=64)
    formation_date: date | None = None
    address: dict[str, Any] | str | None = None

    @field_validator("group_type")
    @classmethod
    def _validate_group_type(cls, v: str | None) -> str | None:
        return validate_vocab(v, GROUP_TYPES, "group_type")


class MemberAdd(BaseModel):
    """Payload for ``POST /v1/groups/{uuid}/members``."""

    person_uuid: str
    role: str | None = Field(default="member", max_length=64)
