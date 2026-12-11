'use client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useState } from 'react';
import { PageTitle } from '@/components/app/shell';
import { Button } from '@/components/ui/button';
import { Field, Input, Select } from '@/components/ui/input';
import { Panel, PanelHeader } from '@/components/ui/panel';
import { ErrorState, Loading } from '@/components/ui/states';
import { useDebounced } from '@/hooks/use-debounced';
import { api, ApiError, qs, type Page } from '@/lib/api';
import { formatPaise, rupeesToPaise } from '@/lib/money';
import { can, type Borrower, type Loan, type Product } from '@/lib/types';
import { useUser } from '@/components/app/session';
import { cn } from '@/lib/utils';

function NewLoan() {
  const router = useRouter();
  const params = useSearchParams();
  const products = useQuery({ queryKey: ['products'], queryFn: () => api<Product[]>('/loan-products') });
  const [productCode, setProductCode] = useState('');
  const [borrowerId, setBorrowerId] = useState(params.get('borrowerId') ?? '');
  const [borrowerSearch, setBorrowerSearch] = useState('');
  const [amount, setAmount] = useState('');
  const [term, setTerm] = useState('');
  const [touched, setTouched] = useState(false);
  const bTerm = useDebounced(borrowerSearch.trim());
  const borrowers = useQuery({ queryKey: ['borrowers', 'pick', bTerm], queryFn: () => api<Page<Borrower>>(`/borrowers${qs({ search: bTerm, pageSize: 20 })}`) });
  const preset = useQuery({ queryKey: ['borrower', borrowerId], queryFn: () => api<Borrower>(`/borrowers/${borrowerId}`), enabled: !!borrowerId });
  const product = products.data?.find((p) => p.code === productCode);
  const paise = rupeesToPaise(amount);

  const problems = useMemo(() => {
    const p: Record<string, string> = {};
    if (!borrowerId) p.borrower = 'Choose a borrower.';
    if (!product) p.product = 'Choose a product.';
    if (!paise) p.amount = 'Enter a positive amount in rupees, up to two decimals.';
    else if (product && (BigInt(paise) < BigInt(product.minPrincipalPaise) || BigInt(paise) > BigInt(product.maxPrincipalPaise)))
      p.amount = `This product lends ${formatPaise(product.minPrincipalPaise)} to ${formatPaise(product.maxPrincipalPaise)}.`;
    const n = Number(term);
    if (!Number.isInteger(n) || n < 1) p.term = 'Enter a whole number of instalments.';
    else if (product && (n < product.minTerm || n > product.maxTerm)) p.term = `This product allows ${product.minTerm} to ${product.maxTerm} instalments.`;
    return p;
  }, [borrowerId, product, paise, term]);

  const create = useMutation({
    mutationFn: () => api<Loan>('/loans', { method: 'POST', body: { borrowerId, productCode, principalPaise: paise, termCount: Number(term) } }),
    onSuccess: (loan) => router.push(`/loans/${loan.id}?created=1`),
  });

  if (products.isLoading) return <Panel><Loading /></Panel>;
  if (products.isError) return <Panel><ErrorState error={products.error} retry={() => products.refetch()} /></Panel>;

  return (
    <>
      <PageTitle title="New loan">The loan is created with a copy of the product’s terms. A manager disburses it, which fixes the repayment schedule.</PageTitle>
      <form
        className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_360px]"
        noValidate
        onSubmit={(e) => { e.preventDefault(); setTouched(true); if (Object.keys(problems).length === 0) create.mutate(); }}
      >
        <div className="grid grid-cols-1 gap-5">
          <Panel>
            <PanelHeader title="Product" />
            <fieldset className="grid gap-3 p-5 md:grid-cols-3">
              <legend className="sr-only">Loan product</legend>
              {products.data?.map((p) => (
                <label key={p.code} className={cn('cursor-pointer rounded-md border p-3 text-[13px] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ledger', productCode === p.code ? 'border-ledger bg-ledger-soft' : 'border-rule hover:border-rule-strong')}>
                  <input type="radio" name="product" value={p.code} className="sr-only" checked={productCode === p.code} onChange={() => setProductCode(p.code)} />
                  <span className="block text-sm font-medium">{p.name}</span>
                  <span className="mt-1 block text-ink-soft">{(p.annualRateBps / 100).toFixed(2)}% {p.interestMethod === 'FLAT' ? 'flat' : 'reducing balance'}, {p.frequency === 'WEEKLY' ? 'weekly' : 'monthly'}</span>
                  <span className="mt-1 block text-ink-faint">{p.minTerm}–{p.maxTerm} instalments, {formatPaise(p.minPrincipalPaise)} to {formatPaise(p.maxPrincipalPaise)}</span>
                </label>
              ))}
              {touched && problems.product ? <p className="text-[13px] text-debit md:col-span-3" role="alert">{problems.product}</p> : null}
            </fieldset>
          </Panel>
          <Panel>
            <PanelHeader title="Borrower" />
            <div className="grid gap-3 p-5">
              {preset.data ? <p className="text-sm">Selected: <strong>{preset.data.fullName}</strong> ({preset.data.borrowerCode})</p> : null}
              <Field label="Find borrower" htmlFor="bsearch"><Input id="bsearch" placeholder="Type a name" value={borrowerSearch} onChange={(e) => setBorrowerSearch(e.target.value)} /></Field>
              <Field label="Borrower" htmlFor="borrower" error={touched ? problems.borrower : null}>
                <Select id="borrower" value={borrowerId} onChange={(e) => setBorrowerId(e.target.value)}>
                  <option value="">Choose…</option>
                  {preset.data && !borrowers.data?.data.some((b) => b.id === preset.data!.id) ? <option value={preset.data.id}>{preset.data.fullName} ({preset.data.borrowerCode})</option> : null}
                  {borrowers.data?.data.map((b) => <option key={b.id} value={b.id}>{b.fullName} ({b.borrowerCode})</option>)}
                </Select>
              </Field>
            </div>
          </Panel>
        </div>
        <Panel className="self-start">
          <PanelHeader title="Amount and term" />
          <div className="grid gap-4 p-5">
            <Field label="Principal (₹)" htmlFor="amount" error={touched ? problems.amount : null} hint={paise ? `= ${formatPaise(paise)}` : 'For example 50000 or 50000.50'}>
              <Input id="amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={touched && !!problems.amount} />
            </Field>
            <Field label={`Instalments${product ? (product.frequency === 'WEEKLY' ? ' (weeks)' : ' (months)') : ''}`} htmlFor="term" error={touched ? problems.term : null}>
              <Input id="term" inputMode="numeric" value={term} onChange={(e) => setTerm(e.target.value)} aria-invalid={touched && !!problems.term} />
            </Field>
            {create.error ? <p role="alert" className="text-[13px] text-debit">{create.error instanceof ApiError ? create.error.message : 'The loan could not be created.'}</p> : null}
            <Button type="submit" disabled={create.isPending}>{create.isPending ? 'Creating…' : 'Create loan'}</Button>
            <p className="text-[12px] text-ink-faint">The schedule and interest are calculated by the ledger service, not in the browser.</p>
          </div>
        </Panel>
      </form>
    </>
  );
}

export default function NewLoanPage() {
  const user = useUser();
  // The API refuses loan creation for other roles; don't offer a form that can only fail.
  if (user && !can.createLoan(user.role)) {
    return (
      <>
        <PageTitle title="New loan" />
        <Panel>
          <div role="alert" className="p-5 text-sm text-ink-soft">Your role cannot create loans. Loan officers and managers create loans.</div>
        </Panel>
      </>
    );
  }
  return <Suspense><NewLoan /></Suspense>;
}
