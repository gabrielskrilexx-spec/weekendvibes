export const EVENT_TIME_ZONE = "America/Sao_Paulo";

const dateFormatter = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: EVENT_TIME_ZONE,
});

const timeFormatter = new Intl.DateTimeFormat("pt-BR", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: EVENT_TIME_ZONE,
});

const weekdayFormatter = new Intl.DateTimeFormat("pt-BR", {
  weekday: "long",
  timeZone: EVENT_TIME_ZONE,
});

function asDate(value: string | Date | number) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function formatEventDate(value: string | Date | number) {
  const date = asDate(value);
  return date ? dateFormatter.format(date) : "";
}

export function formatEventTime(value: string | Date | number) {
  const date = asDate(value);
  return date ? timeFormatter.format(date) : "";
}

export function formatEventDateTime(value: string | Date | number) {
  const date = asDate(value);
  return date ? `${dateFormatter.format(date)} às ${timeFormatter.format(date)}` : "";
}

export function formatEventWeekday(value: string | Date | number) {
  const date = asDate(value);
  return date ? weekdayFormatter.format(date) : "";
}

export function saoPauloDateKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: EVENT_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function addSaoPauloDays(dateKey: string, daysToAdd: number) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + daysToAdd, 12));
  return date.toISOString().slice(0, 10);
}

export function saoPauloWeekday(dateKey: string) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12)).getUTCDay();
}

export function nextDateForWeekday(dateKey: string, weekday: number) {
  const current = saoPauloWeekday(dateKey);
  return addSaoPauloDays(dateKey, (weekday - current + 7) % 7);
}

export function formatSocialEventShareDescription(value: string | Date | number, venue: string, city: string) {
  const date = asDate(value);
  if (!date) return "Confira detalhes e ingressos no WeekendVibes.";
  const parts = new Intl.DateTimeFormat("pt-BR", {
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: EVENT_TIME_ZONE,
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? "";
  const weekday = get("weekday");
  const capitalizedWeekday = weekday ? `${weekday[0].toLocaleUpperCase("pt-BR")}${weekday.slice(1)}` : "";
  const time = get("minute") === "00" ? `${get("hour")}h` : `${get("hour")}h${get("minute")}`;
  return `${capitalizedWeekday}, ${get("day")}/${get("month")} às ${time} • ${venue} (${city}) • Confira detalhes e ingressos no WeekendVibes.`;
}
