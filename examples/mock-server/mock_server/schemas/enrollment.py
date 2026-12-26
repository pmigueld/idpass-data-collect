"""Program and Enrollment DTOs."""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from mock_server.schemas.identifier import CreateIdentifier, IdentifierOut
from mock_server.vocabularies import (
    ENROLLMENT_EXIT_REASONS,
    ENROLLMENT_STATUSES,
    validate_vocab,
)


class ProgramOut(BaseModel):
    """Program as returned to API consumers."""

    model_config = ConfigDict(from_attributes=True)

    uuid: str
    name: str
    program_uri: str | None = None
    description: str | None = None
    created_at: datetime
    updated_at: datetime


class CreateProgram(BaseModel):
    """Payload for ``POST /v1/programs``."""

    name: str = Field(min_length=1, max_length=255)
    program_uri: str | None = Field(default=None, max_length=255)
    description: str | None = None


class EnrollmentOut(BaseModel):
    """Enrollment as returned to API consumers."""

    model_config = ConfigDict(from_attributes=True)

    uuid: str
    beneficiary_uuid: str
    beneficiary_type: Literal["person", "group"]
    program_uuid: str | None = None
    program_uri: str | None = None
    enrollment_status: str
    enrollment_date: date | None = None
    exit_date: date | None = None
    exit_reason: str | None = None
    created_at: datetime
    updated_at: datetime

    identifiers: list[IdentifierOut] = Field(default_factory=list)


class CreateEnrollment(BaseModel):
    """Payload for ``POST /v1/enrollments``."""

    beneficiary_uuid: str = Field(min_length=1, max_length=36)
    beneficiary_type: Literal["person", "group"]
    program_uuid: str | None = Field(default=None, max_length=36)
    program_uri: str | None = Field(default=None, max_length=255)
    enrollment_status: str = Field(default="active", min_length=1, max_length=64)
    enrollment_date: date | None = None
    exit_date: date | None = None
    exit_reason: str | None = None
    identifiers: list[CreateIdentifier] = Field(default_factory=list)

    @field_validator("enrollment_status")
    @classmethod
    def _validate_status(cls, v: str) -> str:
        validated = validate_vocab(v, ENROLLMENT_STATUSES, "enrollment_status")
        assert validated is not None
        return validated

    @field_validator("exit_reason")
    @classmethod
    def _validate_exit_reason(cls, v: str | None) -> str | None:
        return validate_vocab(v, ENROLLMENT_EXIT_REASONS, "exit_reason")


class UpdateEnrollment(BaseModel):
    """Payload for ``PATCH /v1/enrollments/{uuid}``."""

    program_uuid: str | None = Field(default=None, max_length=36)
    program_uri: str | None = Field(default=None, max_length=255)
    enrollment_status: str | None = Field(default=None, min_length=1, max_length=64)
    enrollment_date: date | None = None
    exit_date: date | None = None
    exit_reason: str | None = None

    @field_validator("enrollment_status")
    @classmethod
    def _validate_status(cls, v: str | None) -> str | None:
        return validate_vocab(v, ENROLLMENT_STATUSES, "enrollment_status")

    @field_validator("exit_reason")
    @classmethod
    def _validate_exit_reason(cls, v: str | None) -> str | None:
        return validate_vocab(v, ENROLLMENT_EXIT_REASONS, "exit_reason")
