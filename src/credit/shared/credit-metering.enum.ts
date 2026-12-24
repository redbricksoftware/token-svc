export enum CreditMeteringENUM {
  /** Never had plan terms, a trial or a grant: nothing to limit it by. */
  NONE = 'NONE',
  /** From the first terms, trial or grant on. Running out of credits stops the org. */
  METERED = 'METERED',
  /** An admin lifted the limit on purpose (see `credit_metering_changes`). Later grants and terms do not end it. */
  UNMETERED = 'UNMETERED',
}
