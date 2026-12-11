import { cn } from '@/lib/utils';

export function Table({ className, ...p }: React.TableHTMLAttributes<HTMLTableElement>) {
  return (
    <div className="w-full overflow-x-auto">
      <table className={cn('w-full border-collapse text-sm', className)} {...p} />
    </div>
  );
}
export const Th = ({ className, ...p }: React.ThHTMLAttributes<HTMLTableCellElement>) => (
  <th className={cn('border-b border-rule px-4 py-2 text-left text-[12px] font-medium text-ink-faint', className)} {...p} />
);
export const Td = ({ className, ...p }: React.TdHTMLAttributes<HTMLTableCellElement>) => (
  <td className={cn('border-b border-rule/70 px-4 py-2.5 align-top', className)} {...p} />
);
export const Num = ({ className, ...p }: React.TdHTMLAttributes<HTMLTableCellElement>) => <Td className={cn('amount text-right', className)} {...p} />;
