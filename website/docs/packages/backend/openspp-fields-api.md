---
id: openspp-fields-api
title: OpenSPP Fields API
sidebar_position: 6
---

# OpenSPP Fields API

The OpenSPP Fields API provides endpoints for parsing and fetching field metadata from OpenSPP/Odoo instances. These endpoints are used by the Admin UI to help configure field mappings for OpenSPP synchronization.

## Endpoints

### Parse Fields from File

**POST** `/api/openspp-fields/parse-file`

Upload a JSON file containing a sample OpenSPP payload to extract field definitions.

**Authentication**: Required (JWT)

**Request**:
- Content-Type: `multipart/form-data`
- Body: Form data with `payload` field containing the JSON file

**Example Request**:
```bash
curl -X POST http://localhost:3000/api/openspp-fields/parse-file \
  -H "Authorization: Bearer <your-jwt-token>" \
  -F "payload=@sample-openspp-payload.json"
```

**Response**:
```json
{
  "fields": [
    {
      "name": "firstname",
      "type": "text",
      "label": "Firstname",
      "required": false
    },
    {
      "name": "lastname",
      "type": "text",
      "label": "Lastname",
      "required": false
    },
    {
      "name": "birthdate",
      "type": "date",
      "label": "Birthdate",
      "required": false
    },
    {
      "name": "gender_id",
      "type": "relation",
      "label": "Gender Id",
      "required": false,
      "options": [
        {
          "id": 1,
          "label": "Male"
        },
        {
          "id": 2,
          "label": "Female"
        }
      ]
    }
  ]
}
```

**Field Types**:
- `text`: Standard text fields
- `date`: Date fields (detected from date strings or Date objects)
- `relation`: Relation fields (many2one, many2many, one2many) - detected from `{"id": 0, "display_name": ""}` format or `[id, label]` tuples
- `selection`: Selection fields with predefined options

### Parse Fields from JSON

**POST** `/api/openspp-fields/parse`

Parse field definitions from a JSON payload in the request body.

**Authentication**: Required (JWT)

**Request**:
- Content-Type: `application/json`
- Body: JSON object or array containing sample OpenSPP data

**Example Request**:
```bash
curl -X POST http://localhost:3000/api/openspp-fields/parse \
  -H "Authorization: Bearer <your-jwt-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "firstname": "John",
    "lastname": "Doe",
    "birthdate": "1990-01-01",
    "gender_id": {"id": 1, "display_name": "Male"}
  }'
```

**Response**: Same as parse-file endpoint

**Notes**:
- If payload is an array, the first item is used for parsing
- Field types are inferred from the data structure
- Relation fields are detected from `{"id": X, "display_name": "..."}` format
- Legacy `[id, label]` tuple format is also supported but deprecated

### Fetch Fields from API

**POST** `/api/openspp-fields/fetch`

Fetch field metadata directly from an OpenSPP/Odoo instance using the `fields_get` API method.

**Authentication**: Required (JWT)

**Request**:
- Content-Type: `application/json`
- Body: JSON object with connection details

**Example Request**:
```bash
curl -X POST http://localhost:3000/api/openspp-fields/fetch \
  -H "Authorization: Bearer <your-jwt-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://openspp.example.com",
    "database": "openspp",
    "username": "admin",
    "password": "password",
    "model": "res.partner",
    "fields": ["firstname", "lastname", "birthdate"],
    "attributes": ["type", "string", "required", "selection"]
  }'
```

**Request Parameters**:

| Parameter   | Type     | Required | Description                                    |
| ----------- | -------- | -------- | ---------------------------------------------- |
| `url`       | string   | Yes      | Base URL of the OpenSPP/Odoo instance         |
| `database`  | string   | Yes      | Database name                                  |
| `username`  | string   | Yes      | Username for authentication                    |
| `password`  | string   | Yes      | Password for authentication                    |
| `model`     | string   | No       | Odoo model name (default: `"res.partner"`)   |
| `fields`    | string[] | No       | Specific fields to fetch (all if omitted)     |
| `attributes`| string[] | No       | Field attributes to fetch (default includes type, string, required, selection) |

**Response**:
```json
{
  "fields": [
    {
      "name": "firstname",
      "type": "text",
      "label": "First Name",
      "required": true
    },
    {
      "name": "lastname",
      "type": "text",
      "label": "Last Name",
      "required": true
    },
    {
      "name": "birthdate",
      "type": "date",
      "label": "Date of Birth",
      "required": false
    },
    {
      "name": "gender",
      "type": "selection",
      "label": "Gender",
      "required": false,
      "options": [
        {
          "id": "male",
          "label": "Male"
        },
        {
          "id": "female",
          "label": "Female"
        }
      ]
    },
    {
      "name": "partner_id",
      "type": "relation",
      "label": "Partner",
      "required": false
    }
  ]
}
```

**Field Type Mapping**:

Odoo field types are mapped to ParsedOpenSppField types as follows:

| Odoo Type    | Parsed Type | Notes                                    |
| ------------ | ---------- | ---------------------------------------- |
| `date`       | `date`     | Date fields                              |
| `datetime`   | `date`     | Datetime fields (treated as date)        |
| `many2one`   | `relation` | Many-to-one relations                    |
| `many2many`  | `relation` | Many-to-many relations                   |
| `one2many`   | `relation` | One-to-many relations                    |
| `selection` | `selection`| Selection fields with predefined options |
| Others       | `text`     | Default for all other types              |

**Error Responses**:

**400 Bad Request**:
```json
{
  "error": "URL, database, username, and password are required"
}
```
or, when the target URL resolves to a blocked private/internal address:
```json
{
  "error": "URLs targeting private or internal networks are not allowed"
}
```

**500 Internal Server Error**:
```json
{
  "error": "Failed to fetch fields from Odoo API: <error message>"
}
```

### Test OpenSPP V2 Connection

**POST** `/api/openspp-fields/v2/test-connection`

Verify OAuth2 client credentials and connectivity against an OpenSPP V2 (`spp_api_v2`) instance.

**Authentication**: Required (JWT)

**Request**:
- Content-Type: `application/json`
- Body:

```json
{
  "baseUrl": "https://openspp.example.com",
  "clientId": "your-client-id",
  "clientSecret": "your-client-secret"
}
```

**Response (success — HTTP 200)**:
```json
{
  "success": true,
  "scopes": ["individual:read", "individual:create", "group:read", "group:create", "studio:read"]
}
```

**Response (upstream auth/connection error — HTTP 200)**:
```json
{
  "success": false,
  "error": "Invalid client credentials"
}
```

### Fetch OpenSPP V2 Studio Fields

**POST** `/api/openspp-fields/v2/fields`

Fetch `api_exposed_only=true` Studio custom fields from `/api/v2/spp/Studio/fields` using OAuth2 client credentials.

**Authentication**: Required (JWT)

**Request**:
- Content-Type: `application/json`
- Body:

```json
{
  "baseUrl": "https://openspp.example.com",
  "clientId": "your-client-id",
  "clientSecret": "your-client-secret"
}
```

| Parameter | Type | Required | Description |
|---|---|---|---|
| `baseUrl` | string | Yes | Base URL of the OpenSPP V2 instance |
| `clientId` | string | Yes | OAuth2 client ID |
| `clientSecret` | string | Yes | OAuth2 client secret |

**Response**:
```json
{
  "fields": [
    {
      "name": "extension.household_income",
      "label": "Household Income",
      "type": "number",
      "targetType": "group",
      "required": false,
      "source": "studio",
      "selectionOptions": []
    }
  ]
}
```

## Security & Rate Limiting

- **SSRF Protection (`isBlockedExternalUrl`)**: Validates `url` on `/fetch` and `baseUrl` on `/v2/test-connection` and `/v2/fields`, rejecting `localhost`, `*.localhost`, loopback, RFC1918 private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), and link-local addresses with HTTP `400`.
- **Rate Limiting (`openSppLimiter`)**: `/parse-file` and `/fetch` are rate-limited to protect upstream instances and server resources.

## Use Cases

### Admin UI Integration

In the Admin UI program wizard:

1. **Integration step**: Uses `POST /api/openspp-fields/v2/test-connection` to verify V2 OAuth2 credentials.
2. **Field Mapping step (`MappingStep.vue`)**:
   - For **OpenSPP V1**, calls `POST /api/openspp-fields/fetch` to retrieve Odoo `fields_get` metadata.
   - For **OpenSPP V2**, loads 27 static core fields in the browser and calls `POST /api/openspp-fields/v2/fields` to fetch exposed Studio custom fields.
3. `/parse` and `/parse-file` remain available as backend API endpoints for programmatic use, though they are not wired to the Admin UI wizard.

### Field Mapping Configuration

Field mappings are stored at the top level of `externalSync.fieldMappings`:

```json
{
  "externalSync": {
    "type": "openspp-v1-adapter",
    "url": "https://openspp.example.com",
    "fieldMappings": [
      {
        "formField": "first_name",
        "opensppField": "firstname",
        "transformer": { "type": "text" }
      },
      {
        "formField": "birth_date",
        "opensppField": "birthdate",
        "transformer": {
          "type": "date",
          "options": { "inputFormat": "auto", "outputFormat": "YYYY-MM-DD" }
        }
      }
    ]
  }
}
```

## Postman Collection

A Postman collection for testing OpenSPP JSON-RPC API endpoints is available at:

`website/static/api/openspp-jsonrpc.postman_collection.json`

This collection includes examples for:
- Authentication with OpenSPP/Odoo
- Field metadata fetching using `fields_get`
- Data synchronization operations

## Related Documentation

- [OpenSPP Adapter (V1) Guide](../../adapters/openspp-adapter.md)
- [OpenSPP V2 Adapter Guide](../../adapters/openspp-v2-adapter.md)
- [External Sync Configuration](../../configuration/external-sync.md)
- [Import OpenSPP Fields](../../user-guide/import-openspp-fields.md)



