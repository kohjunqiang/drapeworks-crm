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

function integerSetting(message: string, minimum: number, maximum: number) {
  const numeric = z
    .number({ error: message })
    .int(message)
    .min(minimum, message)
    .max(maximum, message);
  const typed = z
    .string({ error: message })
    .trim()
    .min(1, message)
    .regex(/^\d+$/, message)
    .transform((value) => Number(value))
    .pipe(numeric);
  return z.union([numeric, typed], { error: message });
}

function durationSetting(label: string) {
  const message = `Enter ${label} as a multiple of 15 minutes from 15 to 480.`;
  const numeric = z
    .number({ error: message })
    .int(message)
    .min(15, message)
    .max(480, message)
    .multipleOf(15, message);
  const typed = z
    .string({ error: message })
    .trim()
    .min(1, message)
    .regex(/^\d+$/, message)
    .transform((value) => Number(value))
    .pipe(numeric);
  return z.union([numeric, typed], { error: message });
}

export const schedulingLimitsSchema = z
  .strictObject({
    shippingDays: integerSetting("Enter shipping days as a whole number from 0 to 90.", 0, 90),
    windowDays: integerSetting("Enter the booking window as a whole number from 2 to 60 days.", 2, 60),
    afternoonMaxMinutes: integerSetting("Enter the afternoon limit as a whole number from 1 to 480 minutes.", 1, 480),
    bufferMinutes: integerSetting("Enter the travel and lunch buffer as a whole number from 0 to 240 minutes.", 0, 240),
    minimumDates: integerSetting("Enter minimum dates as a whole number from 2 to 14.", 2, 14),
    blindMinutes: durationSetting("the blind rate"),
    singleMinutes: durationSetting("the single-curtain rate"),
    doubleMinutes: durationSetting("the double-curtain rate"),
    meshMinutes: durationSetting("the mesh panel rate"),
    trackOnlyMinutes: durationSetting("the track-only rate"),
    expectedVersion: z
      .number({ error: versionMessage })
      .int(versionMessage)
      .min(0, versionMessage)
      .max(1_000_000, versionMessage),
  })
  .refine((values) => values.minimumDates <= values.windowDays, {
    message: "Minimum dates cannot exceed the booking window.",
    path: ["minimumDates"],
  })
  .refine(({ minimumDates, windowDays }) => {
    const maximumWeekdays = Math.floor(windowDays / 7) * 5 + Math.min(windowDays % 7, 5);
    return minimumDates <= maximumWeekdays;
  }, {
    message: "Minimum dates cannot exceed the weekdays in the booking window.",
    path: ["minimumDates"],
  });

export type SchedulingLimitsInput = z.output<typeof schedulingLimitsSchema>;
export type SchedulingLimitsFormInput = z.input<typeof schedulingLimitsSchema>;
