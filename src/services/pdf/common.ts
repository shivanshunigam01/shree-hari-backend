import fs from "node:fs";
import { COMPANY_DEFAULTS } from "../../constants/company.js";
import { indianMoneyWords } from "../../lib/export-rules.js";
import { settingsRepo } from "../../repos/ops.js";
import { storage } from "../storage.js";

export async function companyProfile() {
  const saved = await settingsRepo.get();
  return { ...COMPANY_DEFAULTS, ...saved };
}

export async function loadImageBuffer(url?: string | null): Promise<Buffer | null> {
  if (!url) return null;
  try {
    if (url.startsWith("/uploads/")) {
      const abs = storage.resolveLocal(url);
      if (abs && fs.existsSync(abs)) return fs.readFileSync(abs);
    }
    if (url.startsWith("http://") || url.startsWith("https://")) {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer());
    }
    if (fs.existsSync(url)) return fs.readFileSync(url);
  } catch {
    return null;
  }
  return null;
}

export function moneyWords(n: number, currency = "USD") {
  if (currency === "INR") return indianMoneyWords(n);
  if (!n) return "";
  const ones = ["", "ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE", "TEN", "ELEVEN", "TWELVE", "THIRTEEN", "FOURTEEN", "FIFTEEN", "SIXTEEN", "SEVENTEEN", "EIGHTEEN", "NINETEEN"];
  const tens = ["", "", "TWENTY", "THIRTY", "FORTY", "FIFTY", "SIXTY", "SEVENTY", "EIGHTY", "NINETY"];
  function chunk(num: number): string {
    if (num < 20) return ones[num];
    if (num < 100) return `${tens[Math.floor(num / 10)]} ${ones[num % 10]}`.trim();
    if (num < 1000) return `${ones[Math.floor(num / 100)]} HUNDRED ${chunk(num % 100)}`.trim();
    if (num < 1000000) return `${chunk(Math.floor(num / 1000))} THOUSAND ${chunk(num % 1000)}`.trim();
    return `${chunk(Math.floor(num / 1000000))} MILLION ${chunk(num % 1000000)}`.trim();
  }
  const prefix = currency === "USD" ? "US $ :- " : `${currency} :- `;
  return `${prefix}${chunk(Math.round(n)).replace(/\s+/g, " ").trim()}`;
}
