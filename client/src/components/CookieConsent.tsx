import React, { useEffect, useRef, useState } from "react";

const CONSENT_KEY = "weekendvibes-cookie-consent";
const ANALYTICS_ENDPOINT = import.meta.env.VITE_ANALYTICS_ENDPOINT as string | undefined;
const ANALYTICS_WEBSITE_ID = import.meta.env.VITE_ANALYTICS_WEBSITE_ID as string | undefined;

function loadAnalytics() {
  if (!ANALYTICS_ENDPOINT || !ANALYTICS_WEBSITE_ID || document.querySelector("script[data-weekendvibes-analytics]") ) return;
  const script = document.createElement("script");
  script.defer = true;
  script.src = `${ANALYTICS_ENDPOINT.replace(/\/$/, "")}/umami`;
  script.dataset.websiteId = ANALYTICS_WEBSITE_ID;
  script.dataset.weekendvibesAnalytics = "true";
  document.body.appendChild(script);
}

export default function CookieConsent() {
  const [visible, setVisible] = useState(true);
  const essentialButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    try {
      const consent = localStorage.getItem(CONSENT_KEY);
      if (consent === "accepted") loadAnalytics();
      setVisible(!consent);
    } catch {
      setVisible(true);
    }
  }, []);

  useEffect(() => {
    if (visible) requestAnimationFrame(() => essentialButtonRef.current?.focus());
  }, [visible]);

  const choose = (value: "accepted" | "rejected") => {
    try {
      localStorage.setItem(CONSENT_KEY, value);
    } catch {
      // Consent remains session-only if storage is unavailable.
    }
    if (value === "accepted") loadAnalytics();
    setVisible(false);
  };

  if (!visible) return null;

  return (
    <aside
      className="fixed inset-x-3 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-40 mx-auto max-w-xl rounded-2xl border border-border bg-card p-3 text-card-foreground shadow-2xl sm:inset-x-4 sm:bottom-4 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Preferências de cookies"
      aria-describedby="cookie-consent-description"
    >
      <p id="cookie-consent-description" className="text-xs leading-5 sm:text-sm sm:leading-6">
        Usamos apenas cookies essenciais para login e funcionamento. Com sua autorização, ativamos métricas anônimas de uso para melhorar o WeekendVibes.
      </p>
      <div className="mt-2 flex flex-wrap justify-end gap-2 sm:mt-3">
        <button ref={essentialButtonRef} type="button" onClick={() => choose("rejected")} className="min-h-10 rounded-lg border border-border px-3 py-2 text-xs font-semibold hover:bg-muted sm:text-sm">
          Apenas essenciais
        </button>
        <button type="button" onClick={() => choose("accepted")} className="min-h-10 rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground hover:opacity-90 sm:text-sm">
          Aceitar métricas
        </button>
      </div>
    </aside>
  );
}
