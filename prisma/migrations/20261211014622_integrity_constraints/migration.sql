-- =====================================================================================
-- Integrity rules that Prisma's schema language cannot express.
-- These are the database-level guarantees behind the financial invariants:
--   * CHECK constraints on money, rates, terms and lifecycle columns
--   * at most one DISBURSEMENT journal per loan
--   * every ledger transaction balances (sum debits = sum credits, >= 2 entries),
--     verified by DEFERRED constraint triggers at COMMIT time
--   * posted financial records are immutable (UPDATE / DELETE / TRUNCATE rejected)
--   * loan status can only move CREATED -> ACTIVE -> CLOSED; contract terms are frozen
--   * repayment allocations sum exactly to the repayment amount
--   * accrual periods for the same instalment + charge type never overlap
-- =====================================================================================

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------- CHECK constraints ----------
ALTER TABLE loan_products
  ADD CONSTRAINT loan_products_rate_chk CHECK (annual_rate_bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT loan_products_overdue_rate_chk CHECK (overdue_interest_rate_bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT loan_products_penalty_rate_chk CHECK (penalty_rate_bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT loan_products_term_chk CHECK (min_term >= 1 AND max_term >= min_term AND max_term <= 520),
  ADD CONSTRAINT loan_products_principal_chk CHECK (min_principal_paise > 0 AND max_principal_paise >= min_principal_paise),
  ADD CONSTRAINT loan_products_grace_chk CHECK (grace_days BETWEEN 0 AND 90);

ALTER TABLE loans
  ADD CONSTRAINT loans_principal_chk CHECK (principal_paise > 0),
  ADD CONSTRAINT loans_rate_chk CHECK (annual_rate_bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT loans_overdue_rate_chk CHECK (overdue_interest_rate_bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT loans_penalty_rate_chk CHECK (penalty_rate_bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT loans_term_chk CHECK (term_count BETWEEN 1 AND 520),
  ADD CONSTRAINT loans_grace_chk CHECK (grace_days BETWEEN 0 AND 90),
  ADD CONSTRAINT loans_lifecycle_chk CHECK (
    (status = 'CREATED' AND disbursed_at IS NULL AND disbursement_date IS NULL AND closed_at IS NULL)
    OR (status = 'ACTIVE' AND disbursed_at IS NOT NULL AND disbursement_date IS NOT NULL AND closed_at IS NULL)
    OR (status = 'CLOSED' AND disbursed_at IS NOT NULL AND disbursement_date IS NOT NULL AND closed_at IS NOT NULL)
  );

ALTER TABLE schedule_installments
  ADD CONSTRAINT schedule_seq_chk CHECK (seq >= 1),
  ADD CONSTRAINT schedule_amounts_chk CHECK (
    principal_paise >= 0 AND interest_paise >= 0 AND opening_balance_paise >= 0 AND closing_balance_paise >= 0
    AND total_paise = principal_paise + interest_paise
    AND closing_balance_paise = opening_balance_paise - principal_paise
  );

ALTER TABLE repayments ADD CONSTRAINT repayments_amount_chk CHECK (amount_paise > 0);
ALTER TABLE repayment_allocations ADD CONSTRAINT repayment_allocations_amount_chk CHECK (amount_paise > 0);
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_amount_chk CHECK (amount_paise > 0);
ALTER TABLE ledger_transactions
  ADD CONSTRAINT ledger_transactions_not_self_reversal_chk CHECK (reverses_transaction_id IS NULL OR reverses_transaction_id <> id);
ALTER TABLE accrual_records
  ADD CONSTRAINT accrual_records_amount_chk CHECK (amount_paise > 0 AND base_paise >= 0 AND rate_bps >= 0),
  ADD CONSTRAINT accrual_records_period_chk CHECK (period_end >= period_start AND days = (period_end - period_start) + 1);
ALTER TABLE idempotency_records ADD CONSTRAINT idempotency_status_code_chk CHECK (response_status BETWEEN 100 AND 599);

-- ---------- one disbursement journal per loan ----------
CREATE UNIQUE INDEX ledger_transactions_one_disbursement_per_loan
  ON ledger_transactions (loan_id) WHERE type = 'DISBURSEMENT';

-- ---------- non-overlapping accrual periods ----------
ALTER TABLE accrual_records
  ADD CONSTRAINT accrual_records_no_overlap
  EXCLUDE USING gist (installment_id WITH =, charge_type WITH =, daterange(period_start, period_end, '[]') WITH &&);

-- ---------- ledger balancing (checked at COMMIT) ----------
CREATE OR REPLACE FUNCTION assert_ledger_transaction_balanced(p_txn uuid) RETURNS void AS $$
DECLARE
  v_debits  bigint;
  v_credits bigint;
  v_count   integer;
BEGIN
  SELECT COALESCE(SUM(amount_paise) FILTER (WHERE direction = 'DEBIT'), 0),
         COALESCE(SUM(amount_paise) FILTER (WHERE direction = 'CREDIT'), 0),
         COUNT(*)
    INTO v_debits, v_credits, v_count
    FROM ledger_entries WHERE transaction_id = p_txn;
  IF v_count < 2 OR v_debits <> v_credits THEN
    RAISE EXCEPTION 'LEDGER_UNBALANCED: transaction % has % entries, debits % paise, credits % paise',
      p_txn, v_count, v_debits, v_credits USING ERRCODE = '23514';
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION trg_ledger_entry_balanced() RETURNS trigger AS $$
BEGIN
  PERFORM assert_ledger_transaction_balanced(NEW.transaction_id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION trg_ledger_transaction_balanced() RETURNS trigger AS $$
BEGIN
  PERFORM assert_ledger_transaction_balanced(NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION trg_ledger_entry_balanced();

CREATE CONSTRAINT TRIGGER ledger_transactions_balanced
  AFTER INSERT ON ledger_transactions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION trg_ledger_transaction_balanced();

-- entry.loan_id must match its transaction's loan_id
CREATE OR REPLACE FUNCTION trg_ledger_entry_loan_matches() RETURNS trigger AS $$
DECLARE v_loan uuid;
BEGIN
  SELECT loan_id INTO v_loan FROM ledger_transactions WHERE id = NEW.transaction_id;
  IF NEW.loan_id IS DISTINCT FROM v_loan THEN
    RAISE EXCEPTION 'LEDGER_ENTRY_LOAN_MISMATCH: entry loan % does not match transaction loan %', NEW.loan_id, v_loan
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_loan_matches
  BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION trg_ledger_entry_loan_matches();

-- ---------- repayment allocations must sum to the repayment amount (checked at COMMIT) ----------
CREATE OR REPLACE FUNCTION trg_repayment_fully_allocated() RETURNS trigger AS $$
DECLARE v_alloc bigint;
BEGIN
  SELECT COALESCE(SUM(amount_paise), 0) INTO v_alloc FROM repayment_allocations WHERE repayment_id = NEW.id;
  IF v_alloc <> NEW.amount_paise THEN
    RAISE EXCEPTION 'REPAYMENT_ALLOCATION_MISMATCH: repayment % amount % paise, allocated % paise',
      NEW.id, NEW.amount_paise, v_alloc USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER repayments_fully_allocated
  AFTER INSERT ON repayments DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION trg_repayment_fully_allocated();

-- allocation instalment must belong to the repayment's loan
CREATE OR REPLACE FUNCTION trg_allocation_same_loan() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM repayments r JOIN schedule_installments i ON i.loan_id = r.loan_id
     WHERE r.id = NEW.repayment_id AND i.id = NEW.installment_id
  ) THEN
    RAISE EXCEPTION 'ALLOCATION_LOAN_MISMATCH' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER repayment_allocations_same_loan
  BEFORE INSERT ON repayment_allocations FOR EACH ROW EXECUTE FUNCTION trg_allocation_same_loan();

-- ---------- immutability of posted records ----------
CREATE OR REPLACE FUNCTION trg_reject_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_RECORD: % on % is not permitted; post a reversal/adjustment instead', TG_OP, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_entries','ledger_transactions','repayments','repayment_allocations',
                           'accrual_records','audit_logs','repayment_events','schedule_installments']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION trg_reject_mutation()',
                   t || '_immutable', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION trg_reject_mutation()',
                   t || '_no_truncate', t);
  END LOOP;
END $$;

-- ---------- loan lifecycle + frozen contract terms ----------
CREATE OR REPLACE FUNCTION trg_loan_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: loans cannot be deleted' USING ERRCODE = '42501';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'CREATED' AND NEW.status = 'ACTIVE') OR
       (OLD.status = 'ACTIVE'  AND NEW.status = 'CLOSED')) THEN
    RAISE EXCEPTION 'INVALID_LOAN_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF NEW.principal_paise <> OLD.principal_paise
     OR NEW.annual_rate_bps <> OLD.annual_rate_bps
     OR NEW.term_count <> OLD.term_count
     OR NEW.interest_method <> OLD.interest_method
     OR NEW.frequency <> OLD.frequency
     OR NEW.overdue_interest_rate_bps <> OLD.overdue_interest_rate_bps
     OR NEW.penalty_rate_bps <> OLD.penalty_rate_bps
     OR NEW.grace_days <> OLD.grace_days
     OR NEW.terms_snapshot::text <> OLD.terms_snapshot::text
     OR NEW.borrower_id <> OLD.borrower_id
     OR NEW.product_id <> OLD.product_id
     OR (OLD.disbursement_date IS NOT NULL AND NEW.disbursement_date IS DISTINCT FROM OLD.disbursement_date) THEN
    RAISE EXCEPTION 'IMMUTABLE_CONTRACT: loan contract terms cannot change after creation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER loans_guard BEFORE UPDATE OR DELETE ON loans FOR EACH ROW EXECUTE FUNCTION trg_loan_guard();
