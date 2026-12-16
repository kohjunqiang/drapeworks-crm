import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export function summaryTableHeadClass(
  stackedOnMobile: boolean,
  className?: string,
): string {
  return cn(className, stackedOnMobile && "hidden md:table-header-group");
}

export function summaryTableBodyClass(
  stackedOnMobile: boolean,
  className?: string,
): string {
  return cn(className, stackedOnMobile && "block md:table-row-group");
}

export function summaryTableRowClass(
  stackedOnMobile: boolean,
  className?: string,
  stackedClassName?: string,
): string | undefined {
  const classes = cn(
    className,
    stackedOnMobile && "block md:table-row",
    stackedOnMobile && stackedClassName,
  );
  return classes === "" ? undefined : classes;
}

type SummaryTableCellProps = {
  /** Mobile-only field label; the desktop table header already carries it. */
  label?: string;
  stackedOnMobile: boolean;
  className?: string;
  title?: string;
  colSpan?: number;
  children: ReactNode;
};

export function SummaryTableCell({
  label,
  stackedOnMobile,
  className,
  title,
  colSpan,
  children,
}: SummaryTableCellProps) {
  if (!stackedOnMobile) {
    return (
      <td className={cn("px-4 py-2", className)} title={title} colSpan={colSpan}>
        {children}
      </td>
    );
  }

  return (
    <td
      className={cn(
        "block break-words px-3 py-1.5 first:pt-3 last:pb-3 md:table-cell md:break-normal md:px-4 md:py-2 md:first:pt-2 md:last:pb-2",
        className,
      )}
      title={title}
      colSpan={colSpan}
    >
      {label ? (
        <span className="mb-1 block text-[11px] font-medium leading-4 text-slate-500 md:hidden">
          {label}
        </span>
      ) : null}
      <div className="min-w-0 break-words md:break-normal md:contents">
        {children}
      </div>
    </td>
  );
}
