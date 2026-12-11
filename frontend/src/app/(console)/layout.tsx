import { SessionGate } from '@/components/app/session';
import { Shell } from '@/components/app/shell';

export default function ConsoleLayout({ children }: { children: React.ReactNode }) {
  return (
    <SessionGate>
      <Shell>{children}</Shell>
    </SessionGate>
  );
}
