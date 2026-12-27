"""Form validation on the /ui pages."""

from __future__ import annotations

from httpx import AsyncClient


async def _login(client: AsyncClient) -> None:
    resp = await client.post("/ui/login", data={"username": "admin", "password": "admin"}, follow_redirects=False)
    assert resp.status_code == 303


async def test_group_form_explains_an_invalid_type(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    """An unknown group type shows the form again, with the input kept and nothing saved."""
    await _login(client)
    blank = await client.get("/ui/groups/new")
    assert "informal_group" in blank.text

    rejected = await client.post("/ui/groups/new", data={"name": "Typed name", "group_type": "case"})
    assert rejected.status_code == 422
    assert "Invalid group_type" in rejected.text
    assert 'value="Typed name"' in rejected.text
    assert (await client.get("/v1/groups", headers=auth_headers)).json()["total"] == 0

    group = (await client.post("/v1/groups", json={"name": "Home"}, headers=auth_headers)).json()
    edit = f"/ui/groups/{group['uuid']}/edit"
    for form in ({"name": "Home", "group_type": "case"}, {"name": "", "group_type": "family"}):
        assert (await client.post(edit, data=form)).status_code == 422
    assert (await client.get(f"/v1/groups/{group['uuid']}", headers=auth_headers)).json() == group

    saved = await client.post(edit, data={"name": "Home 2", "group_type": "family"}, follow_redirects=False)
    assert saved.status_code == 303


async def test_person_forms_explain_invalid_values(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    """Bad dates, codes and blank identifiers are form errors, not server errors."""
    await _login(client)
    person = (await client.post("/v1/persons", json={"given_name": "Ada"}, headers=auth_headers)).json()
    base = f"/ui/persons/{person['uuid']}"
    assert 'value="Ada"' in (await client.get(f"{base}/edit")).text

    for url, form in (
        ("/ui/persons/new", {"given_name": "Bo", "date_of_birth": "not-a-date"}),
        (f"{base}/edit", {"given_name": "Bo", "gender": "7"}),
        (f"{base}/identifiers/new", {"identifier_type": "passport_number", "identifier_value": ""}),
    ):
        resp = await client.post(url, data=form)
        assert resp.status_code == 422, (url, resp.text)
        assert 'class="alert error"' in resp.text
    assert (await client.get("/v1/persons", headers=auth_headers)).json()["items"] == [person]
