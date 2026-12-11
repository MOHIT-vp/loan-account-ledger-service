import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="grid min-h-screen place-items-center p-6 text-center">
      <div>
        <h1 className="text-xl font-semibold">This page does not exist</h1>
        <p className="mt-2 text-sm text-ink-soft">Check the address, or go back to the overview.</p>
        <Link href="/" className="mt-4 inline-block text-sm text-ledger hover:underline">Go to overview</Link>
      </div>
    </main>
  );
}
