export const fusionXPayloadDirectory: string
export const fusionXSourceDirectory: string
export const FUSION_X_RESOURCE_FOLDERS: readonly string[]
/** Write `index.mjs` and the resource folders into the payload directory; host-provided modules stay external. */
export function buildFusionXPayload(directory?: string): Promise<void>
