// How often Home's limit readings are renewed. The collector and the App tab both read these, so
// the age at which the screen calls a reading late can never drift from when it is re-read.

/** The collector re-reads an account once its reading is this old (src/pool/quota-collection.ts). */
export const quotaCollectInterval = 30 * 60_000;

/** The pool's sampler, which runs that collection, comes round this often (src/pool/reporting.ts). */
export const reportingCadence = 5 * 60_000;

/**
 * A reading this old is late: it fell due, the next sampler pass found it, and one more pass a
 * cooldown may skip has gone by too. Younger readings are simply the current ones.
 */
export const readingOverdueMs = quotaCollectInterval + 2 * reportingCadence;
