import * as React from "react";
import type { LeadContactChannel } from "@/lib/db/schema";

/** The linked lead's contact channel, not a quotation's delivery channel. */
export function ContactChannelIcon({ channel }: { channel?: LeadContactChannel | null }) {
  if (channel !== "WhatsApp" && channel !== "Telegram") return null;
  return <svg role="img" aria-label={channel} viewBox="0 0 24 24" width="16" height="16"
    className={`size-4 shrink-0 ${channel === "WhatsApp" ? "text-green-600" : "text-sky-500"}`}>
    <title>{channel}</title>
    {channel === "Telegram" ? <>
      <circle cx="12" cy="12" r="12" fill="currentColor" />
      <path fill="white" d="m5.1 11.4 13.4-5.2c.6-.2 1.1.1.9.9l-2.3 11c-.2.8-.6 1-1.3.6l-3.5-2.6-1.7 1.6c-.2.2-.3.4-.7.4l.3-3.6 6.5-5.9c.3-.3-.1-.4-.4-.2l-8 5-3.4-1.1c-.7-.2-.7-.7.2-.9Z" />
    </> : <>
      <circle cx="12" cy="12" r="12" fill="currentColor" />
      <path d="M5.5 18.5 6.4 15a7.1 7.1 0 1 1 2.7 2.7l-3.6.8Z" fill="none" stroke="white" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M9 7.7c-.4-.1-.8.1-1 .5-.7 1.3.2 3.3 1.6 4.8 1.5 1.6 3.7 2.7 5.1 2 .5-.2.8-.7.9-1.2.1-.3-.1-.5-.4-.7l-1.6-.8c-.3-.1-.5-.1-.7.2l-.5.6c-.1.2-.3.2-.5.1-1-.5-1.9-1.3-2.4-2.2-.1-.2-.1-.4.1-.6l.4-.5c.2-.2.2-.4.1-.7l-.7-1.4c-.1-.3-.2-.5-.4-.5Z" fill="white" />
    </>}
  </svg>;
}
