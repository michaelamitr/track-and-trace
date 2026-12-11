/** The service's only source of "now" (assignment 9.2): tests pass a fake clock. */
export type Clock = { now(): Date }

export const systemClock: Clock = { now: () => new Date() }
