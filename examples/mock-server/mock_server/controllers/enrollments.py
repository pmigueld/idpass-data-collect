"""REST controllers for Program and Enrollment resources."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any

from litestar import Controller, Request, Response, delete, get, patch, post
from litestar.params import Parameter
from litestar.status_codes import HTTP_201_CREATED, HTTP_204_NO_CONTENT
from sqlalchemy.ext.asyncio import AsyncSession

from mock_server.auth.guards import jwt_auth_guard
from mock_server.jsonld import negotiate_response
from mock_server.schemas import (
    CreateEnrollment,
    CreateProgram,
    EnrollmentOut,
    PaginatedResponse,
    ProgramOut,
    UpdateEnrollment,
)
from mock_server.services import EnrollmentService, ProgramService


def _program_out(program: Any) -> ProgramOut:
    return ProgramOut.model_validate(program)


def _enrollment_out(enrollment: Any) -> EnrollmentOut:
    return EnrollmentOut.model_validate(enrollment)


class ProgramController(Controller):
    """``/v1/programs*`` routes. Protected by :func:`jwt_auth_guard`."""

    path = "/v1/programs"
    tags = ["programs"]
    guards = [jwt_auth_guard]

    @get("/")
    async def list_programs(
        self,
        request: Request,
        db_session: AsyncSession,
        limit: Annotated[int, Parameter(ge=1, le=500)] = 50,
        offset: Annotated[int, Parameter(ge=0)] = 0,
    ) -> Response[PaginatedResponse[ProgramOut]]:
        svc = ProgramService(db_session)
        rows, total = await svc.list(limit=limit, offset=offset)
        next_offset = offset + limit if offset + limit < total else None
        page = PaginatedResponse[ProgramOut](
            items=[_program_out(r) for r in rows],
            total=total,
            limit=limit,
            offset=offset,
            next_offset=next_offset,
        )
        return negotiate_response(request, page, "Program", paginated=True)

    @post("/", status_code=HTTP_201_CREATED)
    async def create_program(
        self,
        data: CreateProgram,
        request: Request,
        db_session: AsyncSession,
    ) -> Response[ProgramOut]:
        svc = ProgramService(db_session)
        program = await svc.create(data)
        return negotiate_response(request, _program_out(program), "Program", status_code=HTTP_201_CREATED)


class EnrollmentController(Controller):
    """``/v1/enrollments*`` routes. Protected by :func:`jwt_auth_guard`."""

    path = "/v1/enrollments"
    tags = ["enrollments"]
    guards = [jwt_auth_guard]

    @get("/")
    async def list_enrollments(
        self,
        request: Request,
        db_session: AsyncSession,
        updated_since: Annotated[datetime | None, Parameter()] = None,
        limit: Annotated[int, Parameter(ge=1, le=500)] = 50,
        offset: Annotated[int, Parameter(ge=0)] = 0,
    ) -> Response[PaginatedResponse[EnrollmentOut]]:
        svc = EnrollmentService(db_session)
        rows, total = await svc.list(updated_since=updated_since, limit=limit, offset=offset)
        next_offset = offset + limit if offset + limit < total else None
        page = PaginatedResponse[EnrollmentOut](
            items=[_enrollment_out(r) for r in rows],
            total=total,
            limit=limit,
            offset=offset,
            next_offset=next_offset,
        )
        return negotiate_response(request, page, "Enrollment", paginated=True)

    @get("/{uuid:str}")
    async def get_enrollment(self, uuid: str, request: Request, db_session: AsyncSession) -> Response[EnrollmentOut]:
        svc = EnrollmentService(db_session)
        return negotiate_response(request, _enrollment_out(await svc.get(uuid)), "Enrollment")

    @post("/", status_code=HTTP_201_CREATED)
    async def create_enrollment(
        self,
        data: CreateEnrollment,
        request: Request,
        db_session: AsyncSession,
    ) -> Response[EnrollmentOut]:
        svc = EnrollmentService(db_session)
        enrollment = await svc.create(data)
        return negotiate_response(
            request,
            _enrollment_out(enrollment),
            "Enrollment",
            status_code=HTTP_201_CREATED,
        )

    @patch("/{uuid:str}")
    async def update_enrollment(
        self,
        uuid: str,
        data: UpdateEnrollment,
        request: Request,
        db_session: AsyncSession,
    ) -> Response[EnrollmentOut]:
        if_match = request.headers.get("if-match")
        svc = EnrollmentService(db_session)
        enrollment = await svc.update(uuid, data, if_match=if_match)
        return negotiate_response(request, _enrollment_out(enrollment), "Enrollment")

    @delete("/{uuid:str}", status_code=HTTP_204_NO_CONTENT)
    async def delete_enrollment(self, uuid: str, db_session: AsyncSession) -> None:
        svc = EnrollmentService(db_session)
        await svc.delete(uuid)
