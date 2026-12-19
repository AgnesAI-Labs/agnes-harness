import type {
  PluginEventLogPort,
  PluginHooksPort,
  PluginProjectionsPort,
  PluginResourcesPort,
  PluginServicesPort,
  PluginSlotsPort,
  ToolRegistrationPort,
} from '@agnes/extension-api'

declare module '@agnes/cordis' {
  interface Context {
    /** Registration and cleanup belong to the calling plugin fiber. */
    tools: ToolRegistrationPort
    hooks: PluginHooksPort
    projections: PluginProjectionsPort
    services: PluginServicesPort
    slots: PluginSlotsPort
    resources: PluginResourcesPort
    eventLog: PluginEventLogPort
    /** Inbound HTTP routes served by the harness process. */
    webServer: import('@agnes/extension-api').WebServerPort
    /** Identity, trust tier, logger, abort signal and platform facts of the calling plugin. */
    sessionWork: import('@agnes/extension-api').PluginSessionWorkPort
    profileRuntime: import('@agnes/extension-api').PluginProfileRuntimePort
    self: import('@agnes/extension-api').ExtensionContext
  }
}
