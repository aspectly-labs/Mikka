// dev:local owns a disposable loopback environment. Inherited object-storage
// configuration would silently move artifacts/captures into a real bucket.
export const INHERITED_OBJECT_STORAGE_ENV = [
  'S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_REGION',
  'S3_PUBLIC_DOMAIN', 'S3_ENABLE_PATH_STYLE', 'S3_SET_ACL', 'S3_TASK_WORKSPACES_BUCKET',
  'ASSET_S3_ACCESS_KEY_ID', 'ASSET_S3_SECRET_ACCESS_KEY',
  'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ARTIFACTS_BUCKET',
  'R2_TASK_WORKSPACES_ACCESS_KEY_ID', 'R2_TASK_WORKSPACES_SECRET_ACCESS_KEY', 'R2_TASK_WORKSPACES_BUCKET',
]

export function stripInheritedObjectStorage(env) {
  const copy = { ...env }
  for (const key of INHERITED_OBJECT_STORAGE_ENV) delete copy[key]
  return copy
}
