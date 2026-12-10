/** The service's only source of "now" (assignment 9.2): tests pass a fake clock and never wait for real time. */
export type Clock = { now(): Date }

export const systemClock: Clock = { now: () => new Date() }
