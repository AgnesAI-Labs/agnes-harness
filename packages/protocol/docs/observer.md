# Observer data contracts

Generated from schema/session-v1.json by tools/gen-docs.ts. Do not edit by hand.

| Type | Fields |
|---|---|
| `ObserverObservedUsage` | `tokens`, `observation?` |
| `ObserverTokens` | `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning` |
| `ObserverToolCategory` | `{}` |
| `ObserverProjectionRules` | `rulesVersion`, `schemaVersion`, `canonicalizationVersion`, `accountingVersion`, `classificationVersion`, `timingVersion`, `redactionVersion`, `toolCategories` |
| `ObserverTiming` | `firstPublicTextMs`, `callOrdinal`, `measurement`, `observation` |
| `ObserverCost` | `usdMicros`, `credits`, `unit`, `source`, `creditSource`, `complete`, `creditsComplete`, `creditsPerUsd?` |
| `ObserverCallView` | `effectId`, `seq`, `ordinal`, `model`, `tokens`, `cost`, `timing` |
| `ObserverUsageRecord` | `schemaVersion`, `streamId`, `turnId`, `sourceCut`, `revision`, `recordId`, `rulesDigest`, `policyVersion`, `startedAt`, `endedAt`, `elapsedMs`, `endReason`, `complete`, `tokens`, `cost`, `timing`, `tools`, `process` |
| `ObserverGrant` | `channel`, `destinationId`, `streamId`, `epoch`, `grantCut`, `policyRevision`, `rulesDigest`, `rulesEventSeq`, `continuityId` |
| `ObserverPrepared` | `version`, `destinationId`, `streamId`, `epoch`, `batchId`, `rulesDigest`, `firstPreparedAt`, `channel`, `records` \| `version`, `destinationId`, `streamId`, `epoch`, `batchId`, `rulesDigest`, `firstPreparedAt`, `channel`, `fromSeq`, `toSeq`, `sourceDigest`, `payloadDigest`, `frameIndex`, `frameCount`, `frameDigest` |
| `ObserverReceipt` | `version`, `destinationId`, `streamId`, `epoch`, `batchId`, `durable`, `channel`, `accepted` \| `version`, `destinationId`, `streamId`, `epoch`, `batchId`, `durable`, `channel`, `payloadDigest`, `acceptedThrough` |
| `ObserverSettings` | `policyRevision`, `channels` |
| `ObserverStatus` | `channel`, `state`, `policyRevision`, `destinationId?`, `epoch?`, `grantCut?`, `recordedThrough?`, `acceptedThrough?`, `pendingRecords?` |
| `ObserverRulesEvent` | `rules`, `rulesDigest` |
| `ObserverRulesBoundary` | `rulesDigest`, `effectiveAfterSeq` |
| `ObserverRebuildBinding` | `rulesDigest`, `fromSeq`, `toSeq` |
| `ObserverLocalAdmission` | `schemaVersion`, `rulesEventSeq`, `identitySeq`, `rulesDigest` |
| `ObserverIdentity` | `lineage?`, `streamId`, `rulesDigest`, `rulesEventSeq` |
| `ObserverRevoke` | `channel`, `destinationId`, `streamId`, `epoch`, `policyRevision`, `reason` |
| `ObserverChildOrigin` | `{}` \| `{}` |
| `ObserverChildOriginV1` | `schemaVersion`, `childSessionId`, `creationId`, `parentLane`, `parentPhysicalTurn`, `parentTurnStartSeq`, `parentTurnStartedAt`, `parentStepStartSeq`, `parentSourceCut`, `parentSourceDigest`, `parentIntentRecordedAt`, `source` |
| `ObserverChildOriginV2` | `schemaVersion`, `childSessionId`, `creationId`, `parentLane`, `parentPhysicalTurn`, `parentTurnStartSeq`, `parentTurnStartedAt`, `parentStepStartSeq`, `parentSourceCut`, `parentSourceDigest`, `parentIntentRecordedAt`, `source` |
