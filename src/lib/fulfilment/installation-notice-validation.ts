import { z } from "zod";

export const CUSTOMER_INSTALLATION_NOTICE_MIN_DAYS = 0;
export const CUSTOMER_INSTALLATION_NOTICE_MAX_DAYS = 365;

const noticeMessage =
  "Enter a whole number of calendar days from 0 to 365.";
const numericNoticeDays = z
  .number({ error: noticeMessage })
  .int(noticeMessage)
  .min(CUSTOMER_INSTALLATION_NOTICE_MIN_DAYS, noticeMessage)
  .max(CUSTOMER_INSTALLATION_NOTICE_MAX_DAYS, noticeMessage);

// HTML numeric inputs submit strings. Only an optional-whitespace string of
// digits is numeric input; blanks, signs, decimals and exponent notation all
// fail instead of being coerced into a valid-looking number.
const typedNoticeDays = z
  .string({ error: noticeMessage })
  .trim()
  .min(1, noticeMessage)
  .regex(/^\d+$/, noticeMessage)
  .transform((value) => Number(value))
  .pipe(numericNoticeDays);

export const customerInstallationNoticeDaysSchema = z.union(
  [numericNoticeDays, typedNoticeDays],
  { error: noticeMessage },
);

const versionMessage = "The installation booking settings version is not valid.";

export const installationBookingSettingsSchema = z.object({
  customerNoticeDays: customerInstallationNoticeDaysSchema,
  expectedVersion: z
    .number({ error: versionMessage })
    .int(versionMessage)
    .min(0, versionMessage)
    .max(1_000_000, versionMessage),
});

export type InstallationBookingSettingsInput = z.output<
  typeof installationBookingSettingsSchema
>;
export type InstallationBookingSettingsFormInput = z.input<
  typeof installationBookingSettingsSchema
>;
