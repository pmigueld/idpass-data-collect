"""Liveness endpoint — no auth, used by Docker healthchecks and smoke tests."""

from __future__ import annotations

import logging

from litestar import Controller, Response, get
from litestar.response import Redirect
from litestar.status_codes import HTTP_200_OK, HTTP_503_SERVICE_UNAVAILABLE
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger(__name__)


class HealthController(Controller):
    """Exposes ``GET /health``."""

    path = "/health"
    tags = ["meta"]

    @get("/", include_in_schema=True)
    async def health(self, db_session: AsyncSession) -> Response[dict[str, str]]:
        """Return ``{status, db}``. DB check runs a trivial ``SELECT 1``."""
        try:
            await db_session.execute(text("SELECT 1"))
            return Response(content={"status": "ok", "db": "ok"}, status_code=HTTP_200_OK)
        except Exception:  # pragma: no cover - defensive
            logger.exception("health check DB probe failed")
            return Response(
                content={"status": "degraded", "db": "error"},
                status_code=HTTP_503_SERVICE_UNAVAILABLE,
            )


class DocsRedirectController(Controller):
    """Common alias: ``/docs`` → ``/schema``.

    Litestar serves Swagger UI at the OpenAPI root (``/schema``); adapter
    authors expect the FastAPI-style ``/docs`` URL.
    """

    path = "/docs"
    tags = ["meta"]
    include_in_schema = False

    @get("/")
    async def docs_alias(self) -> Redirect:
        return Redirect(path="/schema", status_code=307)
