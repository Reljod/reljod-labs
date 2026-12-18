const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** "18 Dec" from a date or a timestamp, in the date it names (no time zone shift). */
export function shortDate(value: string) {
  const [, m, d] = value.slice(0, 10).split("-").map(Number);
  return m && d ? `${d} ${MONTHS[m - 1]}` : "";
}

/** "14:05" for today, "18 Dec" before. */
export function when(at: string, now = new Date()) {
  const date = new Date(at);
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : `${date.getDate()} ${MONTHS[date.getMonth()]}`;
}
