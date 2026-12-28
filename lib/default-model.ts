import 'server-only'
import { defaultModelConfigured } from './default-model-config'

export const defaultModelAvailable = (_ownerId?: string) => defaultModelConfigured()
