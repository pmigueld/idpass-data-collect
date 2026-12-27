"""Tests for /v1/groups CRUD + membership."""

from __future__ import annotations

import pytest
from httpx import AsyncClient
from sqlalchemy import update

from mock_server.db import get_sessionmaker, utc_now
from mock_server.models import GroupMembership


async def test_create_group_auto_system_id(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    """POST creates the group with an auto-assigned system_id identifier."""
    r = await client.post("/v1/groups", json={"name": "Lovelace Household"}, headers=auth_headers)
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["name"] == "Lovelace Household"
    assert body["group_type"] == "household"
    assert any(i["identifier_type"] == "system_id" for i in body["identifiers"])


async def test_group_crud_cycle(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    """Full POST → GET → PATCH → DELETE cycle."""
    created = (await client.post("/v1/groups", json={"name": "X"}, headers=auth_headers)).json()
    uuid = created["uuid"]
    assert (await client.get(f"/v1/groups/{uuid}", headers=auth_headers)).status_code == 200
    r = await client.patch(f"/v1/groups/{uuid}", json={"name": "X2"}, headers=auth_headers)
    assert r.status_code == 200 and r.json()["name"] == "X2"
    assert (await client.delete(f"/v1/groups/{uuid}", headers=auth_headers)).status_code == 204


async def test_add_and_remove_member(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    """Membership add + remove round-trip."""
    group = (await client.post("/v1/groups", json={"name": "HH"}, headers=auth_headers)).json()
    person = (await client.post("/v1/persons", json={"given_name": "M"}, headers=auth_headers)).json()

    r = await client.post(
        f"/v1/groups/{group['uuid']}/members",
        json={"person_uuid": person["uuid"], "role": "head"},
        headers=auth_headers,
    )
    assert r.status_code == 201, r.text
    fetched = (await client.get(f"/v1/groups/{group['uuid']}", headers=auth_headers)).json()
    assert len(fetched["memberships"]) == 1
    assert fetched["memberships"][0]["person_uuid"] == person["uuid"]

    r2 = await client.delete(f"/v1/groups/{group['uuid']}/members/{person['uuid']}", headers=auth_headers)
    assert r2.status_code == 204
    fetched2 = (await client.get(f"/v1/groups/{group['uuid']}", headers=auth_headers)).json()
    assert fetched2["memberships"] == []


async def test_duplicate_member_409(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    """Adding the same person twice returns 409 CONFLICT."""
    group = (await client.post("/v1/groups", json={"name": "D"}, headers=auth_headers)).json()
    person = (await client.post("/v1/persons", json={"given_name": "D"}, headers=auth_headers)).json()
    assert (
        await client.post(
            f"/v1/groups/{group['uuid']}/members",
            json={"person_uuid": person["uuid"]},
            headers=auth_headers,
        )
    ).status_code == 201
    dup = await client.post(
        f"/v1/groups/{group['uuid']}/members",
        json={"person_uuid": person["uuid"]},
        headers=auth_headers,
    )
    assert dup.status_code == 409


async def test_group_if_match_mismatch(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    """Groups also honour If-Match."""
    group = (await client.post("/v1/groups", json={"name": "G"}, headers=auth_headers)).json()
    bad = "1999-01-01T00:00:00+00:00"
    r = await client.patch(
        f"/v1/groups/{group['uuid']}",
        json={"name": "G2"},
        headers={**auth_headers, "If-Match": bad},
    )
    assert r.status_code == 412


@pytest.mark.asyncio
async def test_create_group_with_identifiers_household_fields_and_vocab(client, auth_headers):
    resp = await client.post(
        "/v1/groups",
        json={
            "name": "Johnson Household",
            "group_type": "household",
            "formation_date": "1956-08-01",
            "address": {"locality": "Hampton", "country": "US"},
            "identifiers": [
                {"identifier_type": "dc_guid", "identifier_value": "dc-group-001"},
            ],
        },
        headers=auth_headers,
    )
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["formation_date"] == "1956-08-01"
    assert body["member_count"] == 0
    id_types = {i["identifier_type"] for i in body["identifiers"]}
    assert {"system_id", "dc_guid"}.issubset(id_types)

    # Reject invalid group_type with 422
    bad_type = await client.post(
        "/v1/groups",
        json={"name": "Bad", "group_type": "not_a_group_type"},
        headers=auth_headers,
    )
    assert bad_type.status_code == 422


async def test_ended_membership_can_be_reactivated(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    """Adding a person whose membership ended reopens it and returns the current members."""
    group = (await client.post("/v1/groups", json={"name": "Reopened"}, headers=auth_headers)).json()
    person = (await client.post("/v1/persons", json={"given_name": "Pat"}, headers=auth_headers)).json()
    url = f"/v1/groups/{group['uuid']}/members"

    added = await client.post(url, json={"person_uuid": person["uuid"], "role": "head"}, headers=auth_headers)
    assert [m["role"] for m in added.json()["memberships"]] == ["head"]

    async with get_sessionmaker()() as session:
        await session.execute(update(GroupMembership).values(ended_at=utc_now()))
        await session.commit()
    ended = (await client.get(f"/v1/groups/{group['uuid']}", headers=auth_headers)).json()
    assert ended["member_count"] == 0

    again = await client.post(url, json={"person_uuid": person["uuid"], "role": "spouse"}, headers=auth_headers)
    assert again.status_code == 201, again.text
    assert again.json()["member_count"] == 1
    assert [(m["role"], m["ended_at"]) for m in again.json()["memberships"]] == [("spouse", None)]
