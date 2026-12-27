// A single-part R2 object's version survives server-side CopyObject. Legacy
// attachment keys use a content SHA-256 and have no version suffix.
export function chatAttachmentStorageEtag(key: string | null) {
  const version = key?.match(/\/etag-([a-f0-9]{32})$/)?.[1]
  return version ? `"${version}"` : undefined
}
