"use client";

export function HeaderBookButton() {
  return (
    <button
      type="button"
      onClick={() => {
        document.querySelector<HTMLButtonElement>("#appointment [data-book-appointment-trigger]")?.click();
      }}
      className="inline-flex h-11 shrink-0 items-center justify-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white shadow-sm hover:bg-teal-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 sm:h-10"
    >
      Book appointment
    </button>
  );
}
