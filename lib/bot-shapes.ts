/**
 * A bot's look is one of bot-avatars' eighteen bodies (libraries.dev/bots),
 * each with its own colour. The hosted UI draws it;
 * this file only names the bodies so the API can check what it stores.
 */
const BOT_SHAPES = [
  'clover', 'flower', 'triangle', 'square', 'blob', 'ghost', 'circle', 'drop', 'star',
  'droid', 'mech', 'alien', 'hexagon', 'cat', 'cloud', 'pill', 'pebble', 'puddle',
] as const
type BotShape = (typeof BOT_SHAPES)[number]
export const DEFAULT_BOT_SHAPE: BotShape = 'clover'

/**
 * The sixteen bloub shapes bots were made with before, as stored in
 * `bots.shape` (the column's default is still 'cercle').
 */
const LEGACY_BOT_SHAPES = {
  cercle: 'circle', galet: 'pebble', squircle: 'square', capsule: 'pill', triangle: 'triangle',
  hexagone: 'hexagon', nuage: 'cloud', goutte: 'drop', coeur: 'puddle', etoile: 'star',
  fleur: 'flower', chat: 'cat', champignon: 'droid', fantome: 'ghost', feuille: 'clover', ecran: 'mech',
} as const satisfies Record<string, BotShape>
type LegacyBotShape = keyof typeof LEGACY_BOT_SHAPES

/** What createBot and updateBot accept: the bodies, and the old ids older clients still send. */
export const ACCEPTED_BOT_SHAPES = [...BOT_SHAPES, ...(Object.keys(LEGACY_BOT_SHAPES) as LegacyBotShape[]).filter(id => !(BOT_SHAPES as readonly string[]).includes(id))] as [string, ...string[]]

/**
 * bloub's twelve colours, still stored in `bots.color` by older clients and
 * still accepted from them. They draw as the body's own colour.
 */
const BOT_COLORS = ['encre', 'brun', 'rouge', 'orange', 'ambre', 'vert', 'turquoise', 'bleu', 'violet', 'rose', 'gris', 'creme'] as const
type BotColor = (typeof BOT_COLORS)[number]
export const DEFAULT_BOT_COLOR: BotColor = 'encre'

interface BotLook {
  color?: BotLookColor | `#${string}`
  face?: 'mouth'
  hat?: BotHat
  glasses?: BotGlasses
  headphones?: boolean
  bowTie?: boolean
}

const BOT_LOOK_COLORS = {
  red: '#e74241', orange: '#f47327', amber: '#f09e38', green: '#36c15c', teal: '#27b5a2',
  sky: '#14a3e3', blue: '#437ef7', violet: '#8554f6', pink: '#e34798',
} as const
const HEX = /^#[0-9a-f]{6}$/
type BotLookColor = keyof typeof BOT_LOOK_COLORS
const BOT_HATS = ['beret', 'beanie', 'party', 'crown'] as const
type BotHat = (typeof BOT_HATS)[number]
const BOT_GLASSES = ['round', 'square', 'shades'] as const
type BotGlasses = (typeof BOT_GLASSES)[number]

const LOOK_PREFIX = 'look:'
const has = <T extends string>(options: readonly T[], value: string | undefined): value is T => (options as readonly string[]).includes(value ?? '')

function parseBotLook(stored: string | null | undefined): BotLook {
  if (!stored?.startsWith(LOOK_PREFIX)) return {}
  const look: BotLook = {}
  for (const part of stored.slice(LOOK_PREFIX.length).split(';')) {
    const [key, value] = part.split('=')
    if (key === 'c' && value && (Object.hasOwn(BOT_LOOK_COLORS, value) || HEX.test(value))) look.color = value as BotLook['color']
    else if (key === 'f' && value === 'm') look.face = 'mouth'
    else if (key === 'h' && has(BOT_HATS, value)) look.hat = value
    else if (key === 'g' && has(BOT_GLASSES, value)) look.glasses = value
    else if (key === 'p') look.headphones = true
    else if (key === 'b') look.bowTie = true
  }
  return look
}

function formatBotLook(look: BotLook): string {
  const parts = [
    look.color && `c=${look.color}`, look.face === 'mouth' && 'f=m', look.hat && `h=${look.hat}`,
    look.glasses && `g=${look.glasses}`, look.headphones && 'p', look.bowTie && 'b',
  ].filter(Boolean)
  return parts.length ? LOOK_PREFIX + parts.join(';') : DEFAULT_BOT_COLOR
}

/** Whether createBot and updateBot store this `color`: an old bloub colour, or a look that reads back as written. */
export function isStoredBotColor(value: string) {
  return has(BOT_COLORS, value) || (value.startsWith(LOOK_PREFIX) && formatBotLook(parseBotLook(value)) === value)
}

/** The longest bot name, in characters (createBot and updateBot). */
export const BOT_NAME_MAX = 60
