-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('LOAN_OFFICER', 'MANAGER', 'AUDITOR');

-- CreateEnum
CREATE TYPE "InterestMethod" AS ENUM ('FLAT', 'REDUCING_BALANCE');

-- CreateEnum
CREATE TYPE "RepaymentFrequency" AS ENUM ('WEEKLY', 'MONTHLY');

-- CreateEnum
CREATE TYPE "LoanStatus" AS ENUM ('CREATED', 'ACTIVE', 'CLOSED');

-- CreateEnum
CREATE TYPE "AccountType" AS ENUM ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE');

-- CreateEnum
CREATE TYPE "EntryDirection" AS ENUM ('DEBIT', 'CREDIT');

-- CreateEnum
CREATE TYPE "LedgerTransactionType" AS ENUM ('DISBURSEMENT', 'REPAYMENT', 'INTEREST_RECOGNITION', 'ACCRUAL', 'REVERSAL');

-- CreateEnum
CREATE TYPE "AllocationComponent" AS ENUM ('PENALTY', 'OVERDUE_INTEREST', 'INTEREST', 'PRINCIPAL');

-- CreateEnum
CREATE TYPE "ChargeType" AS ENUM ('CONTRACTUAL_INTEREST', 'OVERDUE_INTEREST', 'PENALTY');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('COMPLETED');

-- CreateEnum
CREATE TYPE "DeliveryOutcome" AS ENUM ('POSTED', 'IDEMPOTENT_REPLAY', 'DUPLICATE_EVENT', 'REJECTED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "full_name" VARCHAR(200) NOT NULL,
    "password_hash" VARCHAR(100) NOT NULL,
    "role" "UserRole" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "borrowers" (
    "id" UUID NOT NULL,
    "borrower_code" VARCHAR(40) NOT NULL,
    "full_name" VARCHAR(200) NOT NULL,
    "phone" VARCHAR(20) NOT NULL,
    "email" VARCHAR(254),
    "city" VARCHAR(100),
    "group_name" VARCHAR(100),
    "date_of_birth" DATE,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "borrowers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "loan_products" (
    "id" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "interest_method" "InterestMethod" NOT NULL,
    "frequency" "RepaymentFrequency" NOT NULL,
    "annual_rate_bps" INTEGER NOT NULL,
    "min_term" INTEGER NOT NULL,
    "max_term" INTEGER NOT NULL,
    "min_principal_paise" BIGINT NOT NULL,
    "max_principal_paise" BIGINT NOT NULL,
    "overdue_interest_rate_bps" INTEGER NOT NULL,
    "penalty_rate_bps" INTEGER NOT NULL,
    "grace_days" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loan_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "loans" (
    "id" UUID NOT NULL,
    "loan_number" VARCHAR(40) NOT NULL,
    "borrower_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "status" "LoanStatus" NOT NULL DEFAULT 'CREATED',
    "principal_paise" BIGINT NOT NULL,
    "interest_method" "InterestMethod" NOT NULL,
    "frequency" "RepaymentFrequency" NOT NULL,
    "annual_rate_bps" INTEGER NOT NULL,
    "term_count" INTEGER NOT NULL,
    "overdue_interest_rate_bps" INTEGER NOT NULL,
    "penalty_rate_bps" INTEGER NOT NULL,
    "grace_days" INTEGER NOT NULL,
    "terms_snapshot" JSONB NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disbursement_date" DATE,
    "disbursed_at" TIMESTAMPTZ(3),
    "disbursed_by" UUID,
    "closed_at" TIMESTAMPTZ(3),

    CONSTRAINT "loans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "schedule_installments" (
    "id" UUID NOT NULL,
    "loan_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "due_date" DATE NOT NULL,
    "opening_balance_paise" BIGINT NOT NULL,
    "principal_paise" BIGINT NOT NULL,
    "interest_paise" BIGINT NOT NULL,
    "total_paise" BIGINT NOT NULL,
    "closing_balance_paise" BIGINT NOT NULL,

    CONSTRAINT "schedule_installments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repayments" (
    "id" UUID NOT NULL,
    "loan_id" UUID NOT NULL,
    "external_event_id" VARCHAR(100) NOT NULL,
    "idempotency_key" VARCHAR(100) NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    "value_date" DATE NOT NULL,
    "out_of_order" BOOLEAN NOT NULL,
    "request_fingerprint" CHAR(64) NOT NULL,
    "reference" VARCHAR(100),
    "ledger_transaction_id" UUID NOT NULL,
    "posted_by" UUID NOT NULL,

    CONSTRAINT "repayments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repayment_allocations" (
    "id" UUID NOT NULL,
    "repayment_id" UUID NOT NULL,
    "installment_id" UUID NOT NULL,
    "component" "AllocationComponent" NOT NULL,
    "amount_paise" BIGINT NOT NULL,

    CONSTRAINT "repayment_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repayment_events" (
    "id" BIGSERIAL NOT NULL,
    "external_event_id" VARCHAR(100),
    "idempotency_key" VARCHAR(100) NOT NULL,
    "loan_id" UUID NOT NULL,
    "amount_paise" BIGINT,
    "occurred_at" TIMESTAMPTZ(3),
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    "outcome" "DeliveryOutcome" NOT NULL,
    "out_of_order" BOOLEAN NOT NULL DEFAULT false,
    "repayment_id" UUID,
    "http_status" INTEGER NOT NULL,
    "error_code" VARCHAR(60),
    "request_id" VARCHAR(100),

    CONSTRAINT "repayment_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "scope" VARCHAR(40) NOT NULL,
    "key" VARCHAR(100) NOT NULL,
    "request_fingerprint" CHAR(64) NOT NULL,
    "status" "IdempotencyStatus" NOT NULL,
    "response_status" INTEGER NOT NULL,
    "response_body" JSONB NOT NULL,
    "loan_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("scope","key")
);

-- CreateTable
CREATE TABLE "ledger_accounts" (
    "id" UUID NOT NULL,
    "code" VARCHAR(60) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "type" "AccountType" NOT NULL,
    "normal_balance" "EntryDirection" NOT NULL,

    CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_transactions" (
    "id" UUID NOT NULL,
    "type" "LedgerTransactionType" NOT NULL,
    "loan_id" UUID,
    "value_date" DATE NOT NULL,
    "posted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "description" VARCHAR(300) NOT NULL,
    "reverses_transaction_id" UUID,
    "created_by" UUID,
    "request_id" VARCHAR(100),

    CONSTRAINT "ledger_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" BIGSERIAL NOT NULL,
    "transaction_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "loan_id" UUID,
    "direction" "EntryDirection" NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "memo" VARCHAR(200),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accrual_records" (
    "id" UUID NOT NULL,
    "loan_id" UUID NOT NULL,
    "installment_id" UUID NOT NULL,
    "charge_type" "ChargeType" NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "days" INTEGER NOT NULL,
    "base_paise" BIGINT NOT NULL,
    "rate_bps" INTEGER NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "ledger_transaction_id" UUID NOT NULL,
    "accrual_run_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accrual_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accrual_runs" (
    "id" UUID NOT NULL,
    "as_of_date" DATE NOT NULL,
    "trigger" VARCHAR(20) NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),
    "loans_scanned" INTEGER NOT NULL DEFAULT 0,
    "records_created" INTEGER NOT NULL DEFAULT 0,
    "total_paise" BIGINT NOT NULL DEFAULT 0,
    "error_count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "accrual_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" BIGSERIAL NOT NULL,
    "actor_id" UUID,
    "actor_role" VARCHAR(30) NOT NULL,
    "action" VARCHAR(60) NOT NULL,
    "entity_type" VARCHAR(60) NOT NULL,
    "entity_id" VARCHAR(100) NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "request_id" VARCHAR(100),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "borrowers_borrower_code_key" ON "borrowers"("borrower_code");

-- CreateIndex
CREATE INDEX "borrowers_full_name_idx" ON "borrowers"("full_name");

-- CreateIndex
CREATE UNIQUE INDEX "loan_products_code_key" ON "loan_products"("code");

-- CreateIndex
CREATE UNIQUE INDEX "loans_loan_number_key" ON "loans"("loan_number");

-- CreateIndex
CREATE INDEX "loans_borrower_id_idx" ON "loans"("borrower_id");

-- CreateIndex
CREATE INDEX "loans_status_idx" ON "loans"("status");

-- CreateIndex
CREATE INDEX "schedule_installments_loan_id_due_date_idx" ON "schedule_installments"("loan_id", "due_date");

-- CreateIndex
CREATE UNIQUE INDEX "schedule_installments_loan_id_seq_key" ON "schedule_installments"("loan_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "repayments_external_event_id_key" ON "repayments"("external_event_id");

-- CreateIndex
CREATE UNIQUE INDEX "repayments_ledger_transaction_id_key" ON "repayments"("ledger_transaction_id");

-- CreateIndex
CREATE INDEX "repayments_loan_id_occurred_at_idx" ON "repayments"("loan_id", "occurred_at");

-- CreateIndex
CREATE INDEX "repayment_allocations_installment_id_idx" ON "repayment_allocations"("installment_id");

-- CreateIndex
CREATE UNIQUE INDEX "repayment_allocations_repayment_id_installment_id_component_key" ON "repayment_allocations"("repayment_id", "installment_id", "component");

-- CreateIndex
CREATE INDEX "repayment_events_external_event_id_idx" ON "repayment_events"("external_event_id");

-- CreateIndex
CREATE INDEX "repayment_events_loan_id_idx" ON "repayment_events"("loan_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_accounts_code_key" ON "ledger_accounts"("code");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transactions_reverses_transaction_id_key" ON "ledger_transactions"("reverses_transaction_id");

-- CreateIndex
CREATE INDEX "ledger_transactions_loan_id_posted_at_idx" ON "ledger_transactions"("loan_id", "posted_at");

-- CreateIndex
CREATE INDEX "ledger_transactions_type_idx" ON "ledger_transactions"("type");

-- CreateIndex
CREATE INDEX "ledger_entries_transaction_id_idx" ON "ledger_entries"("transaction_id");

-- CreateIndex
CREATE INDEX "ledger_entries_loan_id_account_id_idx" ON "ledger_entries"("loan_id", "account_id");

-- CreateIndex
CREATE INDEX "ledger_entries_account_id_idx" ON "ledger_entries"("account_id");

-- CreateIndex
CREATE INDEX "accrual_records_loan_id_idx" ON "accrual_records"("loan_id");

-- CreateIndex
CREATE UNIQUE INDEX "accrual_records_installment_id_charge_type_period_end_key" ON "accrual_records"("installment_id", "charge_type", "period_end");

-- CreateIndex
CREATE INDEX "audit_logs_entity_type_entity_id_idx" ON "audit_logs"("entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "audit_logs_actor_id_idx" ON "audit_logs"("actor_id");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "loans" ADD CONSTRAINT "loans_borrower_id_fkey" FOREIGN KEY ("borrower_id") REFERENCES "borrowers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "loans" ADD CONSTRAINT "loans_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "loan_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "schedule_installments" ADD CONSTRAINT "schedule_installments_loan_id_fkey" FOREIGN KEY ("loan_id") REFERENCES "loans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repayments" ADD CONSTRAINT "repayments_loan_id_fkey" FOREIGN KEY ("loan_id") REFERENCES "loans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repayments" ADD CONSTRAINT "repayments_ledger_transaction_id_fkey" FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repayment_allocations" ADD CONSTRAINT "repayment_allocations_repayment_id_fkey" FOREIGN KEY ("repayment_id") REFERENCES "repayments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repayment_allocations" ADD CONSTRAINT "repayment_allocations_installment_id_fkey" FOREIGN KEY ("installment_id") REFERENCES "schedule_installments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_loan_id_fkey" FOREIGN KEY ("loan_id") REFERENCES "loans"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_loan_id_fkey" FOREIGN KEY ("loan_id") REFERENCES "loans"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accrual_records" ADD CONSTRAINT "accrual_records_loan_id_fkey" FOREIGN KEY ("loan_id") REFERENCES "loans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accrual_records" ADD CONSTRAINT "accrual_records_installment_id_fkey" FOREIGN KEY ("installment_id") REFERENCES "schedule_installments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accrual_records" ADD CONSTRAINT "accrual_records_ledger_transaction_id_fkey" FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accrual_records" ADD CONSTRAINT "accrual_records_accrual_run_id_fkey" FOREIGN KEY ("accrual_run_id") REFERENCES "accrual_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
