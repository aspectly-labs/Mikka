import { defineDynamic } from 'eve/tools'
import agent from 'eve/tools/agent'
import { turnRequest } from '../../../../lib/eve/runtime'

/** Native eve delegation keeps the active model and its provider connection. */
export default defineDynamic(() => turnRequest.get().planMode ? null : agent)
