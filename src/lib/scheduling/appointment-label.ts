import type { Session } from "./rules";

const singaporeTime = new Intl.DateTimeFormat("en-SG", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "Asia/Singapore",
});

export function arrivalWindow(session: Session): string {
  return session === "am" ? "10:30–11:30 am" : "2–3 pm";
}

export function appointmentClockTime(time: string): string {
  return singaporeTime.format(new Date(`2000-01-01T${time}:00+08:00`)).toLowerCase();
}
