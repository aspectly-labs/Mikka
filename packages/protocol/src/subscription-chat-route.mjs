// Fixed private service-binding route shared by the LiteLLM outbound bridge,
// private API ingress and public-edge internal-route denial. The host is not a
// public origin; only the exact path may cross the trusted service boundary.
export const subscriptionChatHost = 'subscription-chat.internal'
export const subscriptionChatPath = '/mikka/api/internal/subscription/chat'
export const subscriptionChatUrl = 'https://' + subscriptionChatHost + subscriptionChatPath
