"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { RewardsSignup } from "./rewards-signup";

export function RewardsButton({ children, className }: { children: ReactNode; className?: string }) {
  return <button type="button" className={className} onClick={() => window.dispatchEvent(new Event("waynes:rewards"))}>{children}</button>;
}
export function RewardsExperience({ delayMs }: { delayMs?: number }) {
  const [open, setOpen] = useState(false);
  const dismissed = useRef(false);
  const pathname = usePathname();
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("waynes:rewards", show);
    try {
      dismissed.current ||= Boolean(sessionStorage.getItem("waynes-rewards-dismissed"));
    } catch {}
    const remainingMs = delayMs === undefined ? 1800 : Math.max(0, delayMs - performance.now());
    const timer = !dismissed.current && ["/", "/menu", "/rewards"].includes(pathname)
      ? window.setTimeout(() => { if (!dismissed.current) show(); }, remainingMs)
      : undefined;
    return () => {
      window.removeEventListener("waynes:rewards", show);
      window.clearTimeout(timer);
    };
  }, [delayMs, pathname]);

  function close() {
    setOpen(false);
    dismissed.current = true;
    try { sessionStorage.setItem("waynes-rewards-dismissed", "1"); } catch {}
  }

  return <RewardsSignup open={open} onClose={close} />;
}
