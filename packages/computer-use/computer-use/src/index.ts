// The shipped plugin bundles only main. Packaging and management use the same service sources.

export { validateDistribution } from './installer/index.js'
export { packagedNativeAction, runPackagedCommand } from './packaged.js'
export { createToolDefinition, main } from './plugin.js'
export { desktopHistoryRoute } from './runtime/history-view.js'
