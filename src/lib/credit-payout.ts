/**
 * A credit we owed a customer, paid to them in money (see payCustomerCredit).
 * The reference starts the ledger line and the money-out line alike. Kept
 * apart from the database so the account summary can be checked on its own.
 */
export const CREDIT_PAYOUT_PREFIX = "CPO-"
export const CREDIT_PAYOUT_NOTE = "Credit paid out to "
export const creditPayoutNote = (name: string) => `${CREDIT_PAYOUT_NOTE}${name}`
