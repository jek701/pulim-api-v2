import { planSettingsSchema, planContextSchema } from '../plans/schemas';
import { languageSchema, timezoneSchema, pushSettingsPatchSchema } from '../push/schemas';
import { z } from 'zod';
import { CURRENCIES } from './types';
import { clientIdSchema } from './clientId';
import { DAY_KEY_PATTERN, MAX_SKIPPED_DAYS } from './plannedPaid';
import { isRepaymentDayKey } from './repayments';
import {
  DEFAULT_CATEGORIES,
  ONBOARDING_ICON_MAX,
  ONBOARDING_MAX_CUSTOM_CATEGORIES,
  ONBOARDING_NAME_MAX,
} from './defaultCategories';

// --- Primitives ---
export const currencySchema = z.enum(CURRENCIES as [string, ...string[]]);
const positive = z.number().finite();
const dayKeySchema = z.string().regex(DAY_KEY_PATTERN);
const dayOfMonth = z.number().int().min(1).max(31);
/** `transactionId`: optional offline client id of the transaction an operation endpoint creates. */
const opTransactionId = {
  transactionId: clientIdSchema.optional(),
  /** Operation time of the offline client (epoch ms); the server clamps it or ignores it. */
  date: z.number().finite().optional(),
};
/**
 * Optional client-generated document id, accepted ONLY by personal create endpoints
 * (offline sync, docs/offline-sync.md section 1). Update (PATCH) and household schemas
 * derived from a create schema must `.omit({ id: true })`.
 */
const clientId = { id: clientIdSchema.optional() };

// --- Auth ---
export const telegramAuthSchema = z.object({
  telegramInitData: z.string().min(1),
  chatId: z.union([z.string(), z.number()]).transform(String),
  language: z.enum(['uz', 'ru', 'en']).optional(),
  firebaseIdToken: z.string().min(1).optional(),
});
export type TelegramAuthBody = z.infer<typeof telegramAuthSchema>;

/** Native-app login through the bot deep link (`/auth/telegram/login-request`). */
export const telegramLoginRequestSchema = z
  .object({ language: z.enum(['uz', 'ru', 'en']).optional() })
  .default({});
export const telegramLoginParamsSchema = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export const telegramLoginExchangeSchema = z.object({
  deviceSecret: z.string().min(1).max(128),
});

/** Phone sign-in over the Eskiz SMS gateway. */
const phoneNumberSchema = z.string().min(9).max(20);
const phonePurposeSchema = z.enum(['signin', 'link']).default('signin');

export const phoneSendCodeSchema = z.object({
  phone: phoneNumberSchema,
  purpose: phonePurposeSchema,
  language: z.enum(['uz', 'ru', 'en']).optional(),
  firebaseIdToken: z.string().min(1).optional(),
});
export type PhoneSendCodeBody = z.infer<typeof phoneSendCodeSchema>;

export const phoneVerifyCodeSchema = z.object({
  phone: phoneNumberSchema,
  code: z.string().regex(/^\d{6}$/, 'The code is 6 digits.'),
  purpose: phonePurposeSchema,
  firebaseIdToken: z.string().min(1).optional(),
});
export type PhoneVerifyCodeBody = z.infer<typeof phoneVerifyCodeSchema>;

// --- Profile ---
const salarySourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  day: dayOfMonth,
  amount: z.number().optional(),
});

const familyMemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  birthday: z.string(),
  relation: z.enum(['spouse', 'child', 'parent', 'sibling', 'other']),
});

const homeWidgetSchema = z.object({
  id: z.enum(['balance', 'askAi', 'budget', 'forecast', 'exchangeRates', 'recent']),
  enabled: z.boolean(),
});

// Only user-editable fields. isPremium / subscription / usage / auth metadata are
// intentionally absent so a client can never grant itself Premium.
export const profilePatchSchema = z
  .object({
    name: z.string().optional(),
    birthday: z.string().optional(),
    salarySources: z.array(salarySourceSchema).optional(),
    familyMembers: z.array(familyMemberSchema).optional(),
    financialGoals: z.array(z.string()).optional(),
    onboardingComplete: z.boolean().optional(),
    homeWidgets: z.array(homeWidgetSchema).optional(),
    telegramLinkPromptDismissed: z.boolean().optional(),
    language: languageSchema.optional(),
    timezone: timezoneSchema.optional(),
    telegramQuickEntryEnabled: z.boolean().optional(),
    notificationsPromptDismissed: z.boolean().optional(),
  })
  .strip();

export const notificationSettingsPatchSchema = pushSettingsPatchSchema;

export const homeWidgetsSchema = z.object({ homeWidgets: z.array(homeWidgetSchema) });

// --- Profile bootstrap: optional onboarding category selection ---
const onboardingType = z.enum(['income', 'expense']);
const onboardingName = z.string().trim().min(1).max(ONBOARDING_NAME_MAX);
const onboardingDefaultSchema = z
  .object({ type: onboardingType, name: onboardingName })
  .refine((c) => DEFAULT_CATEGORIES.some((d) => d.type === c.type && d.name === c.name), {
    message: 'Unknown default category.',
  });
const onboardingCustomSchema = z.object({
  type: onboardingType,
  name: onboardingName,
  // Icons are emoji (the defaults are); there is no server-side icon list, so only bound it.
  icon: z.string().trim().min(1).max(ONBOARDING_ICON_MAX),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'Use a #RRGGBB color.')
    .optional(),
});
export const onboardingCategoriesSchema = z
  .object({
    defaults: z.array(onboardingDefaultSchema).max(DEFAULT_CATEGORIES.length * 2),
    custom: z.array(onboardingCustomSchema).max(ONBOARDING_MAX_CUSTOM_CATEGORIES),
  })
  .refine((c) => [...c.defaults, ...c.custom].some((category) => category.type === 'expense'), {
    message: 'Select at least one expense category.',
  });
/**
 * `POST /v1/profile/bootstrap` body. Everything is optional (an empty/absent body keeps the
 * legacy "seed all defaults" behavior); unknown keys are ignored.
 */
export const bootstrapSchema = z.preprocess(
  (value) => value ?? {},
  z.object({ categories: onboardingCategoriesSchema.optional() }),
);

// --- Settings ---
export const settingsPatchSchema = z
  .object({
    planSettings: planSettingsSchema.optional(),
    cardOrder: z.array(z.string()).optional(),
    plannedExpenseVisibility: z.enum(['hidden', '7d', '14d', 'this_month', 'next_month']).optional(),
  })
  .strip();

// --- Categories ---
export const categoryCreateSchema = z.object({
  name: z.string().min(1),
  icon: z.string(),
  color: z.string(),
  type: z.enum(['income', 'expense', 'both']),
  ...clientId,
});

/** Editable fields only: `type` (drives statistics) is immutable. */
export const categoryUpdateSchema = z
  .object({
    name: z.string().min(1).optional(),
    icon: z.string().optional(),
    color: z.string().optional(),
  })
  .strip();
export const subcategoryUpdateSchema = z.object({ name: z.string().min(1).optional() }).strip();
export const subcategoryCreateSchema = z.object({
  name: z.string().min(1),
  categoryId: z.string().min(1),
  ...clientId,
});

// --- Cards ---
export const cardCreateSchema = z.object({
  cardType: z.enum(['credit', 'debit', 'cash']),
  name: z.string().min(1),
  bank: z.string(),
  currency: currencySchema,
  balance: positive,
  includeInTotalBalance: z.boolean().optional(),
  limit: positive.optional(),
  dueDay: dayOfMonth.optional(),
  /** Palette key for the card's gradient in the UI (e.g. 'violet'); unset = auto by bank. */
  color: z.string().regex(/^[a-z]{2,16}$/).optional(),
  ...clientId,
});
export const cardUpdateSchema = cardCreateSchema.omit({ id: true }).partial();
/** Household cards are created by the server only (no client ids). */
export const householdCardCreateSchema = cardCreateSchema.omit({ id: true });

// --- Household budget ---
export const householdCreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  currency: currencySchema.default('UZS'),
});

export const householdUpdateSchema = householdCreateSchema.pick({ name: true }).partial();

/** Verified server-side: prepared Telegram buttons/messages are bound to this Mini App user. */
export const householdTelegramSchema = z.object({
  telegramInitData: z.string().min(1),
});

export const householdCardAccessSchema = z.object({
  enabled: z.boolean(),
  showBalance: z.boolean().default(false),
});

// --- Budgets ---
export const budgetSetSchema = z.object({
  amount: positive,
  currency: currencySchema,
});

// --- Savings goals ---
const colorKey = z.string().regex(/^[a-z]{2,16}$/);

export const savingsGoalCreateSchema = z.object({
  name: z.string().min(1),
  icon: z.string(),
  targetAmount: positive,
  currency: currencySchema,
  deadline: z.number(),
  /** Palette key for the goal's gradient in the UI; unset = auto by name. */
  color: colorKey.optional(),
  ...clientId,
});
/** savedAmount and currency are deliberately absent: they only move via contributions. */
export const savingsGoalUpdateSchema = savingsGoalCreateSchema
  .pick({ name: true, icon: true, deadline: true, color: true })
  .extend({ targetAmount: z.number().finite().positive() })
  .partial();
export const householdGoalCreateSchema = savingsGoalCreateSchema.omit({ id: true }).extend({
  targetAmount: z.number().finite().positive(),
});
export const householdGoalContributionSchema = z.object({
  amount: z.number().finite().positive(),
  accountId: z.string().min(1),
});

// --- Subscriptions ---
export const subscriptionCreateSchema = z.object({
  name: z.string().min(1),
  icon: z.string(),
  amount: positive,
  currency: currencySchema,
  cycle: z.enum(['weekly', 'monthly', 'yearly']),
  nextBillingDate: z.number(),
  categoryId: z.string().optional(),
  note: z.string().optional(),
  isActive: z.boolean().default(true),
  ...clientId,
});
export const subscriptionUpdateSchema = subscriptionCreateSchema.omit({ id: true }).partial();

// --- Planned expenses ---
export const plannedExpenseCreateSchema = z.object({
  name: z.string().min(1),
  amount: positive,
  currency: currencySchema,
  categoryId: z.string().optional(),
  icon: z.string(),
  recurrence: z.enum(['once', 'daily', 'monthly', 'weekly', 'weekends', 'weekdays', 'yearly', 'custom']),
  dayOfMonth: dayOfMonth.optional(),
  dayOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
  date: z.number().optional(),
  customInterval: z.number().int().positive().optional(),
  customUnit: z.enum(['day', 'week', 'month', 'year']).optional(),
  endDate: z.number().optional(),
  kind: z.enum(['income', 'expense']).optional(),
  /** Default account for "Mark paid". '' or null = "no default" (clients send '' to clear on PATCH). */
  accountId: z
    .union([z.string().min(1), z.literal(''), z.null()])
    .transform((v) => v ?? '')
    .optional(),
  /** Skipped occurrence days (local calendar). `paid` and `linkedDays` are server-managed (settle / link) and never accepted (zod strips them). */
  skipped: z.array(dayKeySchema).max(MAX_SKIPPED_DAYS).optional(),
  ...clientId,
});
export const plannedExpenseUpdateSchema = plannedExpenseCreateSchema.omit({ id: true }).partial();

export const plannedExpenseSettleSchema = z.object({
  day: dayKeySchema,
  accountId: z.string().min(1).optional(),
  categoryId: z.string().min(1).optional(),
  amount: z.number().finite().positive().optional(),
  ...opTransactionId,
});

export const plannedExpenseLinkSchema = z.object({
  day: dayKeySchema,
  transactionId: z.string().min(1).max(128),
});

export const plannedExpenseUnlinkSchema = z.object({
  day: dayKeySchema,
  transactionId: z.string().min(1).max(128),
});

// --- Transactions (atomic) ---
/**
 * Optional provenance of a voice/receipt draft. Deliberately lenient: a malformed field is
 * dropped and unknown keys (e.g. anything buyer-related) are stripped, so capture metadata can
 * never make a user's money write fail. An unusable `kind` drops the whole object.
 */
export const captureMetadataSchema = z.object({
  kind: z.enum(['voice', 'receipt_soliq', 'receipt_photo']),
  receiptKey: z.string().regex(/^[a-f0-9]{64}$/).optional().catch(undefined),
  merchantTin: z.string().regex(/^(?:\d{9}|\d{14})$/).optional().catch(undefined),
  suggestedCategoryId: z.string().min(1).max(2048).optional().catch(undefined),
  draftId: z.string().min(1).max(128).optional().catch(undefined),
}).transform((capture) => Object.fromEntries(
  Object.entries(capture).filter(([, value]) => value !== undefined),
) as typeof capture);
export const transactionCreateSchema = z.object({
  amount: positive,
  currency: currencySchema,
  type: z.enum(['income', 'expense']),
  categoryId: z.string().min(1),
  subcategoryId: z.string().optional(),
  cardId: z.string().optional(),
  comment: z.string().optional(),
  baseAmount: z.number().optional(),
  fxRate: z.number().optional(),
  fxRateSource: z.enum(['NBU', 'manual']).optional(),
  date: z.number(),
  /** Preserve historical guest subscription payments without advancing the subscription again. */
  source: z.enum(['subscription']).optional(),
  sourceLabel: z.string().max(500).optional(),
  capture: captureMetadataSchema.optional().catch(undefined),
  ...clientId,
});
export const transactionUpdateSchema = transactionCreateSchema
  .omit({ id: true, source: true, sourceLabel: true, capture: true })
  .partial();
/** Household transactions are created by the server only (no client ids or imported origins). */
export const householdTransactionCreateSchema = transactionCreateSchema.omit({
  id: true,
  source: true,
  sourceLabel: true,
  capture: true,
});

export const transferSchema = z.object({
  fromCardId: z.string().min(1),
  toCardId: z.string().min(1),
  amount: positive,
  toAmount: positive.optional(),
  // Optional FX snapshot (computed client-side from public NBU rates).
  baseAmount: z.number().optional(),
  fxRate: z.number().optional(),
  fxRateSource: z.enum(['NBU', 'manual']).optional(),
  ...clientId,
  /** Operation time of the offline client (epoch ms); clamped by the server. */
  date: z.number().finite().optional(),
});

/** Full editable shape for an existing transfer. Financial fields are required so
 * the service can rebuild both legs from one authoritative payload. */
export const transferUpdateSchema = transferSchema.omit({ id: true }).extend({
  date: z.number(),
  comment: z.string().trim().max(500).optional(),
});

export const returnSchema = z.object({
  returnAmount: positive,
  accountId: z.string().optional(),
  date: z.number().optional(),
  /** Free-text note, e.g. who refunded the money. */
  comment: z.string().trim().max(500).optional(),
  /** Client id of the new refund transaction (not of the original). */
  ...clientId,
});

export const returnUpdateSchema = returnSchema.omit({ id: true }).extend({
  date: z.number(),
});

export const refillSchema = z.object({
  creditCardId: z.string().min(1),
  sourceCardId: z.string().min(1),
  amount: positive,
  /** Client id of the created transfer transaction. */
  ...clientId,
  /** Operation time of the offline client (epoch ms); clamped by the server. */
  date: z.number().finite().optional(),
});

// --- Debts (atomic) ---
const commissionSchema = z.object({ type: z.enum(['percent', 'fixed']), value: z.number() });
export const debtCreateSchema = z.object({
  ...opTransactionId,
  direction: z.enum(['i_owe', 'owe_me']),
  person: z.string().min(1),
  amount: positive,
  currency: currencySchema,
  commission: commissionSchema.optional(),
  dueDate: z.number().optional(),
  comment: z.string().optional(),
  accountId: z.string().optional(),
  ...clientId,
});
export const debtUpdateSchema = z
  .object({
    isPaid: z.boolean().optional(),
    person: z.string().optional(),
    comment: z.string().optional(),
    /** null removes the due date. */
    dueDate: z.number().nullable().optional(),
  })
  .strip();
export const payDebtSchema = z.object({ amount: positive, accountId: z.string().optional(), ...opTransactionId });

// --- Repayment schedules (ledger settlement) ---
const repaymentDayKeySchema = z.string().refine(isRepaymentDayKey, 'Invalid calendar day.');
const repaymentScheduleIdSchema = z.string().uuid();
const repaymentResourceIdSchema = z.string().min(1).max(128);
const repaymentAmountSchema = z.number().finite().positive().refine(
  (amount) => Math.round(amount * 100) / 100 === amount,
  'Use at most two decimal places.',
);

export const repaymentTargetParamsSchema = z.object({
  targetType: z.enum(['debt', 'credit']),
  targetId: repaymentResourceIdSchema,
});
export const repaymentScheduleSchema = z.object({
  id: repaymentScheduleIdSchema,
  expectedScheduleId: repaymentScheduleIdSchema.nullable(),
  startDay: repaymentDayKeySchema,
  cadence: z.enum(['once', 'weekly', 'biweekly', 'monthly']),
  amount: repaymentAmountSchema.nullable(),
  currency: currencySchema,
}).refine(
  (schedule) => schedule.cadence === 'once' || schedule.amount !== null,
  { path: ['amount'], message: 'Repeating repayments need a fixed amount.' },
);
export const repaymentScheduleDeleteSchema = z.object({ scheduleId: repaymentScheduleIdSchema });
const repaymentOccurrenceSchema = repaymentScheduleDeleteSchema.extend({ day: repaymentDayKeySchema });
export const repaymentSettleSchema = repaymentOccurrenceSchema.extend({
  accountId: repaymentResourceIdSchema,
  amount: repaymentAmountSchema,
  sourceAmount: repaymentAmountSchema.optional(),
  ...opTransactionId,
});
export const repaymentLinkSchema = repaymentOccurrenceSchema.extend({
  transactionId: repaymentResourceIdSchema,
});
export type RepaymentTargetInput = z.infer<typeof repaymentTargetParamsSchema>;
export type RepaymentScheduleInput = z.infer<typeof repaymentScheduleSchema>;
export type RepaymentSettleInput = z.infer<typeof repaymentSettleSchema>;
export type RepaymentLinkInput = z.infer<typeof repaymentLinkSchema>;

// --- Deposits (atomic) ---
export const depositCreateSchema = z.object({
  bank: z.string().min(1),
  amount: positive,
  currency: currencySchema,
  interestRate: z.number(),
  startDate: z.number(),
  endDate: z.number(),
  capitalization: z.enum(['monthly', 'quarterly', 'at_end', 'custom']),
  customCapitalizationDays: z.number().int().positive().optional(),
  showInterest: z.boolean(),
  interestToAccountId: z.string().optional(),
  isReplenishable: z.boolean(),
  ...clientId,
});
export const depositCloseSchema = z.object({ accountId: z.string().min(1), ...opTransactionId });
export const depositCollectSchema = z.object({ ...opTransactionId }).default({});
export const depositAccountAmountSchema = z.object({ accountId: z.string().min(1), amount: positive, ...opTransactionId });

// --- Subscription pay / savings contribute ---
export const accountOnlySchema = z.object({ accountId: z.string().optional(), ...opTransactionId });
export const contributeSchema = z.object({ amount: positive, accountId: z.string().optional(), ...opTransactionId });

// --- AI ---
const aiLanguageSchema = z.enum(['en', 'ru', 'uz']).default('en');
export const forecastSchema = z.object({ language: aiLanguageSchema.optional() }).strict();
export const chatSchema = z.object({
  planContext: planContextSchema.optional(),
  chatId: z.string().min(1).max(128).optional(),
  message: z.string().trim().min(1).max(4000),
  language: aiLanguageSchema.optional(),
}).strict();
export const renameChatSchema = z.object({ title: z.string().trim().min(1).max(80) }).strict();
export const aiFeedbackSchema = z.object({
  chatId: z.string().min(1).max(128),
  messageIndex: z.number().int().nonnegative(),
  rating: z.enum(['up', 'down']),
}).strict();

// --- Path params ---
export const idParamSchema = z.object({ id: z.string().min(1) });
