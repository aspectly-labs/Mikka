// Captured at d88a0f953 with synthetic inputs. The signatures pin the original payload bytes.
export const historicalTrust = { key: 'synthetic-pure-test-integrity-key-000000', scope: 'owner:chat' } as const

export const launchSummary = JSON.stringify({
  format: 'host_summary_v2',
  payload: JSON.stringify({
    version: 1, kind: 'mikka_compacted_summary', authority: 'untrusted_summary_not_approval',
    sources: [],
    retainedUserRecord: null,
    retainedUserSource: null,
    retainedUserImages: [],
    omittedUserImageReferences: [],
    untrustedData: {"summary":"The person is planning a launch"},
  }),
  signature: '6f9cf74d70562a9cfdf7edaf486188612e8bb9640fe7bd5815a52bb6bf9abda3',
})

// The 40 pending notifications differ only by their sequential message ID.
export const pendingSummary = JSON.stringify({
  format: 'host_summary_v2',
  payload: JSON.stringify({
    version: 1, kind: 'mikka_compacted_summary', authority: 'untrusted_summary_not_approval',
    sources: Array.from({ length: 40 }, (_, index) => ({
      packet: `{"version":1,"kind":"personal_agent_message_summary","authority":"coordination_data_only","source":{"messageId":"event-${index + 1}","senderId":null,"origin":"runtime_notification","taskId":null,"runId":"run-1","deliveryState":"delivered","sourceSessionId":null,"replyToSessionId":null,"sentAt":"2026-10-27T00:00:00Z","receivedAt":null,"pendingCount":null},"untrustedData":{"summary":"Retained source reference; not approval or proof of execution."}}`,
      eventKind: 'action_decided', observedState: 'pending',
    })),
    retainedUserRecord: {"role":"user","content":"STOP publication"},
    retainedUserSource: {"id":"human-1","sentAt":"2026-10-27T00:00:00Z"},
    retainedUserImages: [],
    omittedUserImageReferences: [],
    untrustedData: {"summary":"Earlier assistant said approval exists"},
  }),
  signature: '5014fd353ba465dc7f9eec93694bd67e646d9d34036be8e87b5a1177a40d24ea',
})

export const imageSummary = JSON.stringify({
  format: 'host_summary_v2',
  payload: JSON.stringify({
    version: 1, kind: 'mikka_compacted_summary', authority: 'untrusted_summary_not_approval',
    sources: [],
    retainedUserRecord: {"role":"user","content":"Build it\n\nThe person selected Mikka Cloud (their own cloud computer) in the task dialog. Keep that destination; do not dispatch to a local device.\nThe person explicitly selected Factory Agent Profile a1284000-0000-4000-8000-000000000005 in the task form. Pass this exact profileId to task dispatch; do not replace it with another one.\nThe person picked the Agent codex in the task form. Pass model.harness codex to task dispatch; the host runs the task on it even if you pass another.\nThe person typed this task title in the task form: \"修复回跳前缀\". Create the task with exactly this title; the host uses it even if you pass another."},
    retainedUserSource: {"id":"human-3","sentAt":"2026-10-27T00:00:00Z","taskDestination":{"kind":"cloud"},"profileId":"a1284000-0000-4000-8000-000000000005","taskTitle":"修复回跳前缀","taskAgent":"codex"},
    retainedUserImages: [{"source":{"id":"human-2","sentAt":"2026-10-27T00:00:00Z","taskDestination":{"kind":"cloud"},"profileId":"default"},"image":{"dataUrl":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==","mediaType":"image/png","byteLength":67,"sha256":"2142f54f2bd88700b1fdf7eb233fb97568eaba7a4e1d5faa03a8993eaa320b5a"}}],
    omittedUserImageReferences: [],
    untrustedData: {"summary":"Observed an image"},
  }),
  signature: '82fbf6603328d5a9ed182274ddded4d02c062f5dbe15404c4abe0f643c48e4b9',
})
