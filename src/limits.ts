import type { AllLimits, Config } from './types.ts'

// How a crew works until the owner says otherwise. See "Настройки" in docs/FACTORY.md.

export const USUAL: AllLimits = {
  review: 'lead', fixes: 2, steps: 5, parallel: 3, messages: 5, redChecks: 4, legs: 30, checkMinutes: 20, tokens: 0, money: 0, choice: 'off', freeFirst: false, freeTrains: false, tell: { done: true, waiting: true },
}
export const USUAL_RESERVE = 2
export const USUAL_KEEP_DAYS = 30
const DAY = 24 * 60 * 60 * 1000
/** Tokens. In less an agent has no room for its own instructions and a project. */
export const SMALLEST_CONTEXT = 64_000

export const RANGE = {
  fixes: [0, 5], steps: [1, 8], parallel: [1, 8], messages: [0, 20], redChecks: [1, 10], legs: [5, 100], checkMinutes: [1, 120], tokens: [0.1, 50], money: [0.1, 1000],
  reserve: [0, 50], maxParallel: [1, 10], idleMinutes: [3, 120], keepDays: [1, 3650],
} satisfies Record<string, [min: number, max: number]>

/** How many days past tasks and their journals are kept. */
export function keepDaysOf(config: Config): number {
  return config.keepDays ?? USUAL_KEEP_DAYS
}

/** The moment before which history is old. */
export function keepBefore(keepDays: number, now = Date.now()): number {
  return now - keepDays * DAY
}

// Of a source of tasks.
export const SOURCE_RANGE = { every: [1, 1440], perDay: [1, 100] } satisfies Record<string, [min: number, max: number]>
export const USUAL_PER_DAY = 3

/** What the crew says about itself, else what is said for all, else the usual. */
export function limitsOf(config: Config, crew?: string): AllLimits {
  const { limits: common } = config
  const own = crew !== undefined && Object.hasOwn(config.crews, crew) ? config.crews[crew].limits : undefined
  return {
    ...USUAL, legs: Math.min(USUAL.legs, config.maxLegs), ...common, ...own,
    tell: { ...USUAL.tell, ...common?.tell, ...own?.tell },
  }
}
