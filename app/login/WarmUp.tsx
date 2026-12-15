"use client";

import { useEffect } from "react";

/** Starts the database waking (app/api/warm) while the person signs in. */
export default function WarmUp() {
  useEffect(() => {
    fetch("/api/warm", { method: "POST", keepalive: true }).catch(() => {});
  }, []);
  return null;
}
