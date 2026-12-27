"""Program and Enrollment models — PublicSchema social protection enrollment."""

from __future__ import annotations

from datetime import date, datetime
from typing import TYPE_CHECKING
from uuid import uuid4

from sqlalchemy import Date, ForeignKey, Index, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from mock_server.db import Base, utc_now

if TYPE_CHECKING:
    from mock_server.models.identifier import Identifier


def _uuid_str() -> str:
    return str(uuid4())


class Program(Base):
    """A social protection program that beneficiaries enroll into."""

    __tablename__ = "program"

    uuid: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid_str)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    program_uri: Mapped[str | None] = mapped_column(String(255), nullable=True, unique=True)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)

    created_at: Mapped[datetime] = mapped_column(default=utc_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utc_now, onupdate=utc_now, nullable=False)

    enrollments: Mapped[list[Enrollment]] = relationship(
        back_populates="program",
        cascade="all, delete-orphan",
        lazy="selectin",
    )

    __table_args__ = (Index("ix_program_updated_at", "updated_at"),)


class Enrollment(Base):
    """Enrollment of a Person or Group beneficiary in a Program."""

    __tablename__ = "enrollment"

    uuid: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid_str)
    beneficiary_uuid: Mapped[str] = mapped_column(String(36), nullable=False)
    beneficiary_type: Mapped[str] = mapped_column(String(16), nullable=False, doc="'person' or 'group'")
    program_uuid: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("program.uuid", ondelete="SET NULL"), nullable=True
    )
    program_uri: Mapped[str | None] = mapped_column(String(255), nullable=True)
    enrollment_status: Mapped[str] = mapped_column(String(64), default="active", nullable=False)
    enrollment_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    exit_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    exit_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)

    created_at: Mapped[datetime] = mapped_column(default=utc_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utc_now, onupdate=utc_now, nullable=False)

    program: Mapped[Program | None] = relationship(back_populates="enrollments", lazy="joined")
    identifiers: Mapped[list[Identifier]] = relationship(
        back_populates="enrollment",
        cascade="all, delete-orphan",
        lazy="selectin",
    )

    __table_args__ = (Index("ix_enrollment_updated_at", "updated_at"),)
