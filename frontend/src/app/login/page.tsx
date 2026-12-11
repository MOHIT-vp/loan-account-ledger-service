import { Suspense } from 'react';
import { LoginForm } from './login-form';

export default function LoginPage() {
  return (
    <main className="grid min-h-screen lg:grid-cols-[1fr_minmax(420px,520px)]">
      <section className="hidden flex-col justify-between bg-ink p-10 text-white lg:flex" aria-hidden>
        <span className="text-sm font-semibold">Loan Ledger</span>
        <div className="max-w-md">
          <p className="text-[28px] font-semibold leading-snug">Every rupee in, every rupee out, recorded twice.</p>
          <div className="mt-8 grid grid-cols-2 overflow-hidden rounded-md border border-white/15 text-[13px]">
            <div className="border-r border-white/15 p-3"><p className="text-[#9aa8c2]">Debit</p><p className="mt-1">Cash at bank</p><p className="amount mt-2 text-lg">₹5,000.00</p></div>
            <div className="p-3"><p className="text-[#9aa8c2]">Credit</p><p className="mt-1">Principal receivable</p><p className="amount mt-2 text-lg">₹5,000.00</p></div>
          </div>
        </div>
        <span className="text-[12px] text-[#9aa8c2]">Synthetic demonstration data only.</span>
      </section>
      <section className="flex items-center justify-center p-6">
        <Suspense>
          <LoginForm />
        </Suspense>
      </section>
    </main>
  );
}
