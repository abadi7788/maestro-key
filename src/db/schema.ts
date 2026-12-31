import {
  pgTable, serial, text, varchar, integer, boolean, timestamp, uniqueIndex, index, numeric,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  username: varchar("username", { length: 80 }).notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  displayName: varchar("display_name", { length: 120 }).notNull(),
  role: varchar("role", { length: 20 }).notNull().default("USER"), // ADMIN | EMPLOYEE / STAFF | USER
  walletBalance: numeric("wallet_balance", { precision: 12, scale: 2 }).default("0.00"),
  isActive: boolean("is_active").notNull().default(true),
  failedAttempts: integer("failed_attempts").notNull().default(0),
  lockedUntil: timestamp("locked_until"),
  lastLoginAt: timestamp("last_login_at"),
  email: varchar("email", { length: 180 }),
  avatarUrl: text("avatar_url"),
  permissions: text("permissions"),
  // صلاحيات طرق البيع لكل موظف (بيع آجل/محفظة/سند بنكي)
  allowBankSale: boolean("allow_bank_sale").notNull().default(true),
  allowWalletSale: boolean("allow_wallet_sale").notNull().default(true),
  allowCreditSale: boolean("allow_credit_sale").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const platforms = pgTable("platforms", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 120 }).notNull().unique(),
  color: varchar("color", { length: 20 }).notNull().default("#0f172a"),
  shortName: varchar("short_name", { length: 10 }).notNull().default("▶"),
  imageUrl: text("image_url"),
  // INSTANT_INVENTORY = تسليم فوري من المخزون | ON_DEMAND_EMAIL = تفعيل على إيميل العميل | LINK_ONLY = تسليم برابط فقط
  deliveryMode: varchar("delivery_mode", { length: 20 }).notNull().default("INSTANT_INVENTORY"),
  requiresCustomerEmail: boolean("requires_customer_email").notNull().default(false),
  extraFieldLabel: varchar("extra_field_label", { length: 200 }),
  isLifetime: boolean("is_lifetime").notNull().default(false),
  isActive: boolean("is_active").notNull().default(true),
  lowStockThreshold: integer("low_stock_threshold").notNull().default(3),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const alerts = pgTable("alerts", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 200 }).notNull(),
  body: text("body").notNull(),
  kind: varchar("kind", { length: 40 }).notNull().default("INFO"),
  href: varchar("href", { length: 200 }),
  forUserId: integer("for_user_id").references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const pushSubscriptions = pgTable("push_subscriptions", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const emailCodes = pgTable("email_codes", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 180 }).notNull(),
  codeHash: text("code_hash").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const paymentMethods = pgTable("payment_methods", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 120 }).notNull().unique(),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const accounts = pgTable("accounts", {
  id: serial("id").primaryKey(),
  platformId: integer("platform_id").notNull().references(() => platforms.id),
  type: varchar("type", { length: 20 }).notNull().default("FULL"), // FULL | PROFILE
  maxProfiles: integer("max_profiles").notNull().default(1),
  // صيغة التسليم: CREDENTIALS (إيميل+باسورد) | INVITE_LINK (رابط دعوة) | LICENSE_KEY (كود)
  deliveryKind: varchar("delivery_kind", { length: 20 }).notNull().default("CREDENTIALS"),
  email: varchar("email", { length: 200 }),
  passwordEncrypted: text("password_encrypted"),
  inviteLink: text("invite_link"),
  licenseKeyEncrypted: text("license_key_encrypted"),
  maxUses: integer("max_uses"),
  usedCount: integer("used_count").notNull().default(0),
  pin: varchar("pin", { length: 40 }),
  expiryDate: timestamp("expiry_date"), // nullable: حسابات الاشتراكات الدائمة بلا انتهاء
  // AVAILABLE | RENTED | NEEDS_PASSWORD_CHANGE
  status: varchar("status", { length: 40 }).notNull().default("AVAILABLE"),
  notes: text("notes"),
  salePrice: integer("sale_price"),
  isDeleted: boolean("is_deleted").notNull().default(false),
  deletedAt: timestamp("deleted_at"),
  deletedReason: text("deleted_reason"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [index("accounts_platform_idx").on(t.platformId), index("accounts_status_idx").on(t.status)]);

export const profiles = pgTable("profiles", {
  id: serial("id").primaryKey(),
  accountId: integer("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
  profileNo: integer("profile_no").notNull(),
  profileName: varchar("profile_name", { length: 80 }),
  pin: varchar("pin", { length: 40 }),
  isOccupied: boolean("is_occupied").notNull().default(false),
  currentRentalId: integer("current_rental_id"),
  status: varchar("status", { length: 20 }).notNull().default("AVAILABLE"),
  soldAt: timestamp("sold_at"),
  soldBy: integer("sold_by").references(() => users.id),
  /** نسخة مخزّنة على صف البروفايل نفسه: اسم المشترك وتاريخ الانتهاء أثناء الحجز */
  customerName: varchar("customer_name", { length: 160 }),
  endDate: timestamp("end_date"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("profiles_account_no_idx").on(t.accountId, t.profileNo), index("profiles_available_idx").on(t.accountId, t.status, t.id)]);

export const customers = pgTable("customers", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 160 }).notNull(),
  phone: varchar("phone", { length: 40 }).notNull().unique(),
  notes: text("notes"),
  /** Null = active list; otherwise the record is retained in Trash. */
  deletedAt: timestamp("deleted_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const rentals = pgTable("rentals", {
  id: serial("id").primaryKey(),
  accountId: integer("account_id").references(() => accounts.id),
  profileId: integer("profile_id").references(() => profiles.id),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  platformId: integer("platform_id").notNull().references(() => platforms.id),
  createdBy: integer("created_by").notNull().references(() => users.id),
  rentalType: varchar("rental_type", { length: 20 }).notNull().default("NEW"), // NEW | RENEWAL
  startDate: timestamp("start_date").notNull(),
  endDate: timestamp("end_date").notNull(),
  durationDays: integer("duration_days").notNull(),
  isLifetime: boolean("is_lifetime").notNull().default(false),
  // ACTIVE | ENDED | CLOSED | REJECTED
  status: varchar("status", { length: 20 }).notNull().default("ACTIVE"),
  passwordUsedEncrypted: text("password_used_encrypted"),
  whatsappAlertSent: boolean("whatsapp_alert_sent").notNull().default(false),
  whatsappAlertSentAt: timestamp("whatsapp_alert_sent_at"),
  customerEmail: varchar("customer_email", { length: 200 }),
  customerExtra: text("customer_extra"),
  // NOT_REQUIRED | PENDING | ACTIVATED
  activationStatus: varchar("activation_status", { length: 20 }).notNull().default("NOT_REQUIRED"),
  activatedEmail: varchar("activated_email", { length: 200 }),
  activatedPassword: text("activated_password"),
  activatedLink: text("activated_link"),
  activatedPin: varchar("activated_pin", { length: 40 }),
  activatedNote: text("activated_note"),
  activatedAt: timestamp("activated_at"),
  activatedBy: integer("activated_by").references(() => users.id),
  deliverySource: varchar("delivery_source", { length: 20 }).notNull().default("AUTO"),
  manualEmail: varchar("manual_email", { length: 200 }),
  manualPasswordEncrypted: text("manual_password_encrypted"),
  manualLink: text("manual_link"),
  manualCodeEncrypted: text("manual_code_encrypted"),
  manualNote: text("manual_note"),
  refundedAt: timestamp("refunded_at"),
  refundReason: text("refund_reason"),
  /** Null = active list; otherwise the record is retained in Trash. */
  deletedAt: timestamp("deleted_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [index("rentals_customer_idx").on(t.customerId), index("rentals_status_idx").on(t.status), index("rentals_account_idx").on(t.accountId)]);

export const payments = pgTable("payments", {
  id: serial("id").primaryKey(),
  rentalId: integer("rental_id").notNull().references(() => rentals.id),
  paymentMethodId: integer("payment_method_id").references(() => paymentMethods.id), // جعله اختياري في حال الدفع من المحفظة
  transactionRef: varchar("transaction_ref", { length: 160 }).notNull(),
  amount: integer("amount").notNull().default(0),
  receiptImageData: text("receipt_image_data"),
  receiptHash: varchar("receipt_hash", { length: 128 }),
  // PENDING | CONFIRMED | REJECTED
  status: varchar("status", { length: 20 }).notNull().default("PENDING"),
  // بيع آجل (الدفع لاحقاً) — يُقيَّد مؤقتاً حتى يؤكد المدير السداد
  isCredit: boolean("is_credit").notNull().default(false),
  reviewedBy: integer("reviewed_by").references(() => users.id),
  reviewedAt: timestamp("reviewed_at"),
  rejectionReason: text("rejection_reason"),
  isExtension: boolean("is_extension").notNull().default(false),
  durationDays: integer("duration_days").notNull().default(0),
  previousEndDate: timestamp("previous_end_date"),
  previousRentalStatus: varchar("previous_rental_status", { length: 20 }),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("payments_rental_idx").on(t.rentalId)]);

export const auditLogs = pgTable("audit_logs", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id),
  username: varchar("username", { length: 80 }),
  action: varchar("action", { length: 80 }).notNull(),
  entityType: varchar("entity_type", { length: 60 }),
  entityId: integer("entity_id"),
  details: text("details"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const settings = pgTable("settings", {
  id: serial("id").primaryKey(),
  key: varchar("key", { length: 120 }).notNull().unique(),
  value: text("value").notNull().default(""),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const whatsappLogs = pgTable("whatsapp_logs", {
  id: serial("id").primaryKey(),
  rentalId: integer("rental_id").references(() => rentals.id),
  customerId: integer("customer_id").references(() => customers.id),
  phone: varchar("phone", { length: 40 }).notNull(),
  message: text("message").notNull(),
  kind: varchar("kind", { length: 40 }).notNull().default("EXPIRY_WARNING"),
  status: varchar("status", { length: 40 }).notNull().default("QUEUED"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const walletBalances = pgTable("wallet_balances", {
  userId: integer("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  balance: integer("balance").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [index("wallet_balances_user_idx").on(t.userId)]);

export const walletTransactions = pgTable("wallet_transactions", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  type: varchar("type", { length: 20 }).notNull(),
  amount: integer("amount").notNull(),
  balanceBefore: integer("balance_before").notNull(),
  balanceAfter: integer("balance_after").notNull(),
  rentalId: integer("rental_id").references(() => rentals.id),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("wallet_transactions_user_idx").on(t.userId, t.createdAt)]);
