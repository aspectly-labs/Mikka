-- target: MIKKA_DATABASE_URL
-- Removing a funding source or a device must leave the Bot visibly blocked.
-- These references contain opaque ids and model ids only. Each use checks
-- live owner/workspace access. Account and workspace deletion still remove
-- the choices through the owner FKs and workspace-keyed deletion.
ALTER TABLE bot_model_choices
  DROP CONSTRAINT IF EXISTS "bot_model_choices_bindingId_fkey",
  DROP CONSTRAINT IF EXISTS "bot_model_choices_apiKeyId_fkey";
ALTER TABLE bot_device_models
  DROP CONSTRAINT IF EXISTS bot_device_models_device_id_fkey;
