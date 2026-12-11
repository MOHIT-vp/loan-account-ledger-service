/** Dates and times are shown in India Standard Time, the business time zone of the ledger service. */
const DATE_TIME = new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
const DATE = new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

export const formatDateTime = (iso: string | Date) => DATE_TIME.format(new Date(iso));
export const formatDate = (iso: string | Date) => DATE.format(new Date(iso));
