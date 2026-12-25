/** Today's date in India as YYYY-MM-DD, whatever time zone the server runs in. */
export const todayInIndia = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
