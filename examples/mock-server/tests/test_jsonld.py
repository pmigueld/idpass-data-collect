"""Tests for PublicSchema JSON-LD content negotiation and /v1/context.jsonld."""

from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_local_context_endpoint(client):
    resp = await client.get("/v1/context.jsonld")
    assert resp.status_code == 200
    assert "application/ld+json" in resp.headers["content-type"]
    body = resp.json()
    assert "@context" in body
    assert "Person" in body["@context"]
    assert "Household" in body["@context"]
    assert "Enrollment" in body["@context"]


@pytest.mark.asyncio
async def test_jsonld_content_negotiation_and_query_param(client, auth_headers, seeded):
    # Default Accept: application/json stays flat JSON (no @context)
    flat = await client.get("/v1/persons", headers=auth_headers)
    assert flat.status_code == 200
    assert "@context" not in flat.json()

    # Accept: application/ld+json returns JSON-LD
    ld = await client.get(
        "/v1/persons",
        headers={**auth_headers, "Accept": "application/ld+json"},
    )
    assert ld.status_code == 200
    assert "application/ld+json" in ld.headers["content-type"]
    ld_body = ld.json()
    assert ld_body["@context"] == "https://publicschema.org/ctx/draft.jsonld"
    assert len(ld_body["items"]) > 0
    first_person = ld_body["items"][0]
    assert first_person["@type"] == "Person"
    assert first_person["@id"] == f"urn:uuid:{first_person['uuid']}"
    assert first_person["identifiers"][0]["@type"] == "Identifier"

    # ?format=jsonld on groups emits Household for group_type == "household"
    grp_ld = await client.get(
        "/v1/groups",
        params={"format": "jsonld"},
        headers=auth_headers,
    )
    assert grp_ld.status_code == 200
    assert "application/ld+json" in grp_ld.headers["content-type"]
    grp_item = grp_ld.json()["items"][0]
    assert grp_item["@type"] == "Household"
    assert grp_item["@id"] == f"urn:uuid:{grp_item['uuid']}"
    assert grp_item["memberships"][0]["@type"] == "GroupMembership"

    # ?format=jsonld on enrollments emits Enrollment
    enr_ld = await client.get(
        "/v1/enrollments",
        params={"format": "jsonld"},
        headers=auth_headers,
    )
    assert enr_ld.status_code == 200
    assert enr_ld.json()["items"][0]["@type"] == "Enrollment"
