"""Tests for /v1/programs and /v1/enrollments endpoints."""

from __future__ import annotations

import asyncio

import pytest


@pytest.mark.asyncio
async def test_program_and_enrollment_crud_and_sync(client, auth_headers):
    # Create program
    prog_resp = await client.post(
        "/v1/programs",
        json={
            "name": "Cash Assistance",
            "program_uri": "urn:mock:program:cash-assistance",
            "description": "Monthly cash transfer",
        },
        headers=auth_headers,
    )
    assert prog_resp.status_code == 201, prog_resp.text
    program = prog_resp.json()
    assert program["name"] == "Cash Assistance"

    list_progs = await client.get("/v1/programs", headers=auth_headers)
    assert list_progs.status_code == 200
    assert list_progs.json()["total"] == 1

    # Create a group beneficiary
    grp_resp = await client.post(
        "/v1/groups",
        json={"name": "Demo Household", "group_type": "household"},
        headers=auth_headers,
    )
    assert grp_resp.status_code == 201
    group = grp_resp.json()

    # Create enrollment with dc_guid identifier
    enr_resp = await client.post(
        "/v1/enrollments",
        json={
            "beneficiary_uuid": group["uuid"],
            "beneficiary_type": "group",
            "program_uuid": program["uuid"],
            "enrollment_status": "active",
            "enrollment_date": "2025-01-10",
            "identifiers": [
                {
                    "identifier_type": "dc_guid",
                    "identifier_value": "dc-enr-001",
                }
            ],
        },
        headers=auth_headers,
    )
    assert enr_resp.status_code == 201, enr_resp.text
    enrollment = enr_resp.json()
    assert enrollment["beneficiary_uuid"] == group["uuid"]
    assert enrollment["program_uri"] == "urn:mock:program:cash-assistance"
    id_types = {i["identifier_type"] for i in enrollment["identifiers"]}
    assert "system_id" in id_types
    assert "dc_guid" in id_types

    # Reject invalid enrollment_status
    bad_status = await client.post(
        "/v1/enrollments",
        json={
            "beneficiary_uuid": group["uuid"],
            "beneficiary_type": "group",
            "enrollment_status": "invalid_code",
        },
        headers=auth_headers,
    )
    assert bad_status.status_code == 422

    # Allow custom urn: status
    urn_status = await client.post(
        "/v1/enrollments",
        json={
            "beneficiary_uuid": group["uuid"],
            "beneficiary_type": "group",
            "enrollment_status": "urn:custom:status:waitlisted",
        },
        headers=auth_headers,
    )
    assert urn_status.status_code == 201

    # Optimistic concurrency via If-Match
    stale_patch = await client.patch(
        f"/v1/enrollments/{enrollment['uuid']}",
        json={"enrollment_status": "suspended"},
        headers={**auth_headers, "If-Match": "2000-01-01T00:00:00+00:00"},
    )
    assert stale_patch.status_code == 412

    await asyncio.sleep(0.02)
    watermark = enrollment["updated_at"]
    ok_patch = await client.patch(
        f"/v1/enrollments/{enrollment['uuid']}",
        json={
            "enrollment_status": "exited",
            "exit_date": "2025-06-01",
            "exit_reason": "graduated",
        },
        headers={**auth_headers, "If-Match": watermark},
    )
    assert ok_patch.status_code == 200, ok_patch.text
    assert ok_patch.json()["enrollment_status"] == "exited"

    # updated_since filter returns the patched enrollment
    delta = await client.get(
        "/v1/enrollments",
        params={"updated_since": watermark},
        headers=auth_headers,
    )
    assert delta.status_code == 200
    uuids = [item["uuid"] for item in delta.json()["items"]]
    assert enrollment["uuid"] in uuids

    # Delete
    del_resp = await client.delete(
        f"/v1/enrollments/{enrollment['uuid']}",
        headers=auth_headers,
    )
    assert del_resp.status_code == 204


async def test_program_uri_follows_the_program(client, auth_headers):
    """Moving an enrollment to another program takes that program's URI along."""
    programs = [
        (await client.post("/v1/programs", json={"name": n, "program_uri": f"urn:{n}"}, headers=auth_headers)).json()
        for n in ("a", "b")
    ]
    group = (await client.post("/v1/groups", json={"name": "Home"}, headers=auth_headers)).json()
    created = await client.post(
        "/v1/enrollments",
        json={"beneficiary_uuid": group["uuid"], "beneficiary_type": "group", "program_uuid": programs[0]["uuid"]},
        headers=auth_headers,
    )
    url = f"/v1/enrollments/{created.json()['uuid']}"
    assert created.json()["program_uri"] == "urn:a"

    async def patch(**body):
        resp = await client.patch(url, json=body, headers=auth_headers)
        assert resp.status_code == 200, resp.text
        return resp.json()["program_uri"]

    assert await patch(program_uuid=programs[1]["uuid"]) == "urn:b"
    assert await patch(program_uuid=programs[1]["uuid"], program_uri="urn:custom") == "urn:custom"
    assert await patch(program_uuid=programs[1]["uuid"], enrollment_status="suspended") == "urn:custom"
    assert await patch(program_uuid=None) is None
