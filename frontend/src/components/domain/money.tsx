import { formatPaise } from '@/lib/money';
import { cn } from '@/lib/utils';

export function Money({ paise, className, sign }: { paise: string | null | undefined; className?: string; sign?: boolean }) {
  return <span className={cn('amount', className)}>{formatPaise(paise, { sign })}</span>;
}
