/** Normalize API/DB date values to `YYYY-MM-DD` for `<input type="date">` and DTO validation. */
export function toDateInputValue(raw: string): string {
  if (!raw) return "";
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toISOString().slice(0, 10);
}

function toLocalDateInputValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function todayDateInputValue(): string {
  return toLocalDateInputValue(new Date());
}

export function oneMonthFromDateInputValue(value: string): string {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return value;
  const lastDay = new Date(year, month + 1, 0).getDate();
  const date = new Date(year, month, Math.min(day, lastDay));
  return toLocalDateInputValue(date);
}

export function clampStartDate(value: string): string {
  const today = todayDateInputValue();
  return value && value >= today ? value : today;
}
