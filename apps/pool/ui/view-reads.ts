/**
 * How the pool view follows changes. Its accounts, providers, ownership and Home readings change
 * only through these topics. A reading's collection writes on every attempt, so readings settle:
 * the view shows a read whose readings moved meanwhile and catches up once they pause, instead of
 * reading Home until they stop. Access and membership changes still read at once.
 */
export const viewReads = {
  topics: ["accounts", "apps", "membership", "session", "pool-readings"],
  settle: ["pool-readings"],
} as const;
