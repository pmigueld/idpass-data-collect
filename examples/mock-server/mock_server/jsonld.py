"""JSON-LD content negotiation and serialization helpers for PublicSchema."""

from __future__ import annotations

from typing import Any

from litestar import Controller, Request, Response, get
from pydantic import BaseModel

from mock_server.config import get_settings

JSONLD_MEDIA_TYPE = "application/ld+json"

PUBLICSCHEMA_LOCAL_CONTEXT: dict[str, Any] = {
    "@context": {
        "@version": 1.1,
        "ps": "https://publicschema.org/vocab#",
        "schema": "https://schema.org/",
        "xsd": "http://www.w3.org/2001/XMLSchema#",
        "Person": "ps:Person",
        "Group": "ps:Group",
        "Household": "ps:Household",
        "GroupMembership": "ps:GroupMembership",
        "Identifier": "ps:Identifier",
        "IdentityDocument": "ps:IdentityDocument",
        "Program": "ps:Program",
        "Enrollment": "ps:Enrollment",
        "uuid": "ps:uuid",
        "name": "schema:name",
        "given_name": "schema:givenName",
        "family_name": "schema:familyName",
        "preferred_name": "ps:preferredName",
        "given_name_at_birth": "ps:givenNameAtBirth",
        "family_name_at_birth": "ps:familyNameAtBirth",
        "date_of_birth": {"@id": "schema:birthDate", "@type": "xsd:date"},
        "gender": "schema:gender",
        "nationality": "schema:nationality",
        "marital_status": "ps:maritalStatus",
        "contact_phone": "schema:telephone",
        "contact_email": "schema:email",
        "address": "schema:address",
        "group_type": "ps:groupType",
        "formation_date": {"@id": "ps:formationDate", "@type": "xsd:date"},
        "member_count": "ps:memberCount",
        "identifiers": "ps:identifier",
        "identity_documents": "ps:identityDocument",
        "memberships": "ps:membership",
        "identifier_type": "ps:identifierType",
        "identifier_value": "ps:identifierValue",
        "identifier_scheme_id": "ps:identifierSchemeId",
        "identifier_scheme_name": "ps:identifierSchemeName",
        "document_type": "ps:documentType",
        "issuing_authority": "ps:issuingAuthority",
        "issuing_jurisdiction": "ps:issuingJurisdiction",
        "issue_date": {"@id": "ps:issueDate", "@type": "xsd:date"},
        "expiry_date": {"@id": "ps:expiryDate", "@type": "xsd:date"},
        "start_date": {"@id": "ps:startDate", "@type": "xsd:dateTime"},
        "end_date": {"@id": "ps:endDate", "@type": "xsd:dateTime"},
        "joined_at": {"@id": "ps:startDate", "@type": "xsd:dateTime"},
        "ended_at": {"@id": "ps:endDate", "@type": "xsd:dateTime"},
        "program_uuid": "ps:programUuid",
        "program_uri": "ps:programUri",
        "beneficiary_uuid": "ps:beneficiaryUuid",
        "beneficiary_type": "ps:beneficiaryType",
        "enrollment_status": "ps:enrollmentStatus",
        "enrollment_date": {"@id": "ps:enrollmentDate", "@type": "xsd:date"},
        "exit_date": {"@id": "ps:exitDate", "@type": "xsd:date"},
        "exit_reason": "ps:exitReason",
    }
}


def wants_jsonld(request: Request) -> bool:
    """Return True if the request asks for JSON-LD via ``Accept`` or ``?format=jsonld``."""
    fmt = (request.query_params.get("format") or "").lower()
    if fmt in ("jsonld", "ld+json"):
        return True
    accept = (request.headers.get("accept") or "").lower()
    return JSONLD_MEDIA_TYPE in accept


def _annotate_identifier(item: dict[str, Any]) -> dict[str, Any]:
    return {"@type": "Identifier", **item}


def _annotate_identity_document(item: dict[str, Any]) -> dict[str, Any]:
    doc = {"@type": "IdentityDocument", **item}
    if isinstance(doc.get("identifier"), dict):
        doc["identifier"] = _annotate_identifier(doc["identifier"])
    return doc


def _annotate_membership(item: dict[str, Any]) -> dict[str, Any]:
    return {"@type": "GroupMembership", **item}


def to_jsonld_resource(data: dict[str, Any], resource_type: str, *, include_context: bool = True) -> dict[str, Any]:
    """Attach PublicSchema JSON-LD ``@context``, ``@id``, and ``@type`` to a serialized DTO."""
    result: dict[str, Any] = {}
    if include_context:
        result["@context"] = get_settings().publicschema_context_url

    uuid = data.get("uuid")
    if uuid:
        result["@id"] = f"urn:uuid:{uuid}"

    if resource_type == "Group" and data.get("group_type") == "household":
        result["@type"] = "Household"
    else:
        result["@type"] = resource_type

    for key, value in data.items():
        if key == "identifiers" and isinstance(value, list):
            result[key] = [_annotate_identifier(x) if isinstance(x, dict) else x for x in value]
        elif key == "identity_documents" and isinstance(value, list):
            result[key] = [_annotate_identity_document(x) if isinstance(x, dict) else x for x in value]
        elif key == "identifier" and isinstance(value, dict):
            result[key] = _annotate_identifier(value)
        elif key == "memberships" and isinstance(value, list):
            result[key] = [_annotate_membership(x) if isinstance(x, dict) else x for x in value]
        else:
            result[key] = value

    return result


def to_jsonld_paginated(page: dict[str, Any], resource_type: str) -> dict[str, Any]:
    """Wrap a paginated response with ``@context`` and per-item JSON-LD annotations."""
    return {
        "@context": get_settings().publicschema_context_url,
        "items": [to_jsonld_resource(item, resource_type, include_context=False) for item in page.get("items", [])],
        "total": page.get("total", 0),
        "limit": page.get("limit", 50),
        "offset": page.get("offset", 0),
        "next_offset": page.get("next_offset"),
    }


def negotiate_response(
    request: Request,
    payload: BaseModel,
    resource_type: str,
    *,
    paginated: bool = False,
    status_code: int = 200,
) -> Response[Any]:
    """Return ``payload`` as JSON-LD when requested, otherwise as flat JSON.

    Handlers annotate their return as ``Response[SomeOut]``. The annotation is
    what puts the response schema into the OpenAPI document.
    """
    if not wants_jsonld(request):
        return Response(content=payload, status_code=status_code)
    raw = payload.model_dump(mode="json")
    body = to_jsonld_paginated(raw, resource_type) if paginated else to_jsonld_resource(raw, resource_type)
    return Response(content=body, status_code=status_code, media_type=JSONLD_MEDIA_TYPE)


class ContextController(Controller):
    """Serves a local copy of the PublicSchema JSON-LD context for offline tests."""

    path = "/v1/context.jsonld"
    tags = ["meta"]

    @get("/")
    async def get_context(self) -> Response[dict[str, Any]]:
        return Response(
            content=PUBLICSCHEMA_LOCAL_CONTEXT,
            media_type=JSONLD_MEDIA_TYPE,
        )
