---
title: Data Export
sidebar_position: 2
---

# Data Export

DataCollect supports exporting beneficiary data in non-proprietary formats for portability, backup, and compliance with data subject rights.

## Export Methods

### Programmatic Export (ExportImportManager API)

The core library provides an `ExportImportManager` interface for exporting all data:

```typescript
import { ExportImportManager } from '@idpass/data-collect-core'

// Export as JSON
const jsonBuffer = await exportImportManager.exportData('json')
```

**Formats:**
- `json` — human-readable JSON; suitable for interoperability with other systems and backups

:::note Binary format
`'binary'` is accepted by the type signature but is not currently implemented and throws `Binary format not implemented`.
:::

### Direct Database Export

For server-side deployments, data can be exported using standard PostgreSQL tools:

```bash
# Export all entities and events across all programs
pg_dump -t entities -t events --data-only your_database > export.sql

# Export entities for a specific program as CSV
psql your_database -c "COPY (SELECT * FROM entities WHERE tenant_id = 'your-program-id') TO STDOUT WITH CSV HEADER" > entities.csv
```

## Data Format

### JSON Export Structure

Exported JSON contains:

- **entities** — current state of all groups and individuals
- **events** — complete event history (audit trail)

### Importing Exported Data

Data exported in JSON format can be imported into another DataCollect instance:

```typescript
const importResult = await exportImportManager.importData(buffer)
console.log(`Imported ${importResult.importedEntities} entities`)
```

## Use Cases

- **Data portability** — move beneficiary data between DataCollect deployments
- **Backup** — create regular exports for disaster recovery
- **Compliance** — fulfill data subject access requests (right of access, right to portability)
- **Migration** — move data to or from other systems using JSON as an interchange format
- **Audit** — export event history for external review

## Related

- [ExportImportManager API Reference](../packages/datacollect/api/interfaces/ExportImportManager.md)
- [Import OpenSPP Fields](./import-openspp-fields.md)
