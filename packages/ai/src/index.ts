export type { AdapterStreamOptions, WireEvent } from './adapter.js'
export { WireAdapter } from './adapter.js'
export { AGNES_SYS1_WIRE_API, AgnesSys1Adapter } from './adapters/agnes-sys1/index.js'
export { JEV_WIRE_API, JevAdapter } from './adapters/jev/index.js'
export type { ImagesImpl } from './adapters/media/index.js'
export { IMAGE_ROUTE, MediaAdapter, VIDEO_ROUTE } from './adapters/media/index.js'
export { MediaImageSideAdapter } from './adapters/media/media-side-adapter.js'
export type { VideoClient, VideoPollResult, VideoStatus } from './adapters/media/video-job.js'
export { pollUntilDone, pollVideoStream } from './adapters/media/video-job.js'
export type {
  MediaImageWireInput,
  MediaImageWireItem,
  MediaImageWireResult,
} from './adapters/media/wire-image.js'
export {
  callChatModalitiesImage,
  callOpenAiImages,
  callOpenRouterImages,
  clearImageEditStrategyCache,
  type ImageEditStrategy,
  KNOWN_IMAGE_MODELS,
  MAX_GENERATED_IMAGE_BYTES,
  MEDIA_IMAGE_ADAPTER_VERSION,
  MEDIA_IMAGE_WIRE_API,
  MediaImageWireError,
} from './adapters/media/wire-image.js'
export type {
  MediaVideoWireInput,
  MediaVideoWireResult,
  OpenAiVideoClientOptions,
} from './adapters/media/wire-video.js'
export {
  DEFAULT_VIDEO_TIMEOUT_MS,
  generateOpenAiVideo,
  KNOWN_VIDEO_MODELS,
  MAX_GENERATED_VIDEO_BYTES,
  MediaVideoWireError,
  OpenAiVideosClient,
} from './adapters/media/wire-video.js'
export {
  MAX_SPEECH_BYTES,
  OPENAI_AUDIO_WIRE_API,
  OpenAiAudioAdapter,
  openAiAudioUnits,
  probeOpenAiAudioEndpoint,
  wavHeader,
} from './adapters/openai-audio/index.js'
export type {
  ApiKeyAdapterOptions,
  ApiKeyAdaptersOptions,
  ApiKeyCatalogOptions,
  ApiKeyProviderErrorCode,
  ApiKeyProviderId,
  ApiKeyProviderRegistryEntry,
} from './adapters/pi/api-key-providers.js'
export {
  API_KEY_CREDENTIAL_REFS,
  API_KEY_PROVIDER_REGISTRY,
  ApiKeyProviderError,
  createApiKeyProviderAdapters,
  createApiKeyProviderConfigs,
  getApiKeyProvider,
  getModelCatalogueFacts,
} from './adapters/pi/api-key-providers.js'
export type {
  CodexCredential,
  CodexCredentialStore,
  CodexInteraction,
  SubscriptionCredential,
  SubscriptionCredentialStore,
  SubscriptionInteraction,
  SubscriptionLoginMethod,
  SubscriptionModel,
  SubscriptionProviderEntry,
  SubscriptionProviderId,
} from './adapters/pi/codex.js'
export {
  CODEX_API,
  CODEX_ID,
  CODEX_PROVIDER,
  CODEX_URL,
  codexAuth,
  getSubscriptionProvider,
  SUBSCRIPTION_PROVIDER_REGISTRY,
  subscriptionAuth,
  subscriptionCredentialAuth,
  subscriptionModels,
  testCodexCredential,
  testSubscriptionCredential,
} from './adapters/pi/codex.js'
export type { ManualRoute } from './adapters/pi/index.js'
export { PiAdapter, toPiModel } from './adapters/pi/index.js'
export { reportsPhysicalDispatch } from './adapters/pi/physical-send.js'
export {
  fetchProviderModels,
  type ProviderCatalogueFailure,
  type ProviderModels,
} from './adapters/pi/probe-models.js'
export { PI_ADAPTER_APIS } from './adapters/pi/wire.js'
export { validateModelBaseUrl } from './base-url.js'
export type { ModelCatalogueFacts } from './catalogue-facts.js'
export { readModelCatalogueFacts } from './catalogue-facts.js'
export { isChatModelId } from './chat-model.js'
export type { ContractStoreOptions } from './contract/store.js'
export { FileContractStore, loadContractStore } from './contract/store.js'
export type { ContractManifest, ContractSyntax } from './contract/types.js'
export type { ContractStore } from './contract-store.js'
export { NullContractStore } from './contract-store.js'
export type { DecodeFixture, FixtureChunk } from './decode/fixtures.js'
export {
  DECODE_FIXTURE_FILES,
  DECODE_SPLITS,
  loadDecodeFixtures,
  runDecodeFixture,
} from './decode/fixtures.js'
export { createState, finish, mergeDeltas, step } from './decode/machine.js'
export { nativeToolCallFormats } from './decode/prose-calls.js'
export { PARSER_VERSION, RULES, RULES_DIGEST } from './decode/rules/index.js'
export type { DecodeContext, DecodeInput, DecodeState, Rule } from './decode/types.js'
export type { AiSetupErrorCode } from './errors.js'
export { AiSetupError } from './errors.js'
export type { EscalationSignals } from './escalation.js'
export { Escalation } from './escalation.js'
export { guardSequence, normalizeError, RETRYABLE, retryHint } from './guard.js'
export type { KnownModel } from './known-models.js'
export { knownModel } from './known-models.js'
export { bindModelAdapterExternal } from './model-adapter-external.js'
export { modelAdaptersPlugin } from './model-adapters.js'
export type { InferenceDeps } from './provider.js'
export { createProvider, runInference } from './provider.js'
export type {
  ConformanceFixture,
  ConformanceReport,
  Protocol,
  Scenario,
} from './quality/conformance.js'
export {
  loadConformanceFixtures,
  matchTypes,
  runConformance,
  scenarioMatrix,
} from './quality/conformance.js'
export type {
  DeviationInput,
  DeviationReportRow,
  DeviationStat,
  RequestsByModel,
} from './quality/deviation.js'
export {
  aggregateDeviations,
  DEVIATION_STATS_SQL,
  deviationGate,
  REQUESTS_BY_MODEL_SQL,
  toDeviationRows,
} from './quality/deviation.js'
export { compareDeclaration, type DoctorReport, type Observation, runDoctor } from './quality/doctor.js'
export type { Registry } from './registry.js'
export { buildRegistry } from './registry.js'
export {
  type ClassifiedModelFailure,
  classifyModelFailure,
  fileRetryLedger,
  type ModelFailureClass,
  memoryRetryLedger,
  nextRetryDelay,
  RETRY_ATTEMPT_STALE_MS,
  type RetryAttemptLedger,
  type RetryAttemptRecord,
} from './retry.js'
export { buildStamp, renderPrefixedPrompt, type SentReport, toolSchemaHash } from './stamp.js'
export { estimateBilling, estimateCredits } from './usage.js'
