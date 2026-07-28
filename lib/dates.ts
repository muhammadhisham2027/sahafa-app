import { formatDistanceToNow } from "date-fns";

/** Safe "x ago" formatting — date-fns throws RangeError on invalid dates. */
export function timeAgo(dateString: string): string {
  const d = new Date(dateString);
  if (isNaN(d.getTime())) return "";
  return formatDistanceToNow(d, { addSuffix: true });
}
