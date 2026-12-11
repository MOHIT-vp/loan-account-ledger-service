-- AlterTable
ALTER TABLE "loans" ADD COLUMN     "last_reopen_reversal_id" UUID;

-- CreateTable
CREATE TABLE "repayment_reversals" (
    "id" UUID NOT NULL,
    "repayment_id" UUID NOT NULL,
    "loan_id" UUID NOT NULL,
    "ledger_transaction_id" UUID NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "reopened_loan" BOOLEAN NOT NULL,
    "reversed_by" UUID NOT NULL,
    "reversed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "request_id" VARCHAR(100),

    CONSTRAINT "repayment_reversals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "repayment_reversals_repayment_id_key" ON "repayment_reversals"("repayment_id");

-- CreateIndex
CREATE UNIQUE INDEX "repayment_reversals_ledger_transaction_id_key" ON "repayment_reversals"("ledger_transaction_id");

-- CreateIndex
CREATE INDEX "repayment_reversals_loan_id_idx" ON "repayment_reversals"("loan_id");

-- AddForeignKey
ALTER TABLE "repayment_reversals" ADD CONSTRAINT "repayment_reversals_repayment_id_fkey" FOREIGN KEY ("repayment_id") REFERENCES "repayments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repayment_reversals" ADD CONSTRAINT "repayment_reversals_loan_id_fkey" FOREIGN KEY ("loan_id") REFERENCES "loans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repayment_reversals" ADD CONSTRAINT "repayment_reversals_ledger_transaction_id_fkey" FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- =====================================================================================
-- Repayment reversal guarantees (hand-written; Prisma cannot express these)
--   * a reversal needs a meaningful reason
--   * a reversal row must point at a REVERSAL journal that mirrors exactly its repayment's journal
--   * a REVERSAL of a loan journal is only allowed for REPAYMENT journals AND only together with a
--     repayment_reversals row (so the sub-ledger can never drift from the ledger)
--   * reversal rows are immutable
--   * a CLOSED loan can be reopened (CLOSED -> ACTIVE) only by a reversal that says so
-- =====================================================================================

ALTER TABLE repayment_reversals
  ADD CONSTRAINT repayment_reversals_reason_chk CHECK (char_length(btrim(reason)) >= 10);

ALTER TABLE loans
  ADD CONSTRAINT loans_last_reopen_reversal_fkey FOREIGN KEY (last_reopen_reversal_id)
  REFERENCES repayment_reversals(id) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION trg_repayment_reversal_consistent() RETURNS trigger AS $$
DECLARE
  v_rep repayments%ROWTYPE;
  v_txn ledger_transactions%ROWTYPE;
BEGIN
  SELECT * INTO v_rep FROM repayments WHERE id = NEW.repayment_id;
  SELECT * INTO v_txn FROM ledger_transactions WHERE id = NEW.ledger_transaction_id;
  IF v_rep.id IS NULL OR v_txn.id IS NULL
     OR v_txn.type <> 'REVERSAL'
     OR v_txn.reverses_transaction_id IS DISTINCT FROM v_rep.ledger_transaction_id
     OR v_rep.loan_id <> NEW.loan_id
     OR v_txn.loan_id IS DISTINCT FROM NEW.loan_id THEN
    RAISE EXCEPTION 'REVERSAL_INCONSISTENT: reversal % does not mirror repayment % journal', NEW.id, NEW.repayment_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER repayment_reversals_consistent
  BEFORE INSERT ON repayment_reversals FOR EACH ROW EXECUTE FUNCTION trg_repayment_reversal_consistent();

-- The reversal journal must be an exact mirror of the original (checked at COMMIT, after entries exist).
CREATE OR REPLACE FUNCTION trg_reversal_journal_rules() RETURNS trigger AS $$
DECLARE
  v_target ledger_transactions%ROWTYPE;
  v_diff   bigint;
BEGIN
  IF NEW.type <> 'REVERSAL' THEN RETURN NULL; END IF;
  SELECT * INTO v_target FROM ledger_transactions WHERE id = NEW.reverses_transaction_id;
  IF v_target.id IS NULL THEN
    RAISE EXCEPTION 'REVERSAL_WITHOUT_TARGET: reversal % has no target journal', NEW.id USING ERRCODE = '23514';
  END IF;
  IF v_target.type = 'REVERSAL' THEN
    RAISE EXCEPTION 'REVERSAL_OF_REVERSAL: journal % is itself a reversal', v_target.id USING ERRCODE = '23514';
  END IF;
  IF v_target.loan_id IS DISTINCT FROM NEW.loan_id THEN
    RAISE EXCEPTION 'REVERSAL_LOAN_MISMATCH' USING ERRCODE = '23514';
  END IF;
  IF v_target.loan_id IS NOT NULL THEN
    IF v_target.type <> 'REPAYMENT' THEN
      RAISE EXCEPTION 'REVERSAL_NOT_SUPPORTED: % journals of a loan cannot be reversed', v_target.type USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM repayment_reversals WHERE ledger_transaction_id = NEW.id) THEN
      RAISE EXCEPTION 'REVERSAL_WITHOUT_SUBLEDGER: repayment journal % reversed without a repayment_reversals row', v_target.id
        USING ERRCODE = '23514';
    END IF;
  END IF;
  -- exact mirror: per (account, direction) the reversal flips every original amount
  SELECT COUNT(*) INTO v_diff FROM (
    (SELECT account_id, CASE direction WHEN 'DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END AS dir, SUM(amount_paise) AS amt
       FROM ledger_entries WHERE transaction_id = v_target.id GROUP BY 1, 2
     EXCEPT
     SELECT account_id, direction::text, SUM(amount_paise) FROM ledger_entries WHERE transaction_id = NEW.id GROUP BY 1, 2)
    UNION ALL
    (SELECT account_id, direction::text, SUM(amount_paise) FROM ledger_entries WHERE transaction_id = NEW.id GROUP BY 1, 2
     EXCEPT
     SELECT account_id, CASE direction WHEN 'DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END, SUM(amount_paise)
       FROM ledger_entries WHERE transaction_id = v_target.id GROUP BY 1, 2)
  ) d;
  IF v_diff <> 0 THEN
    RAISE EXCEPTION 'REVERSAL_NOT_MIRROR: reversal % does not exactly mirror journal %', NEW.id, v_target.id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_transactions_reversal_rules
  AFTER INSERT ON ledger_transactions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION trg_reversal_journal_rules();

CREATE TRIGGER repayment_reversals_immutable BEFORE UPDATE OR DELETE ON repayment_reversals
  FOR EACH ROW EXECUTE FUNCTION trg_reject_mutation();
CREATE TRIGGER repayment_reversals_no_truncate BEFORE TRUNCATE ON repayment_reversals
  FOR EACH STATEMENT EXECUTE FUNCTION trg_reject_mutation();

-- Lifecycle: CREATED -> ACTIVE -> CLOSED, plus CLOSED -> ACTIVE only via a reopening reversal.
CREATE OR REPLACE FUNCTION trg_loan_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: loans cannot be deleted' USING ERRCODE = '42501';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'CREATED' AND NEW.status = 'ACTIVE') OR
       (OLD.status = 'ACTIVE'  AND NEW.status = 'CLOSED') OR
       (OLD.status = 'CLOSED'  AND NEW.status = 'ACTIVE'
          AND NEW.last_reopen_reversal_id IS DISTINCT FROM OLD.last_reopen_reversal_id
          AND EXISTS (SELECT 1 FROM repayment_reversals rr
                       WHERE rr.id = NEW.last_reopen_reversal_id AND rr.loan_id = NEW.id AND rr.reopened_loan))) THEN
    RAISE EXCEPTION 'INVALID_LOAN_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF NEW.last_reopen_reversal_id IS DISTINCT FROM OLD.last_reopen_reversal_id
     AND NOT (OLD.status = 'CLOSED' AND NEW.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'INVALID_LOAN_TRANSITION: last_reopen_reversal_id changes only when a reversal reopens the loan'
      USING ERRCODE = '23514';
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
