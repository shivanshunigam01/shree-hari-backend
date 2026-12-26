import { countersRepo, settingsRepo } from "../repos/ops.js";
import { applicationsRepo } from "../repos/applications.js";
import { proformasRepo } from "../repos/proformas.js";
import { resolveDocumentYear } from "../lib/export-rules.js";
import { HttpError } from "../lib/http.js";

export type Sequence = "invoice" | "inr_invoice" | "proforma";
const SEQUENCES: Record<Sequence, { counter: string; pattern: string }> = {
  invoice: { counter: "EXP", pattern: "invoicePattern" },
  inr_invoice: { counter: "INR", pattern: "inrPattern" },
  proforma: { counter: "PI", pattern: "proformaPattern" },
};

const write = (pattern: string, n: number, year: string) => pattern.replace("{no}", String(n)).replace("{year}", year);

/** The record that already uses a document number in the same document year. */
async function takenBy(kind: Sequence, value: string, year: string, exceptId?: string): Promise<string | null> {
  if (kind === "proforma") {
    const row = await proformasRepo.findByNumber(value, { exceptId, year });
    return row ? "another proforma" : null; // Not whose it is: it may belong to another user.
  }
  const row = await applicationsRepo.findByNumber(kind === "invoice" ? "invoice_no" : "inr_invoice_no", value, { exceptId, year });
  return row ? `application ${row.app_no}` : null;
}

/** Takes the next number, passing over any that were typed by hand already. */
async function next(kind: Sequence) {
  const { counter, pattern } = SEQUENCES[kind];
  const [year, settings] = await Promise.all([resolveDocumentYear(), settingsRepo.get() as Promise<Record<string, any>>]);
  for (let tries = 0; tries < 5000; tries++) {
    const value = write(settings[pattern], await countersRepo.next(`${counter}:${year}`), year);
    if (!(await takenBy(kind, value, year))) return value;
  }
  throw new HttpError(409, "No free number was found. Set the next number in Settings.", "CONFLICT");
}

const LABEL: Record<Sequence, string> = { invoice: "Invoice number", inr_invoice: "INR invoice number", proforma: "Proforma number" };

export const numbering = {
  application: () => applicationsRepo.nextAppNo(),
  invoice: () => next("invoice"),
  inrInvoice: () => next("inr_invoice"),
  proforma: () => next("proforma"),
  async billing() {
    const year = await resolveDocumentYear();
    const n = await countersRepo.next(`BILL:${year}`);
    return `BL-${year}-${String(n).padStart(4, "0")}`;
  },
  takenBy,
  async assertFree(kind: Sequence, value: string, year: string, exceptId?: string) {
    const other = await takenBy(kind, value, year, exceptId);
    if (other) throw new HttpError(409, `${LABEL[kind]} ${value.trim()} is already used by ${other}.`, "CONFLICT");
  },
  /** What each sequence will give next, for the Settings screen. */
  async sequences() {
    const [year, settings] = await Promise.all([resolveDocumentYear(), settingsRepo.get() as Promise<Record<string, any>>]);
    return Promise.all(
      (Object.keys(SEQUENCES) as Sequence[]).map(async (kind) => {
        const upcoming = (await countersRepo.last(`${SEQUENCES[kind].counter}:${year}`)) + 1;
        return { kind, year, next: upcoming, example: write(settings[SEQUENCES[kind].pattern], upcoming, year) };
      }),
    );
  },
  async setNext(kind: Sequence, value: number) {
    await countersRepo.set(`${SEQUENCES[kind].counter}:${await resolveDocumentYear()}`, value - 1);
  },
};
