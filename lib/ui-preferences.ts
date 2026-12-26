/** Allowed values for stored display and keyboard preferences. */
export const RAIL_PAGE_IDS = ['chats', 'pulls', 'automations', 'suggestions', 'board', 'plugins', 'artifacts'] as const
export const RUN_KEY_ACTIONS = ['steer', 'interrupt', 'queue'] as const
export const SIDEBAR_LAYOUTS = ['hybrid', 'columns'] as const
export const COLOR_SCHEMES = ['light', 'dark', 'system'] as const
export const CODE_SIZES = ['default', 'small', 'large'] as const
export const CHAT_FONTS = ['default', 'sans', 'system', 'readable'] as const
export const DIFF_VIEWS = ['unified', 'split'] as const
export const DIFF_COLORS = ['redGreen', 'blue'] as const
export const HIDDEN_FILES = ['generated', 'none', 'all'] as const
export const BACKGROUND_EFFECTS = ['none', 'colorful'] as const
export const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/
export const UI_THEME_IDS = [
  'mikka', 'sakura', 'oled', 'softPurple', 'terminal', 'deepSea', 'forest',
  'warm', 'codeCyan', 'contrast', 'slate', 'lilac', 'bright', 'midnight',
] as const
