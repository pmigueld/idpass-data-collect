"""ProgramService & EnrollmentService: CRUD + sync queries."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from mock_server.config import Settings, get_settings
from mock_server.errors import ConflictError, NotFoundError
from mock_server.models import Enrollment, Group, Person, Program
from mock_server.schemas.enrollment import (
    CreateEnrollment,
    CreateProgram,
    UpdateEnrollment,
)
from mock_server.services._common import check_if_match
from mock_server.services.identifier_service import IdentifierService


class ProgramService:
    """CRUD for Program resources."""

    def __init__(self, session: AsyncSession, settings: Settings | None = None) -> None:
        self.session = session
        self.settings = settings or get_settings()

    async def get(self, uuid: str) -> Program:
        program = await self.session.get(Program, uuid)
        if program is None:
            raise NotFoundError(f"Program {uuid} not found")
        return program

    async def list(self, *, limit: int = 50, offset: int = 0) -> tuple[list[Program], int]:
        limit = max(1, min(limit, 500))
        offset = max(0, offset)
        stmt = select(Program).order_by(Program.updated_at.asc(), Program.uuid.asc()).limit(limit).offset(offset)
        count_stmt = select(func.count(Program.uuid))
        rows = list((await self.session.execute(stmt)).scalars().all())
        total = int((await self.session.execute(count_stmt)).scalar_one())
        return rows, total

    async def create(self, payload: CreateProgram) -> Program:
        program = Program(
            name=payload.name,
            program_uri=payload.program_uri,
            description=payload.description,
        )
        self.session.add(program)
        try:
            await self.session.flush()
        except IntegrityError as exc:
            raise ConflictError(f"Program with URI {payload.program_uri!r} already exists.") from exc
        await self.session.refresh(program)
        return program


class EnrollmentService:
    """CRUD + sync query helpers for Enrollment resources."""

    def __init__(self, session: AsyncSession, settings: Settings | None = None) -> None:
        self.session = session
        self.settings = settings or get_settings()
        self.identifiers = IdentifierService(session, self.settings)

    async def get(self, uuid: str) -> Enrollment:
        enrollment = await self.session.get(Enrollment, uuid)
        if enrollment is None:
            raise NotFoundError(f"Enrollment {uuid} not found")
        return enrollment

    async def list(
        self,
        *,
        updated_since: datetime | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[Enrollment], int]:
        limit = max(1, min(limit, 500))
        offset = max(0, offset)
        stmt = select(Enrollment)
        count_stmt = select(func.count(Enrollment.uuid))
        if updated_since is not None:
            stmt = stmt.where(Enrollment.updated_at > updated_since)
            count_stmt = count_stmt.where(Enrollment.updated_at > updated_since)
        stmt = stmt.order_by(Enrollment.updated_at.asc(), Enrollment.uuid.asc()).limit(limit).offset(offset)
        rows = list((await self.session.execute(stmt)).scalars().all())
        total = int((await self.session.execute(count_stmt)).scalar_one())
        return rows, total

    async def create(self, payload: CreateEnrollment) -> Enrollment:
        # Validate beneficiary exists
        if payload.beneficiary_type == "person":
            beneficiary = await self.session.get(Person, payload.beneficiary_uuid)
            if beneficiary is None:
                raise NotFoundError(f"Person {payload.beneficiary_uuid} not found")
        else:
            beneficiary = await self.session.get(Group, payload.beneficiary_uuid)
            if beneficiary is None:
                raise NotFoundError(f"Group {payload.beneficiary_uuid} not found")

        program_uri = payload.program_uri
        if payload.program_uuid:
            program = await self.session.get(Program, payload.program_uuid)
            if program is None:
                raise NotFoundError(f"Program {payload.program_uuid} not found")
            if not program_uri:
                program_uri = program.program_uri

        enrollment = Enrollment(
            beneficiary_uuid=payload.beneficiary_uuid,
            beneficiary_type=payload.beneficiary_type,
            program_uuid=payload.program_uuid,
            program_uri=program_uri,
            enrollment_status=payload.enrollment_status,
            enrollment_date=payload.enrollment_date,
            exit_date=payload.exit_date,
            exit_reason=payload.exit_reason,
        )
        self.session.add(enrollment)
        await self.session.flush()
        await self.identifiers.auto_assign_system_id(enrollment=enrollment)
        for ident in payload.identifiers:
            await self.identifiers.add_enrollment_identifier(
                enrollment.uuid,
                identifier_type=ident.identifier_type,
                identifier_value=ident.identifier_value,
                identifier_scheme_id=ident.identifier_scheme_id,
                identifier_scheme_name=ident.identifier_scheme_name,
            )
        await self.session.refresh(enrollment)
        return enrollment

    async def update(
        self,
        uuid: str,
        payload: UpdateEnrollment,
        *,
        if_match: str | None = None,
    ) -> Enrollment:
        enrollment = await self.get(uuid)
        check_if_match(if_match, enrollment.updated_at)
        data = payload.model_dump(exclude_unset=True)
        if "program_uuid" in data:
            program = None
            if data["program_uuid"] is not None:
                program = await self.session.get(Program, data["program_uuid"])
                if program is None:
                    raise NotFoundError(f"Program {data['program_uuid']} not found")
            # The URI names the program, so it follows the program unless the caller sets it.
            program_changed = data["program_uuid"] != enrollment.program_uuid
            if "program_uri" not in data and (program_changed or not enrollment.program_uri):
                data["program_uri"] = program.program_uri if program else None
        for k, v in data.items():
            setattr(enrollment, k, v)
        await self.session.flush()
        await self.session.refresh(enrollment)
        return enrollment

    async def delete(self, uuid: str) -> None:
        enrollment = await self.get(uuid)
        await self.session.delete(enrollment)
        await self.session.flush()
