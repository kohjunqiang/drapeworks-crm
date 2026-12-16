import { addDays, type SgDate } from "@/lib/leads/sg-date";

export function earliestCustomerInstallationNoticeDate(today: SgDate, noticeDays: number): SgDate {
  return addDays(today, noticeDays + 1);
}
