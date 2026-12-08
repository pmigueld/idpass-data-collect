# DataCollect

## Sync

Judge a sync change by a second cycle. The same external id must stay one entity, a newer valid write must survive conflict handling, and the pull watermark must advance. Follow one record from the adapter through `EventApplierService.submitForm` and `EntityStore` to the pull API and the client that applies those events. Duplicate warnings and review flags travel with the events; they must not replace the events with an empty result.

An adapter `healthCheck` has to probe the remote system. Returning healthy without a probe is wrong.

## Disclosure

This repository is public. Keep undisclosed vulnerability detail and internal tracker ids out of commits, pull requests, issues, and comments. Do that work in a private security advisory, and describe the control that shipped.
