import SafetyModule from "./SafetyModule.jsx";
import WorkerPortal from "./WorkerPortal.jsx";
// v20.20 — concrete testing progress aggregation fix
import { useState, useRef, useEffect } from "react";
import * as XLSX from "xlsx";

// ─── COLORS ───────────────────────────────────────────────────────────────────
const C = {
  bg: "#0A0F1E", card: "#111827", card2: "#161f30", border: "#1F2937",
  accent: "#F97316", blue: "#3B82F6", green: "#22C55E",
  yellow: "#EAB308", red: "#EF4444", purple: "#A855F7",
  muted: "#6B7280", text: "#F9FAFB", sub: "#9CA3AF", teal: "#14B8A6",
};
const APP_VERSION = "21.3";

// ─── SUPABASE STORAGE HELPERS ────────────────────────────────────────────────
// Calls server-side API routes which talk to Supabase.
// Data is shared across all devices and users.
function tableFor(key) {
  if (key === "concrete-data") return "concrete_data";
  if (key === "tm-data") return "tm_data";
  return "certs_data";
}
async function storageGet(key) {
  // If this module was just closed/reopened, finish its last queued write
  // before reading. Otherwise a stale read can be auto-saved over new docs.
  const pendingWrite = storageWriteQueues.get(key);
  if (pendingWrite) await pendingWrite;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`/api/data-get?table=${tableFor(key)}&_=${Date.now()}`, {
        cache: "no-store",
        headers: { "Cache-Control": "no-cache" },
      });
      if (res.ok) return await res.json();
      console.error(`storageGet failed (${res.status})`, await res.text());
    } catch (error) {
      console.error("storageGet network error", error);
    }
    if (attempt < 2) await new Promise(resolve=>setTimeout(resolve, 500*(attempt+1)));
  }
  return null;
}
// Keep one write line per dataset. Several records can be added while a file is
// being read/uploaded; without this queue, an older PATCH can finish last and
// replace newer records with an earlier snapshot.
const storageWriteQueues = new Map();

async function storageSetNow(key, value) {
  // A brief API/database hiccup should not lose a user's change. Retry the
  // same payload before reporting a failure.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch("/api/data-set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ table: tableFor(key), data: value }),
      });
      if (res.ok) return true;
      console.error(`storageSet failed (${res.status})`, await res.text());
    } catch (error) {
      console.error("storageSet network error", error);
    }
    if (attempt < 2) await new Promise(resolve=>setTimeout(resolve, 500*(attempt+1)));
  }
  return false;
}
function storageSet(key, value) {
  // Freeze the payload at the moment this save was requested. This also keeps
  // later React state changes from affecting an already-queued write.
  const snapshot = JSON.parse(JSON.stringify(value));
  const previous = storageWriteQueues.get(key) || Promise.resolve(true);
  const next = previous
    .catch(() => false)
    .then(() => storageSetNow(key, snapshot));
  storageWriteQueues.set(key, next);
  next.finally(() => {
    if (storageWriteQueues.get(key) === next) storageWriteQueues.delete(key);
  });
  return next;
}
async function storageDel(key) {
  const empty = key === "concrete-data"
    ? { tickets: [], invoices: [] }
    : key === "tm-data"
      ? { items: [], labourEntries: [], submittedWeeks: [] }
      : { certs: [] };
  return storageSet(key, empty);
}


// ─── CERT TYPES ───────────────────────────────────────────────────────────────
const CERT_TYPES = [
  "WHMIS","Fall Protection","First Aid / CPR","Confined Space Entry",
  "Aerial Lift (Scissor Lift / Boom Lift)","Telehandler / Forklift",
  "Rigging & Hoisting","Crane Signalling","Respirator Fit Testing",
  "Silica Awareness","Fire Extinguisher Training","Lockout / Tagout Awareness",
  "Traffic Control / Flagging","Power Tool Safety","Ladder Safety",
  "Scaffold Safety","Occupational Health & Safety Orientation",
  "Site-Specific Safety Orientation","Working at Heights","Propane Handling",
  "Asbestos Awareness","TDG (Transportation of Dangerous Goods)",
  "Elevated Work Platform Certification","Skid Steer / Bobcat Training",
  "Excavation / Trenching Safety","Hot Work / Fire Watch Training",
];

// ─── TRADE / SAFETY PROGRAM DOCUMENT TYPES ────────────────────────────────────
const TRADE_DOC_TYPES = [
  "WCB Clearance Letter",
  "COR Certification (or Letter Confirming Process Started)",
  "CGL Insurance Certificate",
];

const CGL_MIN_LIMIT = 5000000;
const CGL_CERT_HOLDER_LABEL = "Summer Wind Holdings Limited";
const CGL_ADDITIONAL_INSURED_LABELS = ["Summer Wind Holdings Limited", "Southwest Construction Management"];

function normEntity(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}
function isSummerWindHolding(s) {
  return normEntity(s).includes("summerwindholding");
}
function isSouthwestConstruction(s) {
  return normEntity(s).includes("southwestconstruction");
}
function parseLimit(v) {
  if (v == null) return null;
  const n = parseFloat(String(v).replace(/[^0-9.]/g, ""));
  return isNaN(n) ? null : n;
}
// Returns an array of human-readable compliance issues for a CGL doc. Empty array = compliant.
function cglComplianceFlags(doc) {
  if (doc.doc_type !== "CGL Insurance Certificate") return [];
  const flags = [];
  const limit = parseLimit(doc.per_occurrence_limit);
  if (limit == null || limit < CGL_MIN_LIMIT) {
    flags.push(`Per-occurrence limit below $5,000,000 (found: ${doc.per_occurrence_limit || "not found"})`);
  }
  if (!isSummerWindHolding(doc.certificate_holder)) {
    flags.push(`Certificate holder is not "${CGL_CERT_HOLDER_LABEL}" (found: ${doc.certificate_holder || "not found"})`);
  }
  const insuredList = Array.isArray(doc.additional_insured) ? doc.additional_insured : (doc.additional_insured ? [doc.additional_insured] : []);
  const insuredText = insuredList.join(" | ");
  if (!isSummerWindHolding(insuredText)) {
    flags.push(`"${CGL_CERT_HOLDER_LABEL}" not listed as additional insured`);
  }
  if (!isSouthwestConstruction(insuredText)) {
    flags.push(`"Southwest Construction Management" not listed as additional insured`);
  }
  return flags;
}

// ─── CONCRETE SCOPE ───────────────────────────────────────────────────────────
const SCOPE = [
  { area:"Mud Slabs",   item:"Slabs",                m3:185.0,  mpa:"20 MPa"       },
  { area:"Crane Base",  item:"Pad footings",         m3:137.7,  mpa:"35 MPa"       },
  { area:"SOG",         item:"Slabs",                m3:305.0,  mpa:"25 MPa/N-CF" },
  { area:"Foundations", item:"Wall",                 m3:287.3,  mpa:"25 MPa/F-2"  },
  { area:"Foundations", item:"Pad footings",         m3:327.6,  mpa:"25 MPa/F-2"  },
  { area:"Foundations", item:"Strip foundations",    m3:42.1,   mpa:"25 MPa/F-2"  },
  { area:"Foundations", item:"Columns",              m3:36.1,   mpa:"40 MPa/N-CF" },
  { area:"Foundations", item:"Interior walls",       m3:128.0,  mpa:"25 MPa/F-2"  },
  { area:"P2",          item:"Wall",                 m3:239.6,  mpa:"25 MPa/N-CF" },
  { area:"P2",          item:"Columns",              m3:29.9,   mpa:"40 MPa/N-CF" },
  { area:"P2",          item:"Slabs",                m3:495.5,  mpa:"35 MPa/N-CF" },
  { area:"P1",          item:"Wall",                 m3:290.2,  mpa:"35 MPa/N-CF" },
  { area:"P1",          item:"Columns",              m3:38.9,   mpa:"40 MPa/N-CF" },
  { area:"P1",          item:"Slabs",                m3:534.6,  mpa:"35 MPa/N-CF" },
  { area:"P1",          item:"Curbs",                m3:12.1,   mpa:"35 MPa/N-CF"  },
  { area:"Level 1",     item:"Wall",                 m3:51.5,   mpa:"35 MPa/N-CF" },
  { area:"Level 1",     item:"Columns",              m3:47.5,   mpa:"40 MPa/N-CF" },
  { area:"Level 1",     item:"Slabs",                m3:590.7,  mpa:"35 MPa/N-CF" },
  { area:"Level 1",     item:"Curbs",                m3:2.1,    mpa:"35 MPa/N-CF"  },
  { area:"2nd",         item:"Wall",                 m3:43.2,   mpa:"35 MPa/N-CF" },
  { area:"2nd",         item:"Columns",              m3:36.9,   mpa:"40 MPa/N-CF" },
  { area:"2nd",         item:"Slabs",                m3:390.7,  mpa:"35 MPa/N-CF" },
  { area:"3rd",         item:"Wall",                 m3:48.7,   mpa:"35 MPa/N-CF" },
  { area:"3rd",         item:"Columns",              m3:41.9,   mpa:"35 MPa/N-CF" },
  { area:"3rd",         item:"Slabs",                m3:387.6,  mpa:"35 MPa/N-CF" },
  { area:"4th",         item:"Wall",                 m3:47.7,   mpa:"35 MPa/N-CF" },
  { area:"4th",         item:"Columns",              m3:20.1,   mpa:"35 MPa/N-CF" },
  { area:"4th",         item:"Slabs",                m3:458.9,  mpa:"35 MPa/N-CF" },
  { area:"4th",         item:"Curbs",                m3:28.2,   mpa:"35 MPa/N-CF"  },
  { area:"5th",         item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"5th",         item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"5th",         item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"5th",         item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"6th",         item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"6th",         item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"6th",         item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"6th",         item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"7th",         item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"7th",         item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"7th",         item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"7th",         item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"8th",         item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"8th",         item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"8th",         item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"8th",         item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"9th",         item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"9th",         item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"9th",         item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"9th",         item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"10th",        item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"10th",        item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"10th",        item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"10th",        item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"11th",        item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"11th",        item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"11th",        item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"11th",        item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"12th",        item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"12th",        item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"12th",        item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"12th",        item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"14th",        item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"14th",        item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"14th",        item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"14th",        item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"15th",        item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"15th",        item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"15th",        item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"15th",        item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"16th",        item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"16th",        item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"16th",        item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"16th",        item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"17th",        item:"Wall",                 m3:43.1,   mpa:"35 MPa/N-CF" },
  { area:"17th",        item:"Columns",              m3:17.6,   mpa:"35 MPa/N-CF" },
  { area:"17th",        item:"Slabs",                m3:236.5,  mpa:"35 MPa/N-CF" },
  { area:"17th",        item:"Curbs",                m3:1.0,    mpa:"35 MPa/N-CF"  },
  { area:"Penthouse",   item:"Wall",                 m3:56.9,   mpa:"35 MPa/N-CF" },
  { area:"Penthouse",   item:"Columns",              m3:17.0,   mpa:"35 MPa/N-CF" },
  { area:"Penthouse",   item:"Slabs",                m3:228.9,  mpa:"35 MPa/N-CF" },
  { area:"Mech. Roof",  item:"Slabs",                m3:6.4,    mpa:"35 MPa/N-CF" },
];

const TOTAL_SCOPE_M3 = SCOPE.reduce((s,r) => s + r.m3, 0);

// ─── OCEAN COST FORECAST (all values before HST) ────────────────────────────
// Base supply rates are from Ocean quotation C25-029R2. The allowance pool is
// the estimator's admixture/miscellaneous and pumping total, scaled from the
// estimate's 9,800.93 m³ pricing quantity to the app's live concrete scope.
// No Southwest budget or internal allowance is stored or displayed here.
// Ocean's quote prices some strengths differently by exposure class. Forecasting
// keeps one representative base rate per strength, while invoice auditing below
// resolves the contractual rate from the matched ticket's project specification.
// 40 MPa was separately confirmed at $271.50/m³.
const OCEAN_BASE_RATES = { 20:205.90, 25:214.80, 35:247.20, 40:271.50 };
const OCEAN_CONTRACT_BASE_RATES = { 20:205.90, 25:214.80, 35:247.20, 40:271.50 };
const OCEAN_CONTRACT_RATES_BY_CLASS = {
  15: { N:199.20 },
  20: { N:205.90, "F-2":205.90 },
  25: { "F-2":214.80 },
  30: { N:230.40, "F-1":234.90 },
  35: { N:247.20, "C-2":258.50, "C-1":270.40 },
  40: { DEFAULT:271.50 },
};

function oceanPricingClass(value) {
  const text=String(value||"").toUpperCase().replace(/\s+/g,"");
  if(/C-?1/.test(text)) return "C-1";
  if(/C-?2/.test(text)) return "C-2";
  if(/F-?1/.test(text)) return "F-1";
  if(/F-?2/.test(text)) return "F-2";
  // The structural scope uses N-CF; Ocean's commercial quote lists that pricing
  // under its normal (N) class. Preserve N-CF in the displayed spec, but use N
  // for quote lookup.
  if(/N-?CF/.test(text)||/(?:^|\/)N(?:$|\/)/.test(text)||/\bN\b/.test(String(value||"").toUpperCase())) return "N";
  return null;
}

function oceanQuotedRate(strength, pricingClass) {
  const table=OCEAN_CONTRACT_RATES_BY_CLASS[strength];
  if(!table) return null;
  if(table.DEFAULT!=null) return table.DEFAULT;
  if(pricingClass&&table[pricingClass]!=null) return table[pricingClass];
  const unique=[...new Set(Object.values(table))];
  // If every quoted class for a strength has the same price, class ambiguity
  // cannot change the invoice result and it is safe to use that common rate.
  return unique.length===1?unique[0]:null;
}

function oceanTicketRateBasis(ticket) {
  const structuralSpec=ticket?.area&&ticket?.item?MPA_SPEC[`${ticket.area}|||${ticket.item}`]:null;
  const strength=parseMpaNum(structuralSpec||ticket?.mix_design);
  const pricingClass=oceanPricingClass(structuralSpec)||oceanPricingClass(ticket?.mix_design);
  const rate=oceanQuotedRate(strength,pricingClass);
  return {
    strength, pricingClass, rate, structuralSpec,
    location:[ticket?.area,ticket?.item].filter(Boolean).join(" — ")||null,
    quantity:parseFloat(ticket?.volume_m3)||0,
    ticketNumber:ticket?.ticket_number||null,
  };
}
const OCEAN_ESTIMATE_REFERENCE_M3 = 9800.93;
const OCEAN_ESTIMATE_ADDITIVES = 346900;
const OCEAN_ESTIMATE_PUMPING = 133577;
const OCEAN_ALLOWANCE_PER_M3 = (OCEAN_ESTIMATE_ADDITIVES + OCEAN_ESTIMATE_PUMPING) / OCEAN_ESTIMATE_REFERENCE_M3;

// Invoice replacements/rebills stay in the register for audit history, but only
// the active replacement contributes to project financials. Ocean may print a
// note such as "Rebill-C25716" rather than issuing a conventional credit memo.
function normalizeInvoiceNumber(value) {
  return String(value || "").trim().toUpperCase().replace(/\s+/g, "");
}

// Prevent re-uploading the same supplier document, including credit memos.
// Keep separate rebill document numbers distinct so corrected invoices are allowed.
function invoiceDocumentDuplicate(existing, incoming) {
  const number = normalizeInvoiceNumber(incoming?.invoice_number);
  if (!number) return false;
  const supplier = String(incoming?.supplier || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return (existing || []).some(record => {
    if (normalizeInvoiceNumber(record?.invoice_number) !== number) return false;
    const otherSupplier = String(record?.supplier || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    // Incomplete OCR supplier names must never make a duplicate slip through.
    return !supplier || !otherSupplier || supplier === otherSupplier ||
      supplier.includes(otherSupplier) || otherSupplier.includes(supplier);
  });
}

function invoiceRebillReference(invoice) {
  const explicit = normalizeInvoiceNumber(invoice?.rebill_of_invoice_number);
  if (explicit) return explicit;
  const searchable = [
    invoice?.notes,
    invoice?.filename,
    ...(invoice?.line_items || []).map(line => line?.description),
  ].filter(Boolean).join(" | ");
  const match = searchable.match(/\brebill\s*[-:#]?\s*([A-Z]+\s*[-]?\s*\d+)\b/i);
  return match ? normalizeInvoiceNumber(match[1]) : "";
}

function invoiceReplacementFingerprint(invoice) {
  const supplier = String(invoice?.supplier || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const date = String(invoice?.invoice_date || "").slice(0,10);
  const ticketNumbers = [...new Set((invoice?.ticket_numbers || []).map(ticketNumberKey).filter(Boolean))].sort();
  const volume = resolvedInvoiceVolumeM3(invoice);
  if (!supplier || !date || !ticketNumbers.length || !(volume > 0)) return "";
  return `${supplier}|${date}|${ticketNumbers.join(",")}|${volume.toFixed(2)}`;
}

function invoiceNumberSequence(value) {
  const match = normalizeInvoiceNumber(value).match(/(\d+)$/);
  return match ? parseInt(match[1],10) : 0;
}

function buildInvoiceSupersessionMap(allInvoices) {
  const map = new Map();
  const byNumber = new Map();
  (allInvoices || []).filter(inv=>!isCreditMemo(inv)).forEach(inv => {
    const number = normalizeInvoiceNumber(inv?.invoice_number);
    if (number) byNumber.set(number, inv);
  });

  // First preference: an explicit supplier rebill reference.
  (allInvoices || []).filter(inv=>!isCreditMemo(inv)).forEach(rebill => {
    const original = invoiceRebillReference(rebill);
    const replacementNumber = normalizeInvoiceNumber(rebill?.invoice_number);
    if (original && replacementNumber && original !== replacementNumber && byNumber.has(original)) {
      map.set(original, { replacement:rebill, reason:"explicit_rebill" });
    }
  });

  // Safety net for OCR misses: same supplier + invoice date + exact ticket set +
  // exact delivered volume indicates the same billed pour. Keep the later Ocean
  // invoice number active so a corrected reissue cannot double count the batch.
  const groups = new Map();
  (allInvoices || []).filter(inv=>!isCreditMemo(inv)).forEach(inv => {
    const fp = invoiceReplacementFingerprint(inv);
    if (!fp) return;
    if (!groups.has(fp)) groups.set(fp, []);
    groups.get(fp).push(inv);
  });
  groups.forEach(group => {
    const uniqueNumbers = [...new Set(group.map(inv=>normalizeInvoiceNumber(inv?.invoice_number)).filter(Boolean))];
    if (uniqueNumbers.length < 2) return;
    const winner = [...group].sort((a,b)=>{
      const seqDiff = invoiceNumberSequence(b?.invoice_number)-invoiceNumberSequence(a?.invoice_number);
      if (seqDiff) return seqDiff;
      return String(b?.added_at||"").localeCompare(String(a?.added_at||""));
    })[0];
    const winnerNumber = normalizeInvoiceNumber(winner?.invoice_number);
    group.forEach(inv => {
      const number = normalizeInvoiceNumber(inv?.invoice_number);
      if (number && number !== winnerNumber && !map.has(number)) {
        map.set(number, { replacement:winner, reason:"matching_replacement" });
      }
    });
  });
  return map;
}

// Credits are accounting adjustments, never delivery invoices or rebills.
function isCreditMemo(inv) {
  const words=[inv?.document_type,inv?.notes,inv?.filename].filter(Boolean).join(' ').toLowerCase();
  const total=Number(inv?.total_amount);
  return /credit[\s_-]*(memo|note|invoice)|creditmemo|creditnote/.test(words) || (Number.isFinite(total)&&total<0);
}
function creditGrossAmount(inv){
  const raw=Number(inv?.total_amount);
  if(Number.isFinite(raw)&&raw!==0)return Math.abs(raw);
  return Math.abs((inv?.line_items||[]).reduce((sum,line)=>sum+(Number(line?.amount)||0),0));
}
function creditNetAmount(inv){
  const rows=(inv?.line_items||[]).filter(row=>!/hst|gst|tax|total|subtotal/i.test(String(row.description||'')));
  const sum=rows.reduce((v,row)=>v+Math.abs(Number(row.amount)||0),0);
  return sum>0?sum:creditGrossAmount(inv)/1.14;
}
function referencedCreditInvoices(credit,allInvoices){
  const explicit=(credit?.credit_invoice_numbers||[]).map(normalizeInvoiceNumber);
  const body=[credit?.notes,credit?.filename,...(credit?.line_items||[]).map(row=>row.description)].filter(Boolean).join(' ');
  const references=new Set([...explicit,...(body.match(/\bC\s*[-#]?\s*\d{4,8}\b/gi)||[]).map(normalizeInvoiceNumber)]);
  references.delete(normalizeInvoiceNumber(credit?.invoice_number));
  return (allInvoices||[]).filter(inv=>!isCreditMemo(inv)&&references.has(normalizeInvoiceNumber(inv.invoice_number)));
}
// A complete reversal of an already superseded invoice is accounting evidence,
// not a second cost reduction. Require a UNIQUE original, identical supplier/date,
// matching full gross amount, and compatible delivery references when available.
// Standalone or ambiguous credit memos remain genuine deductions.
function buildSupersededReversalMap(allInvoices, supersessionMap) {
  const paired = new Map();
  const originals = (allInvoices||[]).filter(inv =>
    !isCreditMemo(inv) && supersessionMap.has(normalizeInvoiceNumber(inv.invoice_number)));
  (allInvoices||[]).filter(isCreditMemo).forEach(credit => {
    const supplier = String(credit.supplier||'').toLowerCase().replace(/[^a-z0-9]/g,'');
    const date = String(credit.invoice_date||'').slice(0,10);
    const amount = creditGrossAmount(credit);
    if (!supplier || !date || !(amount > 0)) return;
    const matches = originals.filter(original => {
      const os = String(original.supplier||'').toLowerCase().replace(/[^a-z0-9]/g,'');
      if (!os || os!==supplier || String(original.invoice_date||'').slice(0,10)!==date) return false;
      if (Math.abs(Number(original.total_amount||0)-amount)>0.03) return false;
      const ct=(credit.ticket_numbers||[]).map(ticketNumberKey).filter(Boolean);
      const ot=(original.ticket_numbers||[]).map(ticketNumberKey).filter(Boolean);
      if(ct.length && ot.length && !ct.some(t=>ot.includes(t))) return false;
      const refs=(credit.credit_invoice_numbers||[]).map(normalizeInvoiceNumber).filter(Boolean);
      if(refs.length && !refs.includes(normalizeInvoiceNumber(original.invoice_number))) return false;
      return true;
    });
    if(matches.length===1) paired.set(normalizeInvoiceNumber(credit.invoice_number),{
      original:matches[0],replacement:supersessionMap.get(normalizeInvoiceNumber(matches[0].invoice_number)).replacement
    });
  });
  return paired;
}
function invoiceResolvedByCredit(inv,credits){
  return (credits||[]).some(credit=>isCreditMemo(credit)&&Array.isArray(credit?.confirmed_invoice_numbers)&&credit.confirmed_invoice_numbers.includes(normalizeInvoiceNumber(inv.invoice_number)));
}
function invoiceMaterialLines(inv){
  return (inv?.line_items||[]).filter(line=>{const desc=String(line?.description||'');return /\b\d+\s*mpa\b/i.test(desc)&&/plain|grout|concrete|mix/i.test(desc)&&Number(line?.quantity)>0;}).map(line=>({strength:parseMpaNum(line.description),grout:/grout/i.test(line.description),qty:Number(line.quantity),desc:line.description}));
}
function ticketIsGrout(ticket){return inferredTicketUse(ticket)==='pump_priming_grout'||/grout/i.test(String(ticket?.mix_design||''));}

// Each computed finding has a stable category key and a fingerprint of the
// underlying figures. Changing an invoice/ticket figure requires fresh review.
function invoiceFindings(invoice, matching, audit, fees, rates) {
  if (isCreditMemo(invoice)) return [];
  const findings=[];
  const add=(key,label,figures,amount=null)=>{
    const signature=JSON.stringify(figures.map(v=>typeof v==='number' ? Math.round(v*10000)/10000 : v));
    findings.push({key,label,signature,amount});
  };
  matching.unmatched.forEach(num=>add(`ticket:${num}`,`Ticket ${num} not found`,[num]));
  if (matching.needsReconciliation) add('tickets:reconciliation','Delivery ticket reconciliation requires review',[matching.invoiceVolume,matching.ticketVolume,matching.materialBreakdown?.map(x=>[x.strength,x.grout,x.qty,x.ticketQty])]);
  if (matching.volumeOverbilled) add('tickets:volume','Possible volume overbilling',[matching.invoiceVolume,matching.ticketVolume]);
  const fibreDesign=fibreMixReferenceForInvoice(invoice,matching);
  if(fibreDesign?.mismatch) add(`mix:fibre:${fibreDesign.mix}`,`${fibreDesign.mix} — billed fibre exceeds reviewed dosage${fibreDesign.needsMixConfirmation?" (confirm mix)":""}`,[fibreDesign.volume,fibreDesign.billedKg,fibreDesign.expectedKg,fibreDesign.needsMixConfirmation],fibreDesign.potentialExcess);
  audit.issues.forEach(row=>add(`charge:${row.key}`,row.acceleratorNeedsDosage?`${row.label} — verify ticket dosage`:`${row.label} — extra charge`,[row.invoiceQuantity,row.ticketQuantity,row.invoiceRate,row.ticketRate,row.invoiceAmount,row.ticketAmount,row.acceleratorNeedsDosage],row.acceleratorNeedsDosage?null:row.invoiceAmount-row.ticketAmount));
  fees.filter(row=>row.mismatch).forEach((row,index)=>add(`fee:${index}:${row.label}`,row.label,[row.expected,row.billed],row.difference));
  rates.filter(row=>row.mismatch).forEach((row,index)=>add(`rate:${index}:${row.strength}`,`${row.label} — contract rate`,[row.quantity,row.contractRate,row.billedRate,row.expectedAmount,row.amount],row.difference));
  return findings;
}
function findingResolution(invoice, finding) {
  const resolution=invoice?.discrepancy_reviews?.[finding.key];
  return resolution?.signature===finding.signature ? resolution : null;
}
function openInvoiceFindings(invoice,matching,audit,fees,rates){
  return invoiceFindings(invoice,matching,audit,fees,rates).filter(f=>!findingResolution(invoice,f));
}
function invoiceAmountBeforeHst(invoice) {
  if(isCreditMemo(invoice)) return -creditNetAmount(invoice);
  const chargeLines = (invoice?.line_items || []).filter(line => {
    const description = String(line?.description || "").toLowerCase();
    return !/hst|gst|tax|invoice total|total sale|subtotal/.test(description);
  });
  const lineTotal = chargeLines.reduce((sum,line)=>sum+(parseFloat(line?.amount)||0),0);
  if (lineTotal > 0) return lineTotal;
  // Ocean's Nova Scotia invoices currently include 14% HST in total_amount.
  const invoiceTotal = parseFloat(invoice?.total_amount) || 0;
  return invoiceTotal > 0 ? invoiceTotal / 1.14 : 0;
}

function invoiceBaseConcreteBeforeHst(invoice) {
  if(isCreditMemo(invoice)) return 0;
  return (invoice?.line_items || []).reduce((sum,line) => {
    const description = String(line?.description || "").toLowerCase();
    // Ocean's base-material rows are described as "20/25/35 MPA Plain".
    // Grout is also a base material, although it was not in the original rate
    // schedule and will therefore correctly remain visible as a small variance.
    const isBaseMaterial = /(\d+)\s*mpa.*plain|grout.*plain|plain.*grout/.test(description);
    return sum + (isBaseMaterial ? (parseFloat(line?.amount)||0) : 0);
  },0);
}

// Supplier invoices do not always print a separate total-volume field. OCR can
// therefore invent or mis-add that value by counting an admixture row. Derive
// the authoritative delivered volume from only the base concrete/grout rows.
// Fall back to the extracted header value for invoice formats without itemized
// base-material lines.
function invoiceBaseMaterialVolumeM3(invoice) {
  return (invoice?.line_items || []).reduce((sum,line) => {
    const description = String(line?.description || "").toLowerCase();
    const unit = String(line?.unit || "").toLowerCase().replace(/³/g,"3");
    const quantity = parseFloat(line?.quantity) || 0;
    const hasStrength = /\b\d+(?:\.\d+)?\s*mpa\b/.test(description);
    const isBaseMaterial = hasStrength && /\b(?:plain|grout|concrete|mix)\b/.test(description);
    const isCubicMetres = !unit || /\bm\s*3\b|cubic\s*met/.test(unit);
    return sum + (isBaseMaterial && isCubicMetres ? quantity : 0);
  },0);
}

function resolvedInvoiceVolumeM3(invoice) {
  const calculated = invoiceBaseMaterialVolumeM3(invoice);
  return calculated > 0 ? calculated : (parseFloat(invoice?.total_volume_m3) || 0);
}

function oceanBaseRateForMpa(value) {
  const strength = parseMpaNum(value);
  return OCEAN_BASE_RATES[strength] || null;
}

// ─── INVOICED COST INTELLIGENCE (reporting only; does not mutate records) ──
function invoiceCostCategory(line) {
  const d=String(line?.description||'').toLowerCase();
  if(/hst|gst|\btax\b|invoice total|amount due|subtotal|total sale/.test(d)) return null;
  if(/environmental recovery|recovery fee/.test(d)) return {key:'environmental',label:'Environmental recovery fees',kind:'fee'};
  if(/waterproof|waterproofing|crystalline|xypex|kryton|krytonite|penetron/.test(d)) return {key:'waterproofing',label:'Integral waterproofing',kind:'specialty'};
  if(/\bgrout\b|pump prim/.test(d) && !/pump(?:ing)?\s*(?:fee|service)/.test(d)) return {key:'grout',label:'Grout / pump priming',kind:'grout'};
  if(/(?:\d+\s*mpa|\bconcrete\b|\bready.?mix\b)/.test(d) && /plain|concrete|mix|\d+\s*mpa/.test(d)) {
    const m=d.match(/(\d+)\s*mpa/);
    return {key:m?`mpa_${m[1]}`:'concrete_other',label:m?`${m[1]} MPa concrete`:'Concrete — unspecified',kind:'concrete'};
  }
  if(/retarder|retardant/.test(d)) return {key:'retarder',label:'Set retarder',kind:'hot'};
  if(/accelerator|accelerating|\baccel\b/.test(d)) return {key:'accelerator',label:'Accelerator',kind:'cold'};
  if(/hot water|heated water|winter heat|winter service|heat charge/.test(d)) return {key:'winter_heat',label:'Heated water / winter heat',kind:'cold'};
  if(/\bice\b|chilled water|cooling/.test(d)) return {key:'cooling',label:'Cooling / ice',kind:'hot'};
  if(/superplastic|plasticizer|plasticiser|\bsuper\s*\d/.test(d)) return {key:'plasticizer',label:'Superplasticizer',kind:'year'};
  if(/water reduc|hrwr|high range/.test(d)) return {key:'water_reducer',label:'Water reducer',kind:'year'};
  if(/fiber|fibre|tuf.strand/.test(d)) return {key:'fibre',label:'Fibre',kind:'year'};
  if(/air entrain/.test(d)) return {key:'air',label:'Air entrainment',kind:'design'};
  if(/corrosion inhibitor|shrinkage reduc|calcium|chloride|pigment|colou?r/.test(d)) return {key:'other_admixture',label:'Other admixtures',kind:'design'};
  if(/pump|pumping/.test(d)) return {key:'pumping',label:'Pumping',kind:'service'};
  if(/fuel|freight|delivery|standby|wait|small load|short load|weekend|overtime|after hours/.test(d)) return {key:'delivery_extras',label:'Delivery / service extras',kind:'service'};
  return {key:'other',label:'Other / unclassified charges',kind:'other'};
}
function invoiceCostReport(activeInvoices) {
  const rows=[];
  const grossInvoices=activeInvoices.filter(inv=>!isCreditMemo(inv));
  let gross=0, credits=0;
  grossInvoices.forEach(inv=>{
    const target=invoiceAmountBeforeHst(inv);
    gross+=target;
    const lines=(inv.line_items||[]).filter(line=>invoiceCostCategory(line)!=null && Number.isFinite(Number(line.amount)));
    const extractedTotal=lines.reduce((a,l)=>a+Number(l.amount),0);
    lines.forEach(line=>{
      const category=invoiceCostCategory(line);
      const amount=Number(line.amount)||0;
      if(!amount) return;
      rows.push({invoice:inv.invoice_number||'',date:String(inv.invoice_date||'').slice(0,10),description:String(line.description||''),category:category.key,label:category.label,kind:category.kind,quantity:Number(line.quantity)||0,unit:String(line.unit||''),amount,source:'invoice'});
    });
    const residual=Math.round((target-extractedTotal)*100)/100;
    if(Math.abs(residual)>=0.01)rows.push({invoice:inv.invoice_number||'',date:String(inv.invoice_date||'').slice(0,10),description:'Invoice total not allocated to extracted line items',category:'unallocated',label:'Unallocated / extraction difference',kind:'other',quantity:0,unit:'',amount:residual,source:'reconciliation'});
  });
  activeInvoices.filter(isCreditMemo).forEach(inv=>{
    const amount=creditNetAmount(inv);credits+=amount;
    // Keep credits as a distinct adjustment unless their category allocation is explicitly established.
    rows.push({invoice:inv.invoice_number||'',date:String(inv.invoice_date||'').slice(0,10),description:'Credit memo — category not independently allocated',category:'credits',label:'Credits — unallocated',kind:'credit',quantity:0,unit:'',amount:-amount,source:'credit'});
  });
  const categories=new Map(),months=new Map();
  rows.forEach(r=>{
    if(!categories.has(r.category))categories.set(r.category,{key:r.category,label:r.label,kind:r.kind,amount:0,quantities:{},count:0});
    const c=categories.get(r.category);c.amount+=r.amount;c.count++;
    if(r.quantity && r.unit && r.source==='invoice')c.quantities[r.unit]=(c.quantities[r.unit]||0)+r.quantity;
    const month=/^\d{4}-\d{2}$/.test(r.date.slice(0,7))?r.date.slice(0,7):'Unknown';
    if(!months.has(month))months.set(month,{month,total:0,extras:0,cold:0,hot:0,concreteM3:0});
    const m=months.get(month);m.total+=r.amount;
    if(['cold','hot','year','design','specialty'].includes(r.kind))m.extras+=r.amount;
    if(r.kind==='cold')m.cold+=r.amount;
    if(r.kind==='hot')m.hot+=r.amount;
    if(r.kind==='concrete' && /m\s*(?:3|³)|cubic/i.test(r.unit||'m3'))m.concreteM3+=r.quantity;
  });
  return {rows,categories:[...categories.values()].sort((a,b)=>a.kind.localeCompare(b.kind)||a.label.localeCompare(b.label)),months:[...months.values()].sort((a,b)=>a.month.localeCompare(b.month)),gross,credits,net:gross-credits,reconciled:rows.reduce((s,r)=>s+r.amount,0)};
}

// ─── V20 TICKET-TO-INVOICE CHARGE AUDIT ────────────────────────────────────
function normalizedChargeType(description) {
  const text=String(description||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
  if(!text) return null;
  if(/hst|gst|tax|invoice total|total sale|subtotal|amount due|environmental recovery|recovery fee/.test(text)) return null;
  if(/set retarder|retarder|retardant/.test(text)) return {key:"set_retarder",label:"Set retarder"};
  // Ocean water reducer is billed on invoices but is not printed on delivery
  // tickets, so there is no ticket-side quantity to reconcile. Keep it in the
  // invoice totals/fee math but exclude it from the ticket audit.
  if(/water reducer|water reducing|hrwr|high range/.test(text)) return null;
  // Ocean delivery tickets sometimes shorten superplasticizer to a slump
  // instruction such as "SUPER 7 / 175 MM". Treat that supplier wording as
  // the same charge so the ticket total reconciles to the invoice wording.
  if(/superplastic|plasticizer|plasticiser|\bsuper\s*\d|\bsuper\b.*\b(?:slump|mm)\b/.test(text)) return {key:"plasticizer",label:"Plasticizer"};
  if(/accelerator|accelerating|accel\b/.test(text)) return {key:"accelerator",label:"Accelerator"};
  if(/micro.*fibre|fiber|fibre/.test(text)) return {key:"fibre",label:"Fibre"};
  if(/hot water|heated water|winter heat|winter service|heat charge/.test(text)) return {key:"winter_heat",label:"Winter heat / hot water"};
  if(/ice|chilled water|cooling/.test(text)) return {key:"cooling",label:"Cooling / ice"};
  if(/air entrain|air entrainment/.test(text)) return {key:"air_entrainment",label:"Air entrainment"};
  if(/calcium|chloride/.test(text)) return {key:"calcium",label:"Calcium / chloride additive"};
  if(/corrosion inhibitor/.test(text)) return {key:"corrosion_inhibitor",label:"Corrosion inhibitor"};
  if(/shrinkage reduc/.test(text)) return {key:"shrinkage_reducer",label:"Shrinkage reducer"};
  if(/waterproof|integral waterproof/.test(text)) return {key:"waterproofing",label:"Integral waterproofing"};
  if(/colour|color|pigment/.test(text)) return {key:"colour",label:"Colour / pigment"};
  if(/pump|pumping|line pump|boom pump/.test(text)) return {key:"pumping",label:"Pumping"};
  if(/wait|standby|waiting time/.test(text)) return {key:"waiting_time",label:"Waiting / standby time"};
  if(/small load|minimum load|short load/.test(text)) return {key:"small_load",label:"Small-load charge"};
  if(/saturday|sunday|weekend|after hours|overtime/.test(text)) return {key:"after_hours",label:"After-hours / weekend charge"};
  if(/fuel|energy surcharge/.test(text)) return {key:"fuel_surcharge",label:"Fuel / energy surcharge"};
  if(/delivery|freight|haul/.test(text)) return {key:"delivery",label:"Delivery / freight"};
  const mpa=text.match(/(\d+)\s*mpa/);
  if(mpa) return {key:`concrete_${mpa[1]}_mpa`,label:`${mpa[1]} MPa concrete`};
  // Unknown billable rows are still audited. Exact normalized wording keeps
  // unrelated charges from being combined while surfacing invoice-only items.
  const generic=text.replace(/\b\d+(?:\.\d+)?\b/g," ").replace(/\s+/g," ").trim();
  return generic?{key:`other_${generic.replace(/\s+/g,"_")}`,label:String(description||"Other charge").trim()}:null;
}

// Ocean delivery slips list the m³ receiving a specified accelerator dose
// (for example "2L NON CHLORIDE ACCELERATOR" at 7.65 m³). Invoices bill
// litres, so convert ticket m³ x L/m³ before comparing quantities.
function acceleratorTicketLitres(line) {
  const unit=String(line?.unit||"").toLowerCase().replace(/\s+/g,"");
  const qty=Number(line?.quantity);
  if(!Number.isFinite(qty)) return null;
  if(/^(?:l|lt|ltr|litre|litres|liter|liters)$/.test(unit)) return qty;
  if(!/(?:m3|m³|cu\.?m|cubicmet(?:er|re)s?)/.test(unit)) return null;
  const description=String(line?.description||"");
  // Supplier markings: "2L NON CHLORIDE ACCELERATOR", "4 L/M3 accelerator".
  const dose=description.match(/(?:^|[^\d])([0-9]+(?:\.[0-9]+)?)\s*(?:l|lt|litres?|liters?)(?:\s*\/\s*(?:m3|m³))?/i);
  const litresPerM3=dose?Number(dose[1]):null;
  return Number.isFinite(litresPerM3)&&litresPerM3>0&&litresPerM3<=30?qty*litresPerM3:null;
}

function auditLineItems(lines,{ticketSide=false}={}) {
  const totals={};
  (lines||[]).forEach(line=>{
    const type=normalizedChargeType(line?.description);
    if(!type) return;
    const quantity=parseFloat(line?.quantity);
    const unitPrice=parseFloat(line?.unit_price);
    const amount=parseFloat(line?.amount);
    if(!totals[type.key]) totals[type.key]={...type,quantity:0,amount:0,unit:String(line?.unit||"").trim(),unitPrices:[],hasQuantity:false,hasAmount:false,unverifiedDosage:false,lines:[]};
    if(Number.isFinite(quantity)){
      // Ocean bills set retarder in metre-hours: 1-hour retarder uses the
      // delivered metres once; 2-hour retarder uses them twice, etc. Invoice
      // quantities are already converted, so apply the multiplier only to
      // delivery-ticket rows.
      const hourMatch=String(line?.description||"").match(/(\d+(?:\.\d+)?)\s*(?:hour|hr)\b/i);
      const billingMultiplier=ticketSide&&type.key==="set_retarder"&&hourMatch?parseFloat(hourMatch[1]):1;
      if(ticketSide&&type.key==="accelerator") {
        const litres=acceleratorTicketLitres(line);
        if(litres==null) totals[type.key].unverifiedDosage=true;
        else {totals[type.key].quantity+=litres;totals[type.key].hasQuantity=true;totals[type.key].unit="LT";}
      } else {
        totals[type.key].quantity+=quantity*(Number.isFinite(billingMultiplier)&&billingMultiplier>0?billingMultiplier:1);
        totals[type.key].hasQuantity=true;
      }
    }
    if(Number.isFinite(unitPrice)) totals[type.key].unitPrices.push(unitPrice);
    if(Number.isFinite(amount)){totals[type.key].amount+=amount;totals[type.key].hasAmount=true;}
    if(!totals[type.key].unit&&line?.unit) totals[type.key].unit=String(line.unit).trim();
    totals[type.key].lines.push(line);
  });
  return totals;
}

// Fibre is sometimes present on physical Ocean slips but incompletely saved in
// historical charge_items. Only infer missing fibre when *multiple distinct*
// saved tickets provide consistent kg/m³ evidence AND the invoiced kg agrees.
// The inferred quantity is explicitly labelled and does not create a fictional
// ticket price/amount. Without this evidence, retain the original warning.
function supportedFibreReconciliation(invoice, matchedTickets, invoiceFibre) {
  const delivered=(matchedTickets||[]).filter(ticket=>
    isStructuralTicket(ticket) && Number(ticket?.volume_m3)>0);
  if (delivered.length<3 || !invoiceFibre?.hasQuantity || invoiceFibre.quantity<=0) return null;
  const observations=delivered.map(ticket=>{
    const fibre=(ticket?.charge_items||[]).filter(item=>normalizedChargeType(item?.description)?.key==='fibre');
    const kg=fibre.reduce((sum,item)=>sum+(Number(item?.quantity)||0),0);
    return {ticket,kg,volume:Number(ticket.volume_m3)};
  });
  const supported=observations.filter(row=>row.kg>0 && row.volume>0);
  // At least two independent ticket quantities; one OCR error is insufficient.
  if(supported.length<2) return null;
  const dosages=supported.map(row=>row.kg/row.volume);
  const dosage=dosages.reduce((sum,v)=>sum+v,0)/dosages.length;
  if(!Number.isFinite(dosage)||dosage<=0 || dosages.some(v=>Math.abs(v-dosage)>Math.max(0.02,dosage*0.015))) return null;
  const missing=observations.filter(row=>row.kg<=0);
  if(!missing.length) return null;
  const predicted=supported.reduce((sum,row)=>sum+row.kg,0)+missing.reduce((sum,row)=>sum+row.volume*dosage,0);
  const tolerance=Math.max(0.10,invoiceFibre.quantity*0.005);
  if(Math.abs(predicted-invoiceFibre.quantity)>tolerance) return null;
  return {predicted,dosage,observed:supported.length,inferred:missing.length};
}

// Reviewed mix references are intentionally conservative. Add additional mixes
// only after their reviewed design and effective date are independently verified.
const REVIEWED_FIBRE_MIXES = Object.freeze({
  S25P20: {supplier:"Ocean",kgPerM3:1.8,effectiveFrom:"2026-10-05",reference:"Reviewed S25P20 mix design (CBCL, Oct 2026)"}
});
function fibreMixReferenceForInvoice(invoice,matching){
  if(isCreditMemo(invoice)||matching?.needsReconciliation) return null;
  if(!/ocean/i.test(String(invoice?.supplier||""))) return null;
  if(String(invoice?.invoice_date||"").slice(0,10)<REVIEWED_FIBRE_MIXES.S25P20.effectiveFrom) return null;
  const materials=invoiceMaterialLines(invoice).filter(row=>!row.grout);
  if(materials.length!==1||materials[0].strength!==25) return null;
  const tickets=(matching?.ticketsOnInvoice||[]).filter(t=>isStructuralTicket(t)&&!ticketIsGrout(t));
  if(!tickets.length||tickets.some(t=>!Number.isFinite(Number(t.volume_m3))||Number(t.volume_m3)<=0)) return null;
  // Delivery-ticket OCR and older saved tickets often contain "25 MPa plain"
  // instead of the supplier's complete S25P20 product code. Never silently
  // skip the invoice fibre check when the mix code is absent. A strength-only
  // match is PROVISIONAL, and needs manual confirmation rather than approval.
  const exactMix=tickets.every(t=>/(?:^|\W)S25P20(?:\W|$)/i.test(String(t.mix_design||"")));
  const inconsistent=tickets.some(t=>{
    if(ticketIsGrout(t)) return true;
    const mix=String(t.mix_design||"").trim();
    const strength=parseMpaNum(mix);
    // Known different strength or positively identified different supplier mix
    // is not evidence of S25P20. Unknown codes remain unverified.
    if(strength!=null && strength!==25) return true;
    if(/\bS\d{2}P\d{2}\b/i.test(mix)&&!/\bS25P20\b/i.test(mix)) return true;
    return false;
  });
  if(inconsistent) return null;
  // If the invoice is exclusively 25 MPa plain concrete with fully matched
  // delivery volume, still show a PROVISIONAL fibre reference check when the
  // tickets have missing or strength-only mix identifiers. Never call this
  // proof that the supplied concrete was S25P20.
  const needsMixConfirmation=!exactMix;
  const delivered=tickets.reduce((sum,t)=>sum+Number(t.volume_m3),0);
  if(Math.abs(delivered-materials[0].qty)>0.06) return null;
  const fibre=auditLineItems(invoice?.line_items).fibre;
  if(!fibre?.hasQuantity||fibre.quantity<=0||fibre.lines.length!==1) return null;
  const ref=REVIEWED_FIBRE_MIXES.S25P20;
  const billed=fibre.quantity/materials[0].qty;
  const expected=materials[0].qty*ref.kgPerM3;
  const excessKg=fibre.quantity-expected;
  const unitPrice=fibre.unitPrices.length===1?fibre.unitPrices[0]:null;
  return {mix:"S25P20",reference:ref.reference,needsMixConfirmation,volume:materials[0].qty,expectedDosage:ref.kgPerM3,billedDosage:billed,expectedKg:expected,billedKg:fibre.quantity,excessKg,
    potentialExcess:excessKg>0&&unitPrice!=null?excessKg*unitPrice:null,
    mismatch:excessKg>Math.max(0.10,expected*0.005),
    belowReference:excessKg< -Math.max(0.10,expected*0.005)};
}

function invoiceChargeAudit(invoice,matchedTickets) {
  const currentAudit=Number(invoice?.audit_version)>=20&&(matchedTickets||[]).length>0&&(matchedTickets||[]).every(ticket=>Number(ticket?.audit_version)>=20);
  if(!currentAudit) return {comparisons:[],issues:[],warnings:[]};
  const invoiceTotals=auditLineItems(invoice?.line_items);
  const ticketTotals=auditLineItems((matchedTickets||[]).flatMap(ticket=>ticket?.charge_items||[]),{ticketSide:true});
  const keys=new Set([...Object.keys(invoiceTotals),...Object.keys(ticketTotals)]);
  const fibreInference=supportedFibreReconciliation(invoice,matchedTickets,invoiceTotals.fibre);
  const comparisons=[...keys].map(key=>{
    const empty={key,label:key,quantity:0,amount:0,unit:"",unitPrices:[],hasQuantity:false,hasAmount:false,lines:[]};
    const inv=invoiceTotals[key]||{...empty,label:ticketTotals[key]?.label||key};
    const tkt=ticketTotals[key]||{...empty,label:inv.label};
    const inferredFibre=key==='fibre'?fibreInference:null;
    const fibreTicketRows=key==='fibre'?(matchedTickets||[]).filter(t=>isStructuralTicket(t)&&!ticketIsGrout(t)&&Number(t.volume_m3)>0):[];
    const missingFibreTickets=key==='fibre'&&fibreTicketRows.some(t=>!(t.charge_items||[]).some(c=>normalizedChargeType(c.description)?.key==='fibre'&&Number(c.quantity)>0));
    const effectiveTicketQuantity=inferredFibre?inferredFibre.predicted:tkt.quantity;
    const difference=inv.quantity-effectiveTicketQuantity;
    const tolerance=Math.max(0.05,Math.abs(tkt.quantity)*0.005);
    const invoiceRate=inv.unitPrices.length?inv.unitPrices[0]:null;
    const ticketRate=tkt.unitPrices.length?tkt.unitPrices[0]:null;
    // This is an overbilling audit. Lower invoice quantities, rates or amounts
    // are intentionally not flagged.
    const acceleratorNeedsDosage=key==='accelerator'&&tkt.unverifiedDosage;
    const quantityMismatch=!missingFibreTickets&&!acceleratorNeedsDosage&&inv.hasQuantity&&tkt.hasQuantity&&difference>tolerance;
    const rateMismatch=invoiceRate!=null&&ticketRate!=null&&(invoiceRate-ticketRate)>0.01;
    // Ticket-side amounts are incomplete for inferred fibre, so don't compare
    // an entire invoice charge with a handful of OCR-extracted ticket amounts.
    const amountMismatch=!missingFibreTickets&&!inferredFibre&&!acceleratorNeedsDosage&&inv.hasAmount&&tkt.hasAmount&&(inv.amount-tkt.amount)>0.02;
    const unsupportedInvoiceCharge=inv.lines.length>0&&tkt.lines.length===0;
    return {key,label:inv.label,invoiceQuantity:inv.quantity,ticketQuantity:effectiveTicketQuantity,recordedTicketQuantity:tkt.quantity,inferredFibre,missingFibreTickets,acceleratorNeedsDosage,difference,unit:key==='accelerator'?'LT':(inv.unit||tkt.unit||""),unitPrice:invoiceRate,invoiceRate,ticketRate,invoiceAmount:inv.amount,ticketAmount:tkt.amount,hasInvoiceQuantity:inv.hasQuantity,hasTicketQuantity:tkt.hasQuantity,hasTicketData:tkt.lines.length>0,unsupportedInvoiceCharge,quantityMismatch,rateMismatch,amountMismatch,mismatch:quantityMismatch||rateMismatch||amountMismatch,needsSupport:unsupportedInvoiceCharge};
  });
  // Only show rows with data on both sides. Missing historical extraction is
  // not an invoice condition and should never appear as a warning.
  const comparable=comparisons.filter(row=>row.hasTicketData&&invoiceTotals[row.key]?.lines?.length>0);
  return {comparisons:comparable,issues:comparable.filter(row=>row.mismatch||row.acceleratorNeedsDosage),warnings:[]};
}

function invoiceCalculatedChecks(invoice) {
  if(Number(invoice?.audit_version)<20||isCreditMemo(invoice)) return [];
  const lines=invoice?.line_items||[];
  const feeLines=lines.filter(line=>/environmental recovery|recovery fee/i.test(String(line?.description||"")));
  if(!feeLines.length) return [];
  const rateCandidates=feeLines.map(line=>{
    const description=String(line?.description||"");
    const pctMatch=description.match(/(\d+(?:\.\d+)?)\s*%/);
    if(pctMatch) return parseFloat(pctMatch[1])/100;
    const unitRate=parseFloat(line?.unit_price);
    return unitRate>0&&unitRate<1?unitRate:null;
  }).filter(rate=>rate!=null);
  if(!rateCandidates.length) return [];
  const rate=rateCandidates[0];
  const billed=feeLines.reduce((sum,line)=>sum+(parseFloat(line?.amount)||0),0);
  const base=lines.reduce((sum,line)=>{
    const text=String(line?.description||"").toLowerCase();
    if(/environmental recovery|recovery fee|hst|gst|tax|invoice total|total sale|subtotal|amount due/.test(text)) return sum;
    return sum+(parseFloat(line?.amount)||0);
  },0);
  const expected=base*rate;
  const difference=billed-expected;
  return [{label:`Environmental Recovery Fees (${(rate*100).toFixed(2)}% total)`,billed,expected,difference,mismatch:difference>0.02}];
}

// Specialty pump grout is not priced in Ocean quotation C25-029R2.
// Use the earliest active invoice for the SAME grout strength as a historical
// observed-price baseline; it is not represented as a contractual agreed rate.
function oceanGroutRateBaselines(activeInvoices) {
  const rows=[];
  (activeInvoices||[]).filter(inv=>!isCreditMemo(inv)&&String(inv?.supplier||'').toLowerCase().includes('ocean')).forEach(inv=>{
    (inv?.line_items||[]).forEach(line=>{
      const description=String(line?.description||'');
      if(!/\bgrout\b/i.test(description)) return;
      const strength=parseMpaNum(description);
      const quantity=Number(line?.quantity),amount=Number(line?.amount),printed=Number(line?.unit_price);
      if(!(strength>0)||!(quantity>0)) return;
      const rate=printed>0?printed:(Number.isFinite(amount)&&amount>0?amount/quantity:null);
      if(!(rate>0)) return;
      const date=String(inv?.invoice_date||'').slice(0,10);
      if(!/^20\d{2}-\d{2}-\d{2}$/.test(date)) return;
      rows.push({strength,rate,date,invoiceNumber:String(inv?.invoice_number||'')});
    });
  });
  rows.sort((a,b)=>a.date.localeCompare(b.date)||a.invoiceNumber.localeCompare(b.invoiceNumber));
  const result={};
  rows.forEach(row=>{if(!result[row.strength]) result[row.strength]=row;});
  return result;
}

function invoiceContractRateChecks(invoice,matchedTickets=[],contractRates=OCEAN_CONTRACT_BASE_RATES,groutBaselines={}) {
  if(Number(invoice?.audit_version)<20||isCreditMemo(invoice)) return [];
  if(!String(invoice?.supplier||"").toLowerCase().includes("ocean")) return [];
  return (invoice?.line_items||[]).flatMap(line=>{
    const description=String(line?.description||"");
    const strengthMatch=description.match(/(\d+)\s*mpa/i);
    if(!strengthMatch||!/plain|concrete|mix/i.test(description)) return [];
    const strength=parseInt(strengthMatch[1]);
    const quantity=parseFloat(line?.quantity);
    const printedRate=parseFloat(line?.unit_price);
    const amount=parseFloat(line?.amount);
    const billedRate=Number.isFinite(printedRate)?printedRate:(Number.isFinite(quantity)&&quantity!==0&&Number.isFinite(amount)?amount/quantity:null);

    // Grout is a separate pump-priming material. Never apply a structural
    // foundation rate based on its ticket area. Compare only like MPa grout.
    if(/\bgrout\b/i.test(description)) {
      const baseline=groutBaselines[strength];
      const baselineRate=baseline?.rate??null;
      const difference=baselineRate!=null&&Number.isFinite(amount)&&Number.isFinite(quantity)?amount-quantity*baselineRate:null;
      const rateMismatch=baselineRate!=null&&billedRate!=null&&billedRate-baselineRate>0.01;
      const amountMismatch=difference!=null&&difference>0.02;
      return [{
        label:`${strength} MPa grout — historical rate`,strength,
        contractRate:baselineRate,billedRate,quantity,amount,
        expectedAmount:baselineRate!=null&&Number.isFinite(quantity)?quantity*baselineRate:null,
        difference,missingContractRate:baselineRate==null,rateMismatch,amountMismatch,
        mismatch:rateMismatch||amountMismatch,pricingBasis:[],
        rateBasisLabel:baseline?`First recorded ${strength} MPa grout: ${baseline.invoiceNumber} (${baseline.date}) · observed rate, not a quoted contract rate`:`No earlier readable ${strength} MPa grout rate recorded`,
        resolvedFromTickets:false,
      }];
    }

    // Resolve the quote basis from the actual matched delivery tickets. This is
    // important for strengths such as 35 MPa where Ocean quoted different rates
    // for N, C-2 and C-1 exposure classes.
    const candidateTickets=(matchedTickets||[]).filter(ticket=>{
      if(!isStructuralTicket(ticket)) return false;
      return parseMpaNum(ticket?.mix_design)===strength;
    });
    const ticketBases=candidateTickets.map(oceanTicketRateBasis).filter(basis=>basis.rate!=null&&basis.quantity>0);
    const resolvedQuantity=ticketBases.reduce((sum,basis)=>sum+basis.quantity,0);
    const canUseTicketBasis=ticketBases.length>0&&(!Number.isFinite(quantity)||Math.abs(resolvedQuantity-quantity)<0.51);

    let contractRate=null, expectedAmount=null, pricingBasis=[], rateBasisLabel="";
    if(canUseTicketBasis){
      expectedAmount=ticketBases.reduce((sum,basis)=>sum+basis.quantity*basis.rate,0);
      contractRate=resolvedQuantity>0?expectedAmount/resolvedQuantity:null;
      const grouped=new Map();
      ticketBases.forEach(basis=>{
        const key=`${basis.structuralSpec||`${strength} MPa`}|${basis.rate}`;
        if(!grouped.has(key)) grouped.set(key,{spec:basis.structuralSpec||`${strength} MPa`,pricingClass:basis.pricingClass,rate:basis.rate,quantity:0,locations:new Set(),tickets:[]});
        const row=grouped.get(key);
        row.quantity+=basis.quantity;
        if(basis.location) row.locations.add(basis.location);
        if(basis.ticketNumber) row.tickets.push(basis.ticketNumber);
      });
      pricingBasis=[...grouped.values()].map(row=>({...row,locations:[...row.locations]}));
      rateBasisLabel=pricingBasis.length===1
        ? `${pricingBasis[0].spec}${pricingBasis[0].pricingClass?` → Ocean ${pricingBasis[0].pricingClass}`:""}`
        : `Mixed project classes (${pricingBasis.map(row=>row.spec).join(", ")})`;
    } else {
      // Safe fallback only when the quote has one unambiguous price for the
      // strength (or the separately confirmed 40 MPa rate). Never assume the N
      // price for an ambiguous 35 MPa line if ticket coding is unavailable.
      contractRate=oceanQuotedRate(strength,null);
      if(contractRate==null&&contractRates?.[strength]!=null&&strength!==35) contractRate=contractRates[strength];
      expectedAmount=Number.isFinite(quantity)&&contractRate!=null?quantity*contractRate:null;
      rateBasisLabel=contractRate!=null?`${strength} MPa quoted rate`:"Exposure class could not be resolved from matched tickets";
    }

    const difference=Number.isFinite(amount)&&expectedAmount!=null?amount-expectedAmount:null;
    const rateMismatch=billedRate!=null&&contractRate!=null&&(billedRate-contractRate)>0.01;
    const amountMismatch=difference!=null&&difference>0.02;
    const missingContractRate=contractRate==null;
    return [{
      label:`${strength} MPa concrete`,strength,contractRate,billedRate,quantity,amount,expectedAmount,difference,
      missingContractRate,rateMismatch,amountMismatch,mismatch:!missingContractRate&&(rateMismatch||amountMismatch),
      pricingBasis,rateBasisLabel,resolvedFromTickets:canUseTicketBasis,
    }];
  });
}

function observedOceanRate(invoices,strength) {
  const candidates=[];
  (invoices||[]).forEach(invoice=>{
    if(!String(invoice?.supplier||"").toLowerCase().includes("ocean")) return;
    (invoice?.line_items||[]).forEach(line=>{
      const description=String(line?.description||"");
      const match=description.match(/(\d+)\s*mpa/i);
      if(!match||parseInt(match[1])!==strength||!/plain|concrete|mix/i.test(description)) return;
      const quantity=parseFloat(line?.quantity),amount=parseFloat(line?.amount),printed=parseFloat(line?.unit_price);
      const rate=Number.isFinite(printed)?printed:(Number.isFinite(quantity)&&quantity!==0&&Number.isFinite(amount)?amount/quantity:null);
      if(rate!=null&&rate>0) candidates.push({rate,date:String(invoice.invoice_date||"9999-99-99"),invoice_number:invoice.invoice_number||"—"});
    });
  });
  candidates.sort((a,b)=>a.date.localeCompare(b.date)||String(a.invoice_number).localeCompare(String(b.invoice_number)));
  return candidates[0]||null;
}

// ─── PUMP BUDGET ──────────────────────────────────────────────────────────────
const PUMP_BUDGET = [
  { category: "Mud Slabs",          volume_m3: 185.00,   hours: 6.16   },
  { category: "Foundations",        volume_m3: 785.00,   hours: 39.25  },
  { category: "Slab on Grade",      volume_m3: 305.00,   hours: 19.04  },
  { category: "Sus Slabs up to L6", volume_m3: 166.55,   hours: 33.31  },
  { category: "Verticals up to L6", volume_m3: 1102.00,  hours: 92.0   },
];
const PUMP_CATEGORIES = PUMP_BUDGET.map(r => r.category);
const TOTAL_PUMP_BUDGET_M3 = PUMP_BUDGET.reduce((s,r) => s + r.volume_m3, 0);
const TOTAL_PUMP_BUDGET_HOURS = PUMP_BUDGET.reduce((s,r) => s + r.hours, 0);
const M3_TO_YD3 = 1.30795;
const TICKET_USES = [
  { value:"structural", label:"Structural Concrete" },
  { value:"pump_priming_grout", label:"Pump / Priming Grout" },
  { value:"misc_non_structural", label:"Miscellaneous / Non-Structural" },
];
const TICKET_USE_VALUES = new Set(TICKET_USES.map(option=>option.value));

function ticketUse(ticket) {
  return TICKET_USE_VALUES.has(ticket?.ticket_use) ? ticket.ticket_use : "structural";
}
function ticketUseLabel(ticket) {
  return TICKET_USES.find(option=>option.value===ticketUse(ticket))?.label || "Structural Concrete";
}
function isStructuralTicket(ticket) {
  return ticketUse(ticket) === "structural";
}
function inferredTicketUse(ticket) {
  const text = [
    ticket?.mix_design,
    ticket?.notes,
    ...(ticket?.charge_items || []).map(line=>line?.description),
  ].filter(Boolean).join(" ").toLowerCase();
  if (/\bgrout\b/.test(text) && ticket?.ticket_use !== "misc_non_structural") return "pump_priming_grout";
  return TICKET_USE_VALUES.has(ticket?.ticket_use) ? ticket.ticket_use : "structural";
}
// Files are base64 encoded before being sent through the serverless API, which
// adds roughly 33% to their size. Keep raw files below 3 MB to stay safely
// under the request-body limit.
const MAX_API_FILE_BYTES = 3 * 1024 * 1024;
const AREAS = [...new Set(SCOPE.map(r => r.area))];
// Drawing-specific elements retain their own mix specs and roll up to the
// existing planned allowance for the selected area.
const FOUNDATION_WALL_AREAS = ["Foundations", "P2", "P1", "Level 1"];
const SHEAR_WALL_AREAS = SCOPE.filter(row => row.item === "Wall").map(row => row.area);
const DRAWING_ELEMENTS = {
  "Shear Wall": { areas: SHEAR_WALL_AREAS, scopeItem: "Wall", mpa: "35 MPa/N-CF" },
  "Foundation Wall / Frost Wall": { areas: FOUNDATION_WALL_AREAS, scopeItem: "Wall", mpa: "25 MPa/F-2" },
  "Shear Wall - Integral with Foundation Wall": { areas: FOUNDATION_WALL_AREAS, scopeItem: "Wall", mpa: "25 MPa/F-2" },
  "Column - Integral with Foundation Wall": { areas: FOUNDATION_WALL_AREAS, scopeItem: "Columns", mpa: "25 MPa/F-2" },
};
const ITEMS = [...new Set([...SCOPE.map(row => row.item), ...Object.keys(DRAWING_ELEMENTS)])];
const MPA_SPEC = {};
SCOPE.forEach(row => { MPA_SPEC[`${row.area}|||${row.item}`] = row.mpa; });
Object.entries(DRAWING_ELEMENTS).forEach(([item, definition]) => {
  definition.areas.forEach(area => { MPA_SPEC[`${area}|||${item}`] = definition.mpa; });
});

function ticketScopeItem(item) {
  return DRAWING_ELEMENTS[item]?.scopeItem || item || "";
}

function parseMpaNum(str) {
  if (!str) return null;
  const s = String(str);
  // Match "35 MPa", "35MPa", "35MPA" etc
  const m = s.match(/(\d+)\s*[Mm][Pp][Aa]/);
  if (m) return parseInt(m[1]);
  // Match supplier product codes such as Q35NA1A, Q25NB1A, and Ocean's
  // S20P20. The first number after Q/S is the concrete strength; the later
  // number may be aggregate size and must not be used as the MPa value.
  const productCode = s.match(/[QqSs](\d+)[A-Za-z]/);
  if (productCode) return parseInt(productCode[1]);
  // Match plain number
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}
function checkMpaMismatch(ticket) {
  if (!isStructuralTicket(ticket)) return null;
  if (!ticket.area || !ticket.item || !ticket.mix_design) return null;
  const key = `${ticket.area}|||${ticket.item}`;
  const specStr = MPA_SPEC[key];
  if (!specStr) return null;
  const specNum = parseMpaNum(specStr);
  const ticketNum = parseMpaNum(ticket.mix_design);
  if (!specNum || !ticketNum) return null;
  // A higher-strength mix meets or exceeds the specified compressive strength.
  // Only warn when the delivered ticket strength is below the specification.
  if (ticketNum < specNum) return { specMpa: specStr, ticketMpa: ticket.mix_design };
  return null;
}

function validItemsForArea(area) {
  return ITEMS.filter(item => MPA_SPEC[`${area}|||${item}`]);
}
function ticketCodingIssue(ticket) {
  if (!(parseFloat(ticket.volume_m3)>0)) return null;
  if (!isStructuralTicket(ticket)) {
    if (!parseMpaNum(ticket.mix_design)) return "mix design / MPa";
    return null;
  }
  if (!ticket.area) return "area";
  if (!ticket.item) return "element";
  if (!MPA_SPEC[`${ticket.area}|||${ticket.item}`]) return "valid area/element combination";
  if (!parseMpaNum(ticket.mix_design)) return "mix design / MPa";
  return null;
}

// v17 data correction: Ocean's July 27 invoice combined the crane-base pour
// with four 20 MPa mud-slab loads. Earlier versions assigned the whole batch
// to Crane Base. Keep this migration deliberately narrow so user-confirmed
// locations on unrelated tickets are never overwritten.
const V17_MUD_SLAB_TICKETS = new Set(["251787", "251790", "251793", "251795"]);
function migrateConcreteTicketsV17(allTickets) {
  let changed = false;
  const tickets = (allTickets || []).map(ticket => {
    const ticketNo = String(ticket.ticket_number || "").replace(/\D/g, "");
    const isJuly27MudSlab = ticket.date === "2026-07-27" && V17_MUD_SLAB_TICKETS.has(ticketNo);
    if (isJuly27MudSlab && (ticket.area !== "Mud Slabs" || ticket.item !== "Slabs")) {
      changed = true;
      return { ...ticket, area:"Mud Slabs", item:"Slabs", _v17_location_corrected:true };
    }
    // The crane-base pour is tracked as interior foundations. Versions 17.1
    // and 17.2 incorrectly changed these saved tickets to Slabs; reverse that
    // correction without changing ticket quantities or mix data.
    if (ticket.area === "Crane Base" && ticket.item !== "Pad footings") {
      changed = true;
      return { ...ticket, item:"Pad footings", _v17_location_corrected:true };
    }
    if (ticket.area === "Mud Slabs" && ticket.item !== "Slabs") {
      changed = true;
      return { ...ticket, item:"Slabs", _v17_location_corrected:true };
    }
    return ticket;
  });
  return { tickets, changed };
}

// v19.5 scope correction: the estimator's 327.60 m³ line is Pad Footings,
// not a raft, and the 128.00 m³ line is Interior Walls. Existing August 17
// and August 20 records were saved under the old broad "Interior foundations"
// label; move only Foundations-area records to Pad footings. Crane Base remains
// its own area, but its foundation type is also correctly labelled Pad footings.
function migrateFoundationScopeV195(allTickets) {
  let changed=false;
  const tickets=(allTickets||[]).map(ticket=>{
    if(ticket.area==="Foundations" && (ticket.item==="Interior foundations" || ticket.item==="Raft")){
      changed=true;
      return {...ticket,item:"Pad footings",_v195_foundation_scope_corrected:true};
    }
    return ticket;
  });
  return {tickets,changed};
}

// A pump slip is the authoritative record of pumped volume and hours. Some
// older scans also copied the delivered volume onto every concrete docket,
// which counted the same pour once on the delivery tickets and again on the
// pump slip. When a standalone pump slip exists for a date, retain its values
// and remove the duplicated pumping fields from that date's delivery tickets.
function isStandalonePumpSlip(ticket) {
  return (parseFloat(ticket?.pump_volume_m3) || 0) > 0 &&
    !(parseFloat(ticket?.volume_m3) > 0);
}
function migratePumpSlipAuthority(allTickets) {
  const source = allTickets || [];
  const authoritativeDates = new Set(
    source.filter(isStandalonePumpSlip).map(ticket=>String(ticket.date||"")).filter(Boolean)
  );
  let changed = false;
  const tickets = source.map(ticket => {
    const hasDuplicatePumpData = authoritativeDates.has(String(ticket.date||"")) &&
      (parseFloat(ticket.volume_m3) > 0) &&
      ((parseFloat(ticket.pump_volume_m3)||0) > 0 ||
       (parseFloat(ticket.pump_hours_charged)||0) > 0 ||
       (parseFloat(ticket.pump_cost)||0) > 0);
    if (!hasDuplicatePumpData) return ticket;
    changed = true;
    return {
      ...ticket,
      _superseded_pump_data: {
        pump_volume_m3: ticket.pump_volume_m3 ?? null,
        pump_cost: ticket.pump_cost ?? null,
        pump_hours_worked: ticket.pump_hours_worked ?? null,
        pump_travel_hours: ticket.pump_travel_hours ?? null,
        pump_hours_charged: ticket.pump_hours_charged ?? null,
        pump_category: ticket.pump_category ?? null,
      },
      pump_volume_m3: null,
      pump_cost: null,
      pump_hours_worked: null,
      pump_travel_hours: null,
      pump_hours_charged: null,
      pump_category: null,
      _pump_replaced_by_slip: true,
    };
  });
  return { tickets, changed };
}

// Keep OCR date mistakes (for example 2026/07/20 becoming 2020-07-26)
// out of the permanent ticket log. The filename is a useful second source
// because site scans are commonly named for the pour date.
function dateFromFilename(name) {
  const s = String(name || "").replace(/\.[^.]+$/, "");
  const months = {jan:1,january:1,feb:2,february:2,mar:3,march:3,apr:4,april:4,may:5,jun:6,june:6,jul:7,july:7,aug:8,august:8,sep:9,september:9,oct:10,october:10,nov:11,november:11,dec:12,december:12};
  const named = s.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})[ ,_-]+(20\d{2})\b/i);
  if (named) return `${named[3]}-${String(months[named[1].toLowerCase()]).padStart(2,"0")}-${String(+named[2]).padStart(2,"0")}`;
  const numeric = s.match(/\b(20\d{2})[-_. ](\d{1,2})[-_. ](\d{1,2})\b/);
  if (numeric) return `${numeric[1]}-${numeric[2].padStart(2,"0")}-${numeric[3].padStart(2,"0")}`;
  return null;
}
function normalizeTicketDate(value, fileName) {
  const fallback = dateFromFilename(fileName);
  const m = String(value || "").match(/^(\d{4})[-/]([01]?\d)[-/]([0-3]?\d)$/);
  if (!m) return fallback || value || "";
  const normalized = `${m[1]}-${m[2].padStart(2,"0")}-${m[3].padStart(2,"0")}`;
  const year = +m[1], currentYear = new Date().getFullYear();
  return (fallback && Math.abs(year-currentYear) > 1) ? fallback : normalized;
}
function ticketNumberKey(value) {
  // Normalize OCR/typing variants such as "Ticket #253760", "253 760",
  // "253,760" and "253760" to the same delivery-ticket reference.
  // Do not fuzzy-match different numbers: a missing delivery still requires review.
  const raw = String(value ?? "").trim().toLowerCase();
  const withoutLabel = raw.replace(/^(?:delivery\s*)?(?:ticket|tkt|tk|no\.?|#)\s*(?:number|no\.?|#|:|-)?\s*/i, "").trim();
  if (/^[#\s\d,._-]+$/.test(withoutLabel)) {
    return withoutLabel.replace(/[^\d]/g, "");
  }
  return withoutLabel.replace(/\s+/g, "");
}

// Determine the report-level status from tested cylinder averages rather than
// trusting an OCR-generated pass/fail flag on every row. Early-age cylinders
// are informational. A low 28-day average remains pending when the report has
// a scheduled later-age cylinder, and becomes final only after that follow-up.
function concreteTestStatus(test) {
  const specified = parseFloat(test?.specified_mpa);
  const results = (test?.results || []).map(result=>({
    ...result,
    age:parseFloat(result?.age_days),
    strength:parseFloat(result?.strength_mpa),
  }));
  const tested = results.filter(result=>Number.isFinite(result.age)&&Number.isFinite(result.strength));
  const pending = results.filter(result=>Number.isFinite(result.age)&&(!Number.isFinite(result.strength)||result.result==="pending"));
  const averageAtAge = age => {
    const values=tested.filter(result=>result.age===age).map(result=>result.strength);
    return values.length?values.reduce((sum,value)=>sum+value,0)/values.length:null;
  };
  const status = (level,label,age=null,average=null) => ({
    level,label,age,average,
    color:level==="pass"?C.green:level==="fail"?C.red:C.yellow,
  });

  if(!Number.isFinite(specified)) return status("pending","Review required");

  const laterTestedAges=[...new Set(tested.filter(result=>result.age>28).map(result=>result.age))].sort((a,b)=>b-a);
  if(laterTestedAges.length){
    const age=laterTestedAges[0];
    const average=averageAtAge(age);
    return average>=specified
      ? status("pass",`${age}-day pass`,age,average)
      : status("fail",`${age}-day low`,age,average);
  }

  const average28=averageAtAge(28);
  if(average28!=null){
    if(average28>=specified) return status("pass","28-day pass",28,average28);
    const nextAge=[...new Set(pending.filter(result=>result.age>28).map(result=>result.age))].sort((a,b)=>a-b)[0];
    return nextAge
      ? status("extended_pending",`28-day low — ${nextAge}-day test pending`,28,average28)
      : status("fail","28-day low — follow-up required",28,average28);
  }

  return status("pending","28-day test pending");
}

// Bruce may issue progressive versions of the same cylinder set (7-day, then
// 28-day, then a later follow-up). Treat those as updates to one test set rather
// than separate unresolved tests. Use the most advanced uploaded report for each
// set when calculating the dashboard status.
function concreteTestSetKey(test) {
  const report=String(test?.report_number||"").trim().toLowerCase();
  if(report) return `report:${report}`;
  const ticket=String(test?.ticket_number||"").trim().toLowerCase();
  if(ticket) return `ticket:${ticket}`;
  const date=String(test?.date_cast||test?.date_sampled||"").slice(0,10);
  const location=String(test?.test_location||[test?.pour_area,test?.pour_element].filter(Boolean).join(" ")||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
  const mix=String(test?.mix_design||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
  return `fallback:${date}|${location}|${mix}`;
}

// Duplicate protection is per uploaded *report*, never per pour/date alone.
// Multiple distinct samples on a pour and progressive 7/28/56-day reports stay valid.
function concreteTestResultSignature(test) {
  const results=(test?.results||[]).map(r=>{
    const age=Number(r?.age_days);
    const strength=r?.strength_mpa==null?null:Number(r.strength_mpa);
    return [Number.isFinite(age)?age:null,Number.isFinite(strength)?strength:null,
      String(r?.break_date||"").slice(0,10),String(r?.result||"").trim().toLowerCase()];
  }).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return JSON.stringify(results);
}
function isDuplicateConcreteTest(existing, incoming) {
  return (existing||[]).some(old=>{
    // Strongest proof: same original bytes. OCR variations cannot bypass this.
    if(incoming?.file_sha256 && old?.file_sha256 && incoming.file_sha256===old.file_sha256) return true;
    const reportA=String(old?.report_number||"").trim().toLowerCase().replace(/\s+/g,"");
    const reportB=String(incoming?.report_number||"").trim().toLowerCase().replace(/\s+/g,"");
    if(!reportA || !reportB || reportA!==reportB) return false;
    const dateA=String(old?.date_cast||old?.date_sampled||"").slice(0,10);
    const dateB=String(incoming?.date_cast||incoming?.date_sampled||"").slice(0,10);
    // Prevent a recycled lab number on a different pour from causing a rejection.
    if(!dateA || !dateB || dateA!==dateB) return false;
    const ticketA=String(old?.ticket_number||"").trim();
    const ticketB=String(incoming?.ticket_number||"").trim();
    if(ticketA && ticketB && ticketA!==ticketB) return false;
    const resultsA=old?.results||[], resultsB=incoming?.results||[];
    if(!resultsA.length || !resultsB.length) return false;
    return concreteTestResultSignature(old)===concreteTestResultSignature(incoming);
  });
}

function concreteTestProgressScore(test) {
  const results=(test?.results||[]).map(result=>({
    age:parseFloat(result?.age_days),
    strength:parseFloat(result?.strength_mpa),
  }));
  const tested=results.filter(result=>Number.isFinite(result.age)&&Number.isFinite(result.strength));
  const maxAge=tested.length?Math.max(...tested.map(result=>result.age)):0;
  const testedCount=tested.length;
  const datedCount=(test?.results||[]).filter(result=>result?.break_date).length;
  return maxAge*10000 + testedCount*100 + datedCount;
}

function currentConcreteTestReports(tests) {
  const current=new Map();
  (tests||[]).forEach(test=>{
    const key=concreteTestSetKey(test);
    const existing=current.get(key);
    if(!existing || concreteTestProgressScore(test)>=concreteTestProgressScore(existing)) current.set(key,test);
  });
  return [...current.values()];
}

function concreteBreakDisplayState(test,result,overallStatus) {
  const strength=parseFloat(result?.strength_mpa);
  const age=parseFloat(result?.age_days);
  const specified=parseFloat(test?.specified_mpa);
  if(!Number.isFinite(strength)) return overallStatus?.level==="pass"
    ? {label:"HOLD",color:C.muted}
    : {label:"PENDING",color:C.muted};
  if(Number.isFinite(age)&&age<28) return {label:"EARLY AGE",color:C.blue};
  if(Number.isFinite(specified)&&strength>=specified) return {label:"PASS",color:C.green};
  if(overallStatus?.level==="extended_pending") return {label:"LOW — FOLLOW-UP PENDING",color:C.yellow};
  return {label:"LOW",color:C.red};
}

function nextPendingConcreteTest(test) {
  const pending=(test?.results||[]).filter(result=>{
    const strength=parseFloat(result?.strength_mpa);
    return !Number.isFinite(strength)||result?.result==="pending";
  });
  return pending.sort((a,b)=>{
    const dateCompare=String(a?.break_date||"9999-12-31").localeCompare(String(b?.break_date||"9999-12-31"));
    if(dateCompare!==0) return dateCompare;
    return (parseFloat(a?.age_days)||999)-(parseFloat(b?.age_days)||999);
  })[0]||null;
}

// Choose the outstanding *later-age* cylinder for a failed 28-day set.
// Do not allow placeholders on old/historical reports to replace a scheduled
// 56-day follow-up shown on the current testing report.
function pendingTestsForGroup(group,status) {
  const active=group.currentTests||group.tests||[];
  const minimumAge=status?.category==="followup" ? Math.max(28, Number(status.age)||28) : 0;
  const relevant=status?.category==="followup" ? active.filter(test=>concreteTestStatus(test).level==="extended_pending") : active;
  const pending=relevant.flatMap(test=>(test?.results||[]).filter(result=>{
    const strength=parseFloat(result?.strength_mpa);
    const age=Number(result?.age_days)||0;
    return !Number.isFinite(strength) && age>minimumAge;
  }));
  return pending.sort((a,b)=>{
    const dateCompare=String(a?.break_date||"9999-12-31").localeCompare(String(b?.break_date||"9999-12-31"));
    return dateCompare||(Number(a?.age_days)||999)-(Number(b?.age_days)||999);
  });
}

// ─── EXPIRY HELPERS ────────────────────────────────────────────────────────────
function daysUntilExpiry(dateStr) {
  if (!dateStr) return null;
  const exp = new Date(dateStr);
  const now = new Date();
  exp.setHours(0,0,0,0); now.setHours(0,0,0,0);
  return Math.round((exp - now) / 86400000);
}
function expiryStatus(dateStr) {
  const d = daysUntilExpiry(dateStr);
  if (d === null) return { label:"No Expiry", color: C.muted, level: "none" };
  if (d < 0)      return { label:`Expired ${Math.abs(d)}d ago`, color: C.red,    level: "expired"  };
  if (d <= 30)    return { label:`Expires in ${d}d`,            color: C.red,    level: "critical" };
  if (d <= 60)    return { label:`Expires in ${d}d`,            color: C.yellow, level: "warning"  };
  return           { label:`Expires in ${d}d`,                  color: C.green,  level: "ok"       };
}

// ─── SHARED UI ────────────────────────────────────────────────────────────────
function Badge({ color, children }) {
  return <span style={{ background:color+"20", color, border:`1px solid ${color}44`, borderRadius:6, padding:"2px 9px", fontSize:11, fontWeight:700 }}>{children}</span>;
}
function Bar({ pct, color=C.accent }) {
  return <div style={{ background:"#1F2937", borderRadius:99, height:7, overflow:"hidden" }}>
    <div style={{ height:"100%", width:`${Math.min(100,Math.max(0,pct||0))}%`, background:color, borderRadius:99, transition:"width .5s ease" }} />
  </div>;
}
function Stat({ label, value, sub, color=C.accent }) {
  return <div style={{ background:C.card, border:`1px solid ${C.border}`, borderRadius:14, padding:"18px 22px", flex:1, minWidth:130 }}>
    <div style={{ color:C.muted, fontSize:10, fontWeight:700, letterSpacing:1, textTransform:"uppercase", marginBottom:6 }}>{label}</div>
    <div style={{ color, fontSize:26, fontWeight:800, fontFamily:"monospace" }}>{value}</div>
    {sub && <div style={{ color:C.muted, fontSize:12, marginTop:3 }}>{sub}</div>}
  </div>;
}
function MpaBadge({ mpa }) {
  if (!mpa) return null;
  const num = parseMpaNum(mpa);
  const color = num >= 35 ? C.purple : num >= 32 ? C.blue : C.accent;
  return <Badge color={color}>{mpa}</Badge>;
}
function fmt(n, d=2) {
  if (n==null||isNaN(n)) return "—";
  return Number(n).toFixed(d);
}

// ═══════════════════════════════════════════════════════════════════════════════
// LANDING SCREEN
// ═══════════════════════════════════════════════════════════════════════════════
function LandingScreen({ onSelect }) {
  const modules = [
    {
      id:"concrete", emoji:"🏗️", title:"Concrete Tickets",
      desc:"Scan delivery dockets, track pour volumes by area, validate MPa mix designs, match invoices.",
      color: C.accent,
      stats: ["Volume tracking","MPa validation","Invoice matching","Export to .xlsx"],
    },
    {
      id:"certs", emoji:"📋", title:"Worker Safety & Orientations",
      desc:"Digital site orientations, manager review, worker profiles, certificates and expiry alerts.",
      color: C.teal,
      stats: ["Digital orientation","Manager approvals","Trade roster","Expiry alerts"],
    },
    {
      id:"tradedocs", emoji:"🦺", title:"Trade Documents",
      desc:"Track each trade's legal-risk documents — WCB clearance, COR status, and CGL insurance — with automatic compliance checks.",
      color: C.purple,
      stats: ["WCB · COR · CGL","$5M CGL auto-check","Company roster","Expiry tracking"],
    },
    {
      id:"tm", emoji:"⏱️", title:"Time & Materials",
      desc:"Track extra work, connect field sheets to invoices and change orders, reconcile costs, and submit Southwest labour hours.",
      color: C.yellow,
      stats: ["T&M register","Document matching","Invoice checks","Labour hours"],
    },
  ];

  return (
    <div style={{ minHeight:"100vh", background:C.bg, color:C.text, fontFamily:"'DM Sans','Segoe UI',sans-serif", display:"flex", flexDirection:"column" }}>
      <div style={{ background:C.card, borderBottom:`1px solid ${C.border}`, padding:"20px 32px", display:"flex", alignItems:"center", gap:14 }}>
        <div style={{ width:44, height:44, borderRadius:12, background:`linear-gradient(135deg,${C.accent},${C.teal})`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:22 }}>⚡</div>
        <div>
          <div style={{ fontWeight:800, fontSize:19 }}>Southwest Project Tools</div>
          <div style={{ color:C.muted, fontSize:13 }}>Fortuna Project</div>
        </div>
      </div>

      <div style={{ flex:1, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", padding:"40px 24px" }}>
        <div style={{ textAlign:"center", marginBottom:40 }}>
          <div style={{ fontSize:13, fontWeight:700, letterSpacing:2, textTransform:"uppercase", color:C.muted, marginBottom:12 }}>Select a module</div>
          <div style={{ fontSize:28, fontWeight:800, marginBottom:8 }}>What are you working on?</div>
          <div style={{ color:C.muted, fontSize:15 }}>Scan any site document — the app handles the rest.</div>
        </div>

        <div style={{ display:"flex", gap:20, flexWrap:"wrap", justifyContent:"center", width:"100%", maxWidth:780 }}>
          {modules.map(mod => (
            <div key={mod.id} onClick={() => onSelect(mod.id)}
              style={{ background:C.card, border:`2px solid ${mod.color}44`, borderRadius:20, padding:"32px 28px", flex:1, minWidth:280, maxWidth:360, cursor:"pointer", transition:"all .2s", position:"relative", overflow:"hidden" }}
              onMouseEnter={e => e.currentTarget.style.border=`2px solid ${mod.color}`}
              onMouseLeave={e => e.currentTarget.style.border=`2px solid ${mod.color}44`}>
              <div style={{ position:"absolute", top:-20, right:-20, fontSize:80, opacity:.06 }}>{mod.emoji}</div>
              <div style={{ width:54, height:54, borderRadius:15, background:mod.color+"22", border:`1px solid ${mod.color}44`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:26, marginBottom:18 }}>{mod.emoji}</div>
              <div style={{ fontWeight:800, fontSize:20, marginBottom:8, color:mod.color }}>{mod.title}</div>
              <div style={{ color:C.sub, fontSize:13, lineHeight:1.6, marginBottom:20 }}>{mod.desc}</div>
              <div style={{ display:"flex", flexWrap:"wrap", gap:6 }}>
                {mod.stats.map(s => <Badge key={s} color={mod.color}>{s}</Badge>)}
              </div>
              <div style={{ marginTop:24, background:mod.color, color:"#fff", borderRadius:10, padding:"11px 0", textAlign:"center", fontWeight:800, fontSize:14 }}>
                Open Module →
              </div>
            </div>
          ))}
        </div>

      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// TRAINING CERTIFICATES MODULE
// ═══════════════════════════════════════════════════════════════════════════════
function extractJSON(text) {
  // Strip ALL markdown fences and preamble first
  let cleaned = text.replace(/```json|```/gi,"").trim();
  // Remove any preamble before the first [ or {
  const arrStart = cleaned.indexOf("[");
  const objStart = cleaned.indexOf("{");
  let jsonStart = -1;
  if (arrStart !== -1 && objStart !== -1) jsonStart = Math.min(arrStart, objStart);
  else if (arrStart !== -1) jsonStart = arrStart;
  else if (objStart !== -1) jsonStart = objStart;
  if (jsonStart > 0) cleaned = cleaned.slice(jsonStart);
  // Find matching end bracket
  const isArr = cleaned.startsWith("[");
  const endChar = isArr ? "]" : "}";
  const endIdx = cleaned.lastIndexOf(endChar);
  if (endIdx !== -1) cleaned = cleaned.slice(0, endIdx + 1);
  // Try to parse
  try { return JSON.parse(cleaned); } catch(e) {}
  // Last resort — try original stripped
  const stripped = text.replace(/```json|```/gi,"").trim();
  try { return JSON.parse(stripped); } catch(e) {}
  throw new Error("Could not parse response: " + text.slice(0, 120));
}

function CertsModule({ onBack }) {
  const [certs, setCerts] = useState([]);
  const [tab, setTab] = useState("dashboard");
  const [loading, setLoading] = useState(false);
  const [loadMsg, setLoadMsg] = useState("");
  const [toast, setToast] = useState(null);
  const [drag, setDrag] = useState(false);
  const [selectedWorker, setSelectedWorker] = useState(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState({ worker_name:"", employer:"", cert_type:"", issued_date:"", expiry_date:"", cert_number:"", notes:"" });
  const [filterExpiry, setFilterExpiry] = useState("all");
  const [storageReady, setStorageReady] = useState(false);
  const fileRef = useRef();

  useEffect(() => {
    storageGet("certs-data").then(saved => {
      if (saved === null) {
        showToast("Could not load saved records. Auto-save is paused so nothing can be overwritten. Refresh to try again.", "err");
        return;
      }
      setCerts(Array.isArray(saved.certs) ? saved.certs : []);
      setStorageReady(true);
    });
  }, []);

  useEffect(() => {
    if (!storageReady) return;
    storageSet("certs-data", { certs });
  }, [certs, storageReady]);

  // This module only manages worker certs. Trade documents (added via the
  // Trade Documents module) share the same storage row but are tagged
  // category:"trade" and filtered out here so the two never mix.
  const workerCerts = certs.filter(c => c.category !== "trade");

  function showToast(msg, type="ok") {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  }

  async function toB64(file) {
    return new Promise((res,rej) => {
      const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = rej; r.readAsDataURL(file);
    });
  }
  async function toDataURL(file) {
    return new Promise((res,rej) => {
      const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file);
    });
  }

  async function extractCert(file) {
    const b64 = await toB64(file);
    const isPDF = file.type === "application/pdf";
    const block = isPDF
      ? { type:"document", source:{ type:"base64", media_type:"application/pdf", data:b64 } }
      : { type:"image",    source:{ type:"base64", media_type:file.type, data:b64 } };

    const prompt = `You are a construction safety records assistant. Extract all information from this training certificate or safety document.

Known certificate types: ${CERT_TYPES.join(", ")}

Return ONLY valid JSON (no markdown):
{
  "worker_name": "full name of the worker/certificate holder",
  "employer": "company or employer name if shown, else null",
  "cert_type": "best matching certificate type from the known list, or the type as written if not in list",
  "issued_date": "YYYY-MM-DD or as written, else null",
  "expiry_date": "YYYY-MM-DD or as written, else null — look carefully for expiry/renewal/valid until dates",
  "cert_number": "certificate or card number if shown, else null",
  "issuing_body": "organization that issued the certificate, else null",
  "notes": "any other relevant info such as restrictions or endorsements, else null"
}`;

    const res = await fetch("/api/claude", {
      method:"POST",
      headers:{ "Content-Type":"application/json" },
      body: JSON.stringify({ model:"claude-sonnet-4-6", max_tokens:1000,
        messages:[{ role:"user", content:[block, { type:"text", text:prompt }] }] })
    });
    const data = await res.json();
    if (data.error) throw new Error("API error: " + (data.error.message || JSON.stringify(data.error)));
    const text = data.content?.map(b => b.text||"").join("") || "";
    if (!text) throw new Error("Empty response from API (HTTP " + res.status + ")");
    return extractJSON(text);
  }

  async function handleFiles(files) {
    if (!files?.length) return;
    setLoading(true);
    let added = 0;
    for (const file of Array.from(files)) {
      setLoadMsg(`Reading: "${file.name}"…`);
      try {
        const [extracted, dataURL] = await Promise.all([extractCert(file), toDataURL(file)]);
        setCerts(prev => [...prev, {
          id: Date.now() + Math.random(),
          filename: file.name,
          originalFile: dataURL,
          fileType: file.type,
          added_at: new Date().toISOString(),
          category: "worker",
          ...extracted
        }]);
        added++;
      } catch(e) {
        showToast(`Could not read "${file.name}": ${e.message}`, "err");
      }
    }
    setLoading(false); setLoadMsg("");
    if (added) showToast(`${added} certificate${added>1?"s":""} added ✓`);
  }

  function addManual() {
    if (!manual.worker_name || !manual.cert_type) { showToast("Worker name and cert type are required.", "err"); return; }
    setCerts(prev => [...prev, { id:Date.now(), filename:"Manual entry", added_at:new Date().toISOString(), category:"worker", ...manual }]);
    setManual({ worker_name:"", employer:"", cert_type:"", issued_date:"", expiry_date:"", cert_number:"", notes:"" });
    setManualOpen(false);
    showToast("Certificate added ✓");
  }

  function exportXLSX() {
    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.json_to_sheet(workerCerts.map((c,i) => {
      const s = expiryStatus(c.expiry_date);
      return {
        "#":i+1, "Worker":c.worker_name||"", "Employer":c.employer||"",
        "Certificate Type":c.cert_type||"", "Cert #":c.cert_number||"",
        "Issued":c.issued_date||"", "Expiry":c.expiry_date||"",
        "Status":s.label, "Days Remaining":daysUntilExpiry(c.expiry_date)??""  ,
        "Issuing Body":c.issuing_body||"", "Notes":c.notes||"",
      };
    }));
    ws1["!cols"] = [4,22,22,28,14,14,14,18,14,22,22].map(w=>({wch:w}));
    XLSX.utils.book_append_sheet(wb, ws1, "All Certificates");

    // Expiring soon sheet
    const expiring = workerCerts.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d !== null && d <= 60; })
      .sort((a,b) => daysUntilExpiry(a.expiry_date) - daysUntilExpiry(b.expiry_date));
    if (expiring.length > 0) {
      const ws2 = XLSX.utils.json_to_sheet(expiring.map(c => ({
        "Worker":c.worker_name||"", "Employer":c.employer||"",
        "Certificate Type":c.cert_type||"", "Expiry":c.expiry_date||"",
        "Days Remaining":daysUntilExpiry(c.expiry_date),
        "Status":daysUntilExpiry(c.expiry_date) < 0 ? "EXPIRED" : daysUntilExpiry(c.expiry_date)<=30 ? "CRITICAL" : "WARNING",
      })));
      ws2["!cols"] = [22,22,28,14,14,12].map(w=>({wch:w}));
      XLSX.utils.book_append_sheet(wb, ws2, "⚠ Expiring Soon");
    }

    // Worker roster sheet
    const workers = [...new Set(workerCerts.map(c=>c.worker_name).filter(Boolean))];
    const rosterRows = workers.map(w => {
      const wCerts = workerCerts.filter(c => c.worker_name === w);
      const critical = wCerts.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d!==null && d<=30; });
      return {
        "Worker":w,
        "Employer":wCerts[0]?.employer||"",
        "Total Certs":wCerts.length,
        "Expiring ≤30d":critical.length,
        "Cert Types":wCerts.map(c=>c.cert_type).join(", "),
      };
    });
    const ws3 = XLSX.utils.json_to_sheet(rosterRows);
    ws3["!cols"] = [22,22,12,14,60].map(w=>({wch:w}));
    XLSX.utils.book_append_sheet(wb, ws3, "Worker Roster");

    XLSX.writeFile(wb, `training-certs-${new Date().toISOString().slice(0,10)}.xlsx`);
    showToast("Spreadsheet downloaded ✓");
  }

  // Stats
  const expired  = workerCerts.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d!==null && d<0; });
  const critical = workerCerts.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d!==null && d>=0 && d<=30; });
  const warning  = workerCerts.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d!==null && d>30 && d<=60; });
  const workers  = [...new Set(workerCerts.map(c=>c.worker_name).filter(Boolean))];

  // Filtered cert list
  const filteredCerts = workerCerts.filter(c => {
    if (filterExpiry === "expired")  return daysUntilExpiry(c.expiry_date) !== null && daysUntilExpiry(c.expiry_date) < 0;
    if (filterExpiry === "critical") return daysUntilExpiry(c.expiry_date) !== null && daysUntilExpiry(c.expiry_date) >= 0 && daysUntilExpiry(c.expiry_date) <= 30;
    if (filterExpiry === "warning")  return daysUntilExpiry(c.expiry_date) !== null && daysUntilExpiry(c.expiry_date) > 30 && daysUntilExpiry(c.expiry_date) <= 60;
    return true;
  });

  // Worker detail modal
  function WorkerModal({ name, onClose }) {
    const wCerts = workerCerts.filter(c => c.worker_name === name);
    const employer = wCerts[0]?.employer || "";
    return (
      <div style={{ position:"fixed", inset:0, background:"#000c", zIndex:200, display:"flex", alignItems:"center", justifyContent:"center" }}
        onClick={e => e.target===e.currentTarget && onClose()}>
        <div style={{ background:C.card, border:`1px solid ${C.border}`, borderRadius:16, padding:28, width:"94%", maxWidth:540, maxHeight:"90vh", overflowY:"auto" }}>
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20 }}>
            <div>
              <div style={{ fontWeight:800, fontSize:18 }}>👷 {name}</div>
              {employer && <div style={{ color:C.muted, fontSize:13 }}>{employer}</div>}
            </div>
            <Badge color={C.teal}>{wCerts.length} cert{wCerts.length!==1?"s":""}</Badge>
          </div>
          {wCerts.sort((a,b) => (daysUntilExpiry(a.expiry_date)??9999) - (daysUntilExpiry(b.expiry_date)??9999)).map(c => {
            const s = expiryStatus(c.expiry_date);
            return (
              <div key={c.id} style={{ background:C.bg, borderRadius:10, padding:"13px 16px", marginBottom:10, border:`1px solid ${s.level==="expired"||s.level==="critical" ? C.red+"44" : s.level==="warning" ? C.yellow+"44" : C.border}` }}>
                <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", flexWrap:"wrap", gap:8 }}>
                  <div style={{ fontWeight:700, fontSize:14 }}>{c.cert_type}</div>
                  <Badge color={s.color}>{s.label}</Badge>
                </div>
                <div style={{ display:"flex", gap:16, marginTop:7, fontSize:12, color:C.sub, flexWrap:"wrap" }}>
                  {c.issued_date  && <span>Issued: {c.issued_date}</span>}
                  {c.expiry_date  && <span>Expires: {c.expiry_date}</span>}
                  {c.cert_number  && <span>Cert #: {c.cert_number}</span>}
                  {c.issuing_body && <span>By: {c.issuing_body}</span>}
                </div>
                {c.notes && <div style={{ marginTop:6, fontSize:12, color:C.muted, fontStyle:"italic" }}>{c.notes}</div>}
              </div>
            );
          })}
          <button onClick={onClose} style={{ background:C.bg, color:C.muted, border:`1px solid ${C.border}`, borderRadius:9, padding:"10px 20px", fontWeight:700, cursor:"pointer", width:"100%", marginTop:8 }}>Close</button>
        </div>
      </div>
    );
  }

  const TAB = (t, label) => (
    <button onClick={() => setTab(t)} style={{
      padding:"8px 16px", borderRadius:8, cursor:"pointer", fontWeight:700, fontSize:12, border:"none",
      background: tab===t ? C.teal : "transparent", color: tab===t ? "#fff" : C.muted, transition:"all .15s", whiteSpace:"nowrap"
    }}>{label}</button>
  );

  const INPUT = (key, label, type="text", opts=null) => (
    <div style={{ marginBottom:12 }}>
      <label style={{ display:"block", color:C.muted, fontSize:10, fontWeight:700, letterSpacing:1, textTransform:"uppercase", marginBottom:4 }}>{label}</label>
      {opts
        ? <select value={manual[key]} onChange={e => setManual(m=>({...m,[key]:e.target.value}))}
            style={{ width:"100%", background:C.bg, border:`1px solid ${C.border}`, borderRadius:8, padding:"9px 12px", color:C.text, fontSize:14, boxSizing:"border-box" }}>
            <option value="">— select —</option>
            {opts.map(o => <option key={o} value={o}>{o}</option>)}
          </select>
        : <input type={type} value={manual[key]} onChange={e => setManual(m=>({...m,[key]:e.target.value}))}
            style={{ width:"100%", background:C.bg, border:`1px solid ${C.border}`, borderRadius:8, padding:"9px 12px", color:C.text, fontSize:14, boxSizing:"border-box" }} />
      }
    </div>
  );

  return (
    <div style={{ minHeight:"100vh", background:C.bg, color:C.text, fontFamily:"'DM Sans','Segoe UI',sans-serif", paddingBottom:60 }}>
      {toast && (
        <div style={{ position:"fixed", top:18, right:18, zIndex:999,
          background:toast.type==="err"?"#450a0a":"#052e16",
          color:toast.type==="err"?"#fca5a5":"#86efac",
          border:`1px solid ${toast.type==="err"?C.red:C.green}`,
          borderRadius:10, padding:"12px 22px", fontWeight:600, fontSize:14, boxShadow:"0 8px 32px #0009" }}>{toast.msg}</div>
      )}
      {selectedWorker && <WorkerModal name={selectedWorker} onClose={() => setSelectedWorker(null)} />}

      {/* Header */}
      <div style={{ background:C.card, borderBottom:`1px solid ${C.border}`, padding:"16px 28px", display:"flex", alignItems:"center", justifyContent:"space-between", flexWrap:"wrap", gap:12 }}>
        <div style={{ display:"flex", alignItems:"center", gap:13 }}>
          <button onClick={onBack} style={{ background:"transparent", border:`1px solid ${C.border}`, color:C.muted, borderRadius:8, padding:"6px 13px", fontWeight:700, fontSize:12, cursor:"pointer" }}>← Back</button>
          <div style={{ width:40, height:40, borderRadius:11, background:C.teal, display:"flex", alignItems:"center", justifyContent:"center", fontSize:20 }}>📋</div>
          <div>
            <div style={{ fontWeight:800, fontSize:17 }}>Worker Certificates</div>
            <div style={{ color:C.muted, fontSize:12 }}>{workerCerts.length} certificates · {workers.length} workers{expired.length>0?` · ⚠ ${expired.length} expired`:""}{ critical.length>0?` · ⚠ ${critical.length} expiring soon`:""}</div>
          </div>
        </div>
        <div style={{ display:"flex", gap:8, alignItems:"center" }}>
          <span style={{ fontSize:11, color:storageReady?C.green:C.muted, fontWeight:700 }}>{storageReady ? "💾 Auto-saved" : "⏳ Loading..."}</span>
          <button onClick={()=>{ if(!window.confirm("Clear ALL worker certificates? Trade documents are not affected. This cannot be undone.")) return; setCerts(prev=>prev.filter(c=>c.category==="trade")); showToast("Worker certificates cleared."); }} style={{ background:"transparent", color:C.red, border:`1px solid ${C.red}44`, borderRadius:7, padding:"5px 11px", fontSize:11, fontWeight:700, cursor:"pointer" }}>🗑 Clear Data</button>
          <button onClick={exportXLSX} style={{ background:C.green, color:"#052e16", border:"none", borderRadius:9, padding:"10px 22px", fontWeight:800, fontSize:14, cursor:"pointer" }}>⬇ Export .xlsx</button>
        </div>
      </div>

      {/* Alert bar */}
      {(expired.length > 0 || critical.length > 0) && (
        <div style={{ background:"#450a0a", borderBottom:`1px solid ${C.red}`, padding:"10px 28px", display:"flex", alignItems:"center", gap:12, flexWrap:"wrap" }}>
          {expired.length>0  && <span style={{ color:C.red, fontWeight:800, fontSize:13 }}>🚨 {expired.length} expired cert{expired.length>1?"s":""}</span>}
          {critical.length>0 && <span style={{ color:C.yellow, fontWeight:800, fontSize:13 }}>⚠ {critical.length} expiring within 30 days</span>}
          <button onClick={() => { setFilterExpiry("expired"); setTab("certs"); }} style={{ background:C.red+"22", color:C.red, border:`1px solid ${C.red}44`, borderRadius:6, padding:"4px 12px", fontSize:12, fontWeight:700, cursor:"pointer" }}>View →</button>
        </div>
      )}

      {/* Tabs */}
      <div style={{ padding:"14px 28px 0", display:"flex", gap:4, borderBottom:`1px solid ${C.border}`, overflowX:"auto" }}>
        {TAB("dashboard", "📊 Dashboard")}
        {TAB("certs",     `📋 Certificates (${workerCerts.length})`)}
        {TAB("workers",   `👷 Workers (${workers.length})`)}
        {TAB("expiring",  `⚠ Expiring (${expired.length+critical.length+warning.length})`)}
      </div>

      <div style={{ padding:"26px 28px" }}>

        {/* DASHBOARD */}
        {tab==="dashboard" && (
          <div>
            <div style={{ display:"flex", gap:14, flexWrap:"wrap", marginBottom:26 }}>
              <Stat label="Total Certs"    value={certs.length}     sub="on file"                   color={C.teal}   />
              <Stat label="Workers"        value={workers.length}   sub="on roster"                 color={C.blue}   />
              <Stat label="Expired"        value={expired.length}   sub={expired.length>0?"action required":"✓ none"} color={expired.length>0?C.red:C.green} />
              <Stat label="Expiring ≤30d"  value={critical.length}  sub={critical.length>0?"renew soon":"✓ clear"}   color={critical.length>0?C.yellow:C.green} />
            </div>

            {/* Upload zone */}
            <div
              onDragOver={e=>{e.preventDefault();setDrag(true);}}
              onDragLeave={()=>setDrag(false)}
              onDrop={e=>{e.preventDefault();setDrag(false);handleFiles(e.dataTransfer.files);}}
              onClick={()=>fileRef.current.click()}
              style={{ border:`2px dashed ${drag?C.teal:C.border}`, borderRadius:16, padding:"36px 24px", textAlign:"center", cursor:"pointer", background:drag?C.teal+"11":C.card, transition:"all .2s", marginBottom:16 }}>
              <div style={{ fontSize:36, marginBottom:10 }}>📎</div>
              <div style={{ fontWeight:700, fontSize:16, marginBottom:6 }}>Scan a Certificate</div>
              <div style={{ color:C.muted, fontSize:13, marginBottom:6 }}>Photo or PDF · Claude reads worker name, cert type, and expiry automatically</div>
              <div style={{ color:C.muted, fontSize:12 }}>Drag & drop or click to browse</div>
              <input ref={fileRef} type="file" multiple accept="image/*,application/pdf" style={{ display:"none" }} onChange={e=>handleFiles(e.target.files)} />
            </div>

            {loading && (
              <div style={{ background:"#1e3a5f", border:`1px solid ${C.blue}`, borderRadius:11, padding:"13px 20px", color:"#93c5fd", fontWeight:600, marginBottom:16 }}>
                ⏳ {loadMsg || "Processing…"}
              </div>
            )}

            <div style={{ display:"flex", gap:12, flexWrap:"wrap", marginBottom:28 }}>
              <button onClick={()=>setManualOpen(true)} style={{ background:C.card, border:`1px solid ${C.border}`, color:C.text, borderRadius:9, padding:"10px 20px", fontWeight:700, cursor:"pointer", fontSize:13 }}>✏️ Add Manually</button>
            </div>

            {/* Email intake note */}
            <div style={{ background:"#1a1040", border:`1px solid ${C.purple}44`, borderRadius:14, padding:"20px 24px" }}>
              <div style={{ fontWeight:700, fontSize:15, marginBottom:8 }}>📧 Email Intake — Coming Next</div>
              <div style={{ color:C.sub, fontSize:13, lineHeight:1.7 }}>
                Certificates often arrive by email. The next step is setting up a dedicated intake address (shared Gmail) so certificates emailed by workers or employers are automatically routed into this module — no manual upload needed. This uses Gmail + Google Apps Script and is completely free.
              </div>
            </div>
          </div>
        )}

        {/* CERTIFICATES LIST */}
        {tab==="certs" && (
          <div>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:16, flexWrap:"wrap", gap:12 }}>
              <div style={{ fontWeight:700, fontSize:18 }}>Certificate Log</div>
              <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
                {["all","expired","critical","warning"].map(f => (
                  <button key={f} onClick={()=>setFilterExpiry(f)} style={{ background:filterExpiry===f?C.teal:"transparent", color:filterExpiry===f?"#fff":C.muted, border:`1px solid ${filterExpiry===f?C.teal:C.border}`, borderRadius:7, padding:"5px 14px", fontSize:12, fontWeight:700, cursor:"pointer" }}>
                    {f==="all"?"All":f==="expired"?"Expired":f==="critical"?"≤30 days":"31-60 days"}
                  </button>
                ))}
              </div>
            </div>
            {filteredCerts.length===0
              ? <div style={{ color:C.muted, textAlign:"center", padding:"60px 0" }}>No certificates match this filter.</div>
              : [...filteredCerts].sort((a,b)=>(daysUntilExpiry(a.expiry_date)??9999)-(daysUntilExpiry(b.expiry_date)??9999)).map(c => {
                const s = expiryStatus(c.expiry_date);
                return (
                  <div key={c.id} onClick={()=>setSelectedWorker(c.worker_name)} style={{ background:C.card, border:`1px solid ${s.level==="expired"||s.level==="critical"?C.red+"55":s.level==="warning"?C.yellow+"44":C.border}`, borderRadius:12, padding:"15px 20px", marginBottom:10, cursor:"pointer" }}>
                    <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", flexWrap:"wrap", gap:8, marginBottom:7 }}>
                      <div>
                        <span style={{ fontWeight:800, fontSize:15 }}>👷 {c.worker_name||"Unknown Worker"}</span>
                        {c.employer && <span style={{ color:C.muted, fontSize:12, marginLeft:10 }}>{c.employer}</span>}
                      </div>
                      <div style={{ display:"flex", gap:7, alignItems:"center" }}>
                        <Badge color={s.color}>{s.label}</Badge>
                        <button onClick={e=>{ e.stopPropagation(); if(window.confirm(`Delete cert for ${c.worker_name}?`)) setCerts(prev=>prev.filter(x=>x.id!==c.id)); }} style={{ background:"transparent", border:`1px solid ${C.red}44`, color:C.red, borderRadius:6, padding:"3px 9px", fontSize:12, fontWeight:700, cursor:"pointer" }}>✕</button>
                      </div>
                    </div>
                    <div style={{ fontWeight:600, color:C.teal, fontSize:14, marginBottom:6 }}>{c.cert_type||"Unknown Cert"}</div>
                    <div style={{ display:"flex", gap:16, fontSize:12, color:C.sub, flexWrap:"wrap" }}>
                      {c.issued_date  && <span>Issued: {c.issued_date}</span>}
                      {c.expiry_date  && <span>Expires: {c.expiry_date}</span>}
                      {c.cert_number  && <span>Cert #: {c.cert_number}</span>}
                      {c.issuing_body && <span>By: {c.issuing_body}</span>}
                    </div>
                  </div>
                );
              })
            }
          </div>
        )}

        {/* WORKERS */}
        {tab==="workers" && (
          <div>
            <div style={{ fontWeight:700, fontSize:18, marginBottom:20 }}>Worker Roster</div>
            {workers.length===0
              ? <div style={{ color:C.muted, textAlign:"center", padding:"60px 0" }}>No workers yet. Scan a certificate to add to the roster.</div>
              : workers.map(w => {
                const wCerts = certs.filter(c=>c.worker_name===w);
                const wExpired  = wCerts.filter(c=>{ const d=daysUntilExpiry(c.expiry_date); return d!==null&&d<0; });
                const wCritical = wCerts.filter(c=>{ const d=daysUntilExpiry(c.expiry_date); return d!==null&&d>=0&&d<=30; });
                const hasIssues = wExpired.length>0||wCritical.length>0;
                return (
                  <div key={w} onClick={()=>setSelectedWorker(w)} style={{ background:C.card, border:`1px solid ${hasIssues?C.red+"55":C.border}`, borderRadius:12, padding:"16px 20px", marginBottom:10, cursor:"pointer" }}>
                    <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:8, marginBottom:8 }}>
                      <div>
                        <span style={{ fontWeight:800, fontSize:15 }}>👷 {w}</span>
                        {wCerts[0]?.employer && <span style={{ color:C.muted, fontSize:12, marginLeft:10 }}>{wCerts[0].employer}</span>}
                      </div>
                      <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
                        <Badge color={C.teal}>{wCerts.length} cert{wCerts.length!==1?"s":""}</Badge>
                        {wExpired.length>0  && <Badge color={C.red}>{wExpired.length} expired</Badge>}
                        {wCritical.length>0 && <Badge color={C.yellow}>{wCritical.length} expiring soon</Badge>}
                      </div>
                    </div>
                    <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
                      {wCerts.map(c => {
                        const s = expiryStatus(c.expiry_date);
                        return <Badge key={c.id} color={s.color}>{c.cert_type?.split(" ")[0]||"Cert"}</Badge>;
                      })}
                    </div>
                    <div style={{ marginTop:7, color:C.muted, fontSize:11 }}>Tap to view full certificate list →</div>
                  </div>
                );
              })
            }
          </div>
        )}

        {/* EXPIRING */}
        {tab==="expiring" && (
          <div>
            <div style={{ fontWeight:700, fontSize:18, marginBottom:6 }}>Expiry Alerts</div>
            <div style={{ color:C.muted, fontSize:13, marginBottom:22 }}>Certificates expired or expiring within 60 days — review with Site Super and Safety Rep</div>

            {expired.length===0 && critical.length===0 && warning.length===0
              ? <div style={{ background:"#052e16", border:`1px solid ${C.green}44`, borderRadius:14, padding:"32px 24px", textAlign:"center" }}>
                  <div style={{ fontSize:32, marginBottom:10 }}>✅</div>
                  <div style={{ fontWeight:700, fontSize:16, color:C.green }}>All certifications are current</div>
                  <div style={{ color:C.muted, fontSize:13, marginTop:6 }}>No expirations within 60 days</div>
                </div>
              : <>
                {[
                  { group: expired,  label:"🚨 Expired", color: C.red    },
                  { group: critical, label:"⚠ Expiring Within 30 Days", color: C.red    },
                  { group: warning,  label:"⏰ Expiring in 31–60 Days",  color: C.yellow },
                ].map(({ group, label, color }) => group.length > 0 && (
                  <div key={label} style={{ marginBottom:28 }}>
                    <div style={{ fontWeight:700, fontSize:14, color, marginBottom:12, display:"flex", alignItems:"center", gap:8 }}>
                      {label} <Badge color={color}>{group.length}</Badge>
                    </div>
                    {group.map(c => {
                      const s = expiryStatus(c.expiry_date);
                      return (
                        <div key={c.id} onClick={()=>setSelectedWorker(c.worker_name)} style={{ background:C.card, border:`1px solid ${color}44`, borderRadius:11, padding:"14px 18px", marginBottom:9, cursor:"pointer" }}>
                          <div style={{ display:"flex", justifyContent:"space-between", flexWrap:"wrap", gap:8, marginBottom:6 }}>
                            <span style={{ fontWeight:800 }}>👷 {c.worker_name||"Unknown"}</span>
                            <Badge color={color}>{s.label}</Badge>
                          </div>
                          <div style={{ color:C.teal, fontWeight:600, fontSize:13, marginBottom:4 }}>{c.cert_type}</div>
                          <div style={{ fontSize:12, color:C.sub }}>
                            {c.employer && <span style={{ marginRight:12 }}>{c.employer}</span>}
                            {c.expiry_date && <span>Expires: {c.expiry_date}</span>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </>
            }
          </div>
        )}
      </div>

      {/* Manual entry modal */}
      {manualOpen && (
        <div style={{ position:"fixed", inset:0, background:"#000b", zIndex:100, display:"flex", alignItems:"center", justifyContent:"center" }}
          onClick={e=>e.target===e.currentTarget&&setManualOpen(false)}>
          <div style={{ background:C.card, border:`1px solid ${C.border}`, borderRadius:16, padding:30, width:"92%", maxWidth:500, maxHeight:"90vh", overflowY:"auto" }}>
            <div style={{ fontWeight:800, fontSize:18, marginBottom:20 }}>✏️ Add Certificate Manually</div>
            {INPUT("worker_name","Worker Full Name *")}
            {INPUT("employer","Employer / Company")}
            {INPUT("cert_type","Certificate Type *","text",CERT_TYPES)}
            {INPUT("cert_number","Certificate / Card Number")}
            {INPUT("issued_date","Issue Date","date")}
            {INPUT("expiry_date","Expiry Date","date")}
            {INPUT("notes","Notes")}
            {manual.expiry_date && (() => {
              const s = expiryStatus(manual.expiry_date);
              if (s.level==="none") return null;
              return <div style={{ background:s.color+"15", border:`1px solid ${s.color}44`, borderRadius:8, padding:"9px 14px", marginBottom:12, fontSize:13, color:s.color, fontWeight:600 }}>{s.label}</div>;
            })()}
            <div style={{ display:"flex", gap:10, marginTop:18 }}>
              <button onClick={addManual} style={{ background:C.teal, color:"#fff", border:"none", borderRadius:9, padding:"11px 0", fontWeight:800, cursor:"pointer", flex:1 }}>Add Certificate</button>
              <button onClick={()=>setManualOpen(false)} style={{ background:C.bg, color:C.muted, border:`1px solid ${C.border}`, borderRadius:9, padding:"11px 18px", fontWeight:700, cursor:"pointer" }}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// TRADE SAFETY DOCUMENTS MODULE
// ═══════════════════════════════════════════════════════════════════════════════
function TradeDocsModule({ onBack }) {
  const [certs, setCerts] = useState([]);
  const [tab, setTab] = useState("dashboard");
  const [loading, setLoading] = useState(false);
  const [loadMsg, setLoadMsg] = useState("");
  const [toast, setToast] = useState(null);
  const [drag, setDrag] = useState(false);
  const [selectedCompany, setSelectedCompany] = useState(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState({ company_name:"", doc_type:"", issued_date:"", expiry_date:"", doc_number:"", issuing_body:"", per_occurrence_limit:"", certificate_holder:"", additional_insured:"", notes:"" });
  const [storageReady, setStorageReady] = useState(false);
  const [companySearch, setCompanySearch] = useState("");
  const [companyFilter, setCompanyFilter] = useState("all");
  const [expandedCompany, setExpandedCompany] = useState(null);
  const fileRef = useRef();

  useEffect(() => {
    storageGet("certs-data").then(saved => {
      if (saved === null) {
        showToast("Could not load saved records. Auto-save is paused so nothing can be overwritten. Refresh to try again.", "err");
        return;
      }
      setCerts(Array.isArray(saved.certs) ? saved.certs : []);
      setStorageReady(true);
    });
  }, []);

  useEffect(() => {
    if (!storageReady) return;
    storageSet("certs-data", { certs });
  }, [certs, storageReady]);

  // This module only manages trade/company documents (category:"trade").
  // Worker certs (managed by the Worker Certificates module) share the same
  // storage row but are filtered out here so the two never mix.
  // SDS files do not expire and are outside this legal-risk tracker. Preserve
  // any previously uploaded SDS data in storage, but exclude it from all views,
  // counts, alerts, exports, and company completion requirements.
  const tradeDocs = certs.filter(c => c.category === "trade" && !/safety data sheet|\bsds\b/i.test(c.doc_type||""));

  function showToast(msg, type="ok") {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  }

  function viewTradeDocument(doc) {
    const src = doc.file_url || doc.originalFile;
    if (!src) { showToast("No uploaded file is attached to this document.", "err"); return; }
    const isImg = /^data:image|\.(jpg|jpeg|png|gif|webp|heic)(\?|$)/i.test(src);
    const w = window.open("", "_blank");
    if (!w) { showToast("Please allow pop-ups to view the document.", "err"); return; }
    w.document.write(isImg
      ? `<html><head><title>${doc.doc_type||"Trade Document"}</title></head><body style="margin:0;background:#000;display:flex;align-items:center;justify-content:center;min-height:100vh"><img src="${src}" style="max-width:100%;max-height:100vh;object-fit:contain"></body></html>`
      : `<html><head><title>${doc.doc_type||"Trade Document"}</title></head><body style="margin:0"><iframe src="${src}" width="100%" height="100%" style="border:none;position:fixed;inset:0"></iframe></body></html>`);
    w.document.close();
  }

  async function toB64(file) {
    return new Promise((res,rej) => {
      const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = rej; r.readAsDataURL(file);
    });
  }
  async function toDataURL(file) {
    return new Promise((res,rej) => {
      const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file);
    });
  }

  async function extractTradeDoc(file) {
    const b64 = await toB64(file);
    const isPDF = file.type === "application/pdf";
    const block = isPDF
      ? { type:"document", source:{ type:"base64", media_type:"application/pdf", data:b64 } }
      : { type:"image",    source:{ type:"base64", media_type:file.type, data:b64 } };

    const prompt = `You are a construction compliance assistant. Extract all information from this trade/subcontractor Safety Program Document.

Known document types: ${TRADE_DOC_TYPES.join(", ")}

Return ONLY valid JSON (no markdown):
{
  "company_name": "the PRIMARY trade/subcontractor legal company this document belongs to. If an affiliate, parent, operating name, DBA, group name, broker, or additional company is also shown, do NOT combine the names with '&' or 'and'; return only the primary subcontractor company",
  "doc_type": "best matching document type from the known list, or as written if not listed",
  "issued_date": "YYYY-MM-DD or as written, else null",
  "expiry_date": "YYYY-MM-DD or as written, else null — look for expiry/renewal/valid until dates",
  "doc_number": "policy, certificate, clearance, or letter number if shown, else null",
  "issuing_body": "organization/insurer/board/broker that issued this document, else null",
  "per_occurrence_limit": "ONLY for CGL insurance certificates — the per-occurrence coverage limit as a plain number with no currency symbols or commas, else null",
  "certificate_holder": "ONLY for CGL insurance certificates — the certificate holder name exactly as shown, else null",
  "additional_insured": "ONLY for CGL insurance certificates — array of all additional insured names exactly as listed, else null",
  "notes": "any other relevant info such as restrictions, exclusions, or conditions, else null"
}`;

    const res = await fetch("/api/claude", {
      method:"POST",
      headers:{ "Content-Type":"application/json" },
      body: JSON.stringify({ model:"claude-sonnet-4-6", max_tokens:1000,
        messages:[{ role:"user", content:[block, { type:"text", text:prompt }] }] })
    });
    const data = await res.json();
    if (data.error) throw new Error("API error: " + (data.error.message || JSON.stringify(data.error)));
    const text = data.content?.map(b => b.text||"").join("") || "";
    if (!text) throw new Error("Empty response from API (HTTP " + res.status + ")");
    return extractJSON(text);
  }

  async function handleFiles(files) {
    if (!files?.length) return;
    setLoading(true);
    let added = 0;
    for (const file of Array.from(files)) {
      setLoadMsg(`Reading: "${file.name}"…`);
      try {
        const [extracted, dataURL] = await Promise.all([extractTradeDoc(file), toDataURL(file)]);
        setCerts(prev => {
          const existing = prev.find(c => c.category==="trade" && companyKey(c.company_name)===companyKey(extracted.company_name));
          const company_name = existing?.company_name || extracted.company_name;
          return [...prev, {
            id: Date.now() + Math.random(),
            filename: file.name,
            originalFile: dataURL,
            fileType: file.type,
            added_at: new Date().toISOString(),
            category: "trade",
            ...extracted,
            company_name
          }];
        });
        added++;
      } catch(e) {
        showToast(`Could not read "${file.name}": ${e.message}`, "err");
      }
    }
    setLoading(false); setLoadMsg("");
    if (added) showToast(`${added} document${added>1?"s":""} added ✓`);
  }

  function addManual() {
    if (!manual.company_name || !manual.doc_type) { showToast("Company name and document type are required.", "err"); return; }
    const additional_insured = manual.additional_insured ? manual.additional_insured.split(",").map(s=>s.trim()).filter(Boolean) : [];
    setCerts(prev => {
      const existing = prev.find(c => c.category==="trade" && companyKey(c.company_name)===companyKey(manual.company_name));
      const company_name = existing?.company_name || manual.company_name;
      return [...prev, { id:Date.now(), filename:"Manual entry", added_at:new Date().toISOString(), category:"trade", ...manual, company_name, additional_insured }];
    });
    setManual({ company_name:"", doc_type:"", issued_date:"", expiry_date:"", doc_number:"", issuing_body:"", per_occurrence_limit:"", certificate_holder:"", additional_insured:"", notes:"" });
    setManualOpen(false);
    showToast("Document added ✓");
  }

  function exportXLSX() {
    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.json_to_sheet(tradeDocs.map((c,i) => {
      const s = expiryStatus(c.expiry_date);
      const flags = cglComplianceFlags(c);
      return {
        "#":i+1, "Company":c.company_name||"", "Document Type":c.doc_type||"",
        "Doc #":c.doc_number||"", "Issued":c.issued_date||"", "Expiry":c.expiry_date||"",
        "Status":s.label, "Days Remaining":daysUntilExpiry(c.expiry_date)??"",
        "Issuing Body":c.issuing_body||"",
        "CGL Limit":c.per_occurrence_limit||"", "CGL Certificate Holder":c.certificate_holder||"",
        "CGL Additional Insured":Array.isArray(c.additional_insured)?c.additional_insured.join("; "):(c.additional_insured||""),
        "Compliance Issues":flags.join("; "),
        "Notes":c.notes||"",
      };
    }));
    ws1["!cols"] = [4,24,26,14,14,14,18,14,22,14,26,30,40,22].map(w=>({wch:w}));
    XLSX.utils.book_append_sheet(wb, ws1, "All Trade Documents");

    const issues = tradeDocs.filter(c => cglComplianceFlags(c).length > 0);
    if (issues.length > 0) {
      const ws2 = XLSX.utils.json_to_sheet(issues.map(c => ({
        "Company":c.company_name||"", "Document Type":c.doc_type||"",
        "Compliance Issues":cglComplianceFlags(c).join("; "),
      })));
      ws2["!cols"] = [24,26,60].map(w=>({wch:w}));
      XLSX.utils.book_append_sheet(wb, ws2, "⚠ Compliance Issues");
    }

    const expiring = tradeDocs.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d !== null && d <= 60; })
      .sort((a,b) => daysUntilExpiry(a.expiry_date) - daysUntilExpiry(b.expiry_date));
    if (expiring.length > 0) {
      const ws3 = XLSX.utils.json_to_sheet(expiring.map(c => ({
        "Company":c.company_name||"", "Document Type":c.doc_type||"", "Expiry":c.expiry_date||"",
        "Days Remaining":daysUntilExpiry(c.expiry_date),
        "Status":daysUntilExpiry(c.expiry_date) < 0 ? "EXPIRED" : daysUntilExpiry(c.expiry_date)<=30 ? "CRITICAL" : "WARNING",
      })));
      ws3["!cols"] = [24,26,14,14,12].map(w=>({wch:w}));
      XLSX.utils.book_append_sheet(wb, ws3, "⚠ Expiring Soon");
    }

    XLSX.writeFile(wb, `trade-safety-documents-${new Date().toISOString().slice(0,10)}.xlsx`);
    showToast("Spreadsheet downloaded ✓");
  }

  // Stats
  const expired  = tradeDocs.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d!==null && d<0; });
  const critical = tradeDocs.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d!==null && d>=0 && d<=30; });
  const warning  = tradeDocs.filter(c => { const d = daysUntilExpiry(c.expiry_date); return d!==null && d>30 && d<=60; });
  // Group OCR/manual name variants while retaining a clean display name.
  const companyKey = name => {
    let cleaned = (name||"").replace(/\(\s*20\d{2}\s*\)/g, "").trim();
    // When OCR combines a legal entity with an affiliate/operating/group name,
    // use the first complete legal entity as the stable company identity.
    const primaryEntity = cleaned.match(/^(.+?\b(?:limited|ltd|ltee|ltée|incorporated|inc|corporation|corp|company|co|ulc|llc|llp|lp)\.?)(?:\s*(?:&|and|o\/?a|operating\s+as|d\/?b\/?a|dba)\s+.+)$/i);
    if (primaryEntity) cleaned = primaryEntity[1].trim();
    cleaned = cleaned.replace(/&/g, " and ");
    // Quebec numbered companies may be followed by different operating/trade
    // names. The corporation number is the stable legal-company identifier.
    const quebecNumber = cleaned.match(/\b(\d{4})\s*[-–—]\s*(\d{4})\s+qu[eé]bec\s+inc\b/i);
    if (quebecNumber) return `quebec${quebecNumber[1]}${quebecNumber[2]}`;
    // Remove equivalent legal suffixes. Repeat so names ending in combinations
    // such as "Company Limited" and "Co. Ltd." resolve to the same base name.
    let previous;
    do {
      previous = cleaned;
      cleaned = cleaned.replace(/[\s,.-]+(?:limited|ltd|ltee|ltée|incorporated|inc|corporation|corp|company|co|ulc|llc|llp|lp)\.?$/i, "").trim();
    } while (cleaned !== previous);
    return normEntity(cleaned);
  };
  const companyGroups = Object.values(tradeDocs.reduce((groups, doc) => {
    if (!doc.company_name) return groups;
    const key = companyKey(doc.company_name);
    if (!groups[key]) groups[key] = { key, name:doc.company_name.replace(/\s*\(\s*20\d{2}\s*\)\s*$/g, "").trim(), docs:[] };
    groups[key].docs.push(doc);
    return groups;
  }, {}));
  const companies = companyGroups.map(g=>g.name);
  const expiryCompanyGroups = Object.values([...expired,...critical,...warning].reduce((groups, doc) => {
    const key = companyKey(doc.company_name);
    const canonical = companyGroups.find(g=>g.key===key)?.name || doc.company_name || "Unknown Company";
    if (!groups[key]) groups[key] = { key, name:canonical, docs:[] };
    groups[key].docs.push(doc);
    return groups;
  }, {})).sort((a,b)=>a.name.localeCompare(b.name, undefined, { sensitivity:"base", numeric:true }));
  const complianceIssues = tradeDocs.filter(c => cglComplianceFlags(c).length > 0);

  // Company detail modal
  function CompanyModal({ name, onClose }) {
    const cDocs = tradeDocs.filter(c => companyKey(c.company_name) === companyKey(name));
    return (
      <div style={{ position:"fixed", inset:0, background:"#000c", zIndex:200, display:"flex", alignItems:"center", justifyContent:"center" }}
        onClick={e => e.target===e.currentTarget && onClose()}>
        <div style={{ background:C.card, border:`1px solid ${C.border}`, borderRadius:16, padding:28, width:"94%", maxWidth:560, maxHeight:"90vh", overflowY:"auto" }}>
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20 }}>
            <div style={{ fontWeight:800, fontSize:18 }}>🏢 {name}</div>
            <Badge color={C.purple}>{cDocs.length} doc{cDocs.length!==1?"s":""}</Badge>
          </div>
          {cDocs.sort((a,b) => (daysUntilExpiry(a.expiry_date)??9999) - (daysUntilExpiry(b.expiry_date)??9999)).map(c => {
            const s = expiryStatus(c.expiry_date);
            const flags = cglComplianceFlags(c);
            return (
              <div key={c.id} style={{ background:C.bg, borderRadius:10, padding:"13px 16px", marginBottom:10, border:`1px solid ${flags.length>0 ? C.red+"66" : s.level==="expired"||s.level==="critical" ? C.red+"44" : s.level==="warning" ? C.yellow+"44" : C.border}` }}>
                <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", flexWrap:"wrap", gap:8 }}>
                  <div style={{ fontWeight:700, fontSize:14 }}>{c.doc_type}</div>
                  <div style={{ display:"flex", gap:7, alignItems:"center" }}>
                    {(c.file_url||c.originalFile)&&<button onClick={e=>{ e.stopPropagation(); const src=c.file_url||c.originalFile; const isImg=/^data:image|\.(jpg|jpeg|png|gif|webp|heic)/i.test(src); const w=window.open(); w.document.write(isImg?`<html><body style="margin:0;background:#000;display:flex;align-items:center;justify-content:center;min-height:100vh"><img src="${src}" style="max-width:100%;max-height:100vh;object-fit:contain"></body></html>`:`<iframe src="${src}" width="100%" height="100%" style="border:none;position:fixed;top:0;left:0"></iframe>`); }} style={{background:"transparent",border:`1px solid ${C.blue}44`,color:C.blue,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>📄 View</button>}
                    <Badge color={s.color}>{s.label}</Badge>
                  </div>
                </div>
                <div style={{ display:"flex", gap:16, marginTop:7, fontSize:12, color:C.sub, flexWrap:"wrap" }}>
                  {c.issued_date  && <span>Issued: {c.issued_date}</span>}
                  {c.expiry_date  && <span>Expires: {c.expiry_date}</span>}
                  {c.doc_number   && <span>Doc #: {c.doc_number}</span>}
                  {c.issuing_body && <span>By: {c.issuing_body}</span>}
                </div>
                {c.doc_type === "CGL Insurance Certificate" && (
                  <div style={{ marginTop:8, fontSize:12, color:C.sub }}>
                    {c.per_occurrence_limit && <div>Per-occurrence limit: {c.per_occurrence_limit}</div>}
                    {c.certificate_holder && <div>Certificate holder: {c.certificate_holder}</div>}
                    {c.additional_insured && <div>Additional insured: {Array.isArray(c.additional_insured)?c.additional_insured.join(", "):c.additional_insured}</div>}
                  </div>
                )}
                {flags.length > 0 && (
                  <div style={{ marginTop:8, background:"#450a0a", border:`1px solid ${C.red}44`, borderRadius:7, padding:"8px 12px" }}>
                    {flags.map((f,i) => <div key={i} style={{ color:"#fca5a5", fontSize:12, fontWeight:600 }}>⚠ {f}</div>)}
                  </div>
                )}
                {c.notes && <div style={{ marginTop:6, fontSize:12, color:C.muted, fontStyle:"italic" }}>{c.notes}</div>}
              </div>
            );
          })}
          <button onClick={onClose} style={{ background:C.bg, color:C.muted, border:`1px solid ${C.border}`, borderRadius:9, padding:"10px 20px", fontWeight:700, cursor:"pointer", width:"100%", marginTop:8 }}>Close</button>
        </div>
      </div>
    );
  }

  const TAB = (t, label) => (
    <button onClick={() => setTab(t)} style={{
      padding:"8px 16px", borderRadius:8, cursor:"pointer", fontWeight:700, fontSize:12, border:"none",
      background: tab===t ? C.purple : "transparent", color: tab===t ? "#fff" : C.muted, transition:"all .15s", whiteSpace:"nowrap"
    }}>{label}</button>
  );

  const INPUT = (key, label, type="text", opts=null) => (
    <div style={{ marginBottom:12 }}>
      <label style={{ display:"block", color:C.muted, fontSize:10, fontWeight:700, letterSpacing:1, textTransform:"uppercase", marginBottom:4 }}>{label}</label>
      {opts
        ? <select value={manual[key]} onChange={e => setManual(m=>({...m,[key]:e.target.value}))}
            style={{ width:"100%", background:C.bg, border:`1px solid ${C.border}`, borderRadius:8, padding:"9px 12px", color:C.text, fontSize:14, boxSizing:"border-box" }}>
            <option value="">— select —</option>
            {opts.map(o => <option key={o} value={o}>{o}</option>)}
          </select>
        : <input type={type} value={manual[key]} onChange={e => setManual(m=>({...m,[key]:e.target.value}))}
            style={{ width:"100%", background:C.bg, border:`1px solid ${C.border}`, borderRadius:8, padding:"9px 12px", color:C.text, fontSize:14, boxSizing:"border-box" }} />
      }
    </div>
  );

  return (
    <div style={{ minHeight:"100vh", background:C.bg, color:C.text, fontFamily:"'DM Sans','Segoe UI',sans-serif", paddingBottom:60 }}>
      {toast && (
        <div style={{ position:"fixed", top:18, right:18, zIndex:999,
          background:toast.type==="err"?"#450a0a":"#052e16",
          color:toast.type==="err"?"#fca5a5":"#86efac",
          border:`1px solid ${toast.type==="err"?C.red:C.green}`,
          borderRadius:10, padding:"12px 22px", fontWeight:600, fontSize:14, boxShadow:"0 8px 32px #0009" }}>{toast.msg}</div>
      )}
      {selectedCompany && <CompanyModal name={selectedCompany} onClose={() => setSelectedCompany(null)} />}

      {/* Header */}
      <div style={{ background:C.card, borderBottom:`1px solid ${C.border}`, padding:"16px 28px", display:"flex", alignItems:"center", justifyContent:"space-between", flexWrap:"wrap", gap:12 }}>
        <div style={{ display:"flex", alignItems:"center", gap:13 }}>
          <button onClick={onBack} style={{ background:"transparent", border:`1px solid ${C.border}`, color:C.muted, borderRadius:8, padding:"6px 13px", fontWeight:700, fontSize:12, cursor:"pointer" }}>← Back</button>
          <div style={{ width:40, height:40, borderRadius:11, background:C.purple, display:"flex", alignItems:"center", justifyContent:"center", fontSize:20 }}>🦺</div>
          <div>
            <div style={{ fontWeight:800, fontSize:17 }}>Trade Documents</div>
            <div style={{ color:C.muted, fontSize:12 }}>{tradeDocs.length} documents · {companies.length} companies{expired.length>0?` · ⚠ ${expired.length} expired`:""}{ complianceIssues.length>0?` · 🚨 ${complianceIssues.length} compliance issue${complianceIssues.length>1?"s":""}`:""}</div>
          </div>
        </div>
        <div style={{ display:"flex", gap:8, alignItems:"center" }}>
          <span style={{ fontSize:11, color:storageReady?C.green:C.muted, fontWeight:700 }}>{storageReady ? "💾 Auto-saved" : "⏳ Loading..."}</span>
          <button onClick={()=>{ if(!window.confirm("Clear ALL trade documents? Worker certificates are not affected. This cannot be undone.")) return; setCerts(prev=>prev.filter(c=>c.category!=="trade")); showToast("Trade documents cleared."); }} style={{ background:"transparent", color:C.red, border:`1px solid ${C.red}44`, borderRadius:7, padding:"5px 11px", fontSize:11, fontWeight:700, cursor:"pointer" }}>🗑 Clear Data</button>
          <button onClick={exportXLSX} style={{ background:C.green, color:"#052e16", border:"none", borderRadius:9, padding:"10px 22px", fontWeight:800, fontSize:14, cursor:"pointer" }}>⬇ Export .xlsx</button>
        </div>
      </div>

      {/* Alert bar */}
      {(complianceIssues.length > 0 || expired.length > 0) && (
        <div style={{ background:"#450a0a", borderBottom:`1px solid ${C.red}`, padding:"10px 28px", display:"flex", alignItems:"center", gap:12, flexWrap:"wrap" }}>
          {complianceIssues.length>0 && <span style={{ color:C.red, fontWeight:800, fontSize:13 }}>🚨 {complianceIssues.length} CGL compliance issue{complianceIssues.length>1?"s":""}</span>}
          {expired.length>0  && <span style={{ color:C.yellow, fontWeight:800, fontSize:13 }}>⚠ {expired.length} expired document{expired.length>1?"s":""}</span>}
          <button onClick={() => setTab("compliance")} style={{ background:C.red+"22", color:C.red, border:`1px solid ${C.red}44`, borderRadius:6, padding:"4px 12px", fontSize:12, fontWeight:700, cursor:"pointer" }}>View →</button>
        </div>
      )}

      {/* Tabs */}
      <div style={{ padding:"14px 28px 0", display:"flex", gap:4, borderBottom:`1px solid ${C.border}`, overflowX:"auto" }}>
        {TAB("dashboard",   "📊 Dashboard")}
        {TAB("docs",        `🦺 Documents (${tradeDocs.length})`)}
        {TAB("companies",   `🏢 Companies (${companies.length})`)}
        {TAB("compliance",  `🚨 Compliance (${complianceIssues.length})`)}
        {TAB("expiring",    `⚠ Expiring (${expired.length+critical.length+warning.length})`)}
      </div>

      <div style={{ padding:"26px 28px" }}>

        {/* DASHBOARD */}
        {tab==="dashboard" && (
          <div>
            <div style={{ display:"flex", gap:14, flexWrap:"wrap", marginBottom:26 }}>
              <Stat label="Total Documents" value={tradeDocs.length}      sub="on file"                   color={C.purple} />
              <Stat label="Companies"       value={companies.length}      sub="tracked"                   color={C.blue}   />
              <Stat label="Compliance Issues" value={complianceIssues.length} sub={complianceIssues.length>0?"CGL review needed":"✓ none"} color={complianceIssues.length>0?C.red:C.green} />
              <Stat label="Expired"         value={expired.length}        sub={expired.length>0?"action required":"✓ none"} color={expired.length>0?C.red:C.green} />
            </div>

            {/* Upload zone */}
            <div
              onDragOver={e=>{e.preventDefault();setDrag(true);}}
              onDragLeave={()=>setDrag(false)}
              onDrop={e=>{e.preventDefault();setDrag(false);handleFiles(e.dataTransfer.files);}}
              onClick={()=>fileRef.current.click()}
              style={{ border:`2px dashed ${drag?C.purple:C.border}`, borderRadius:16, padding:"36px 24px", textAlign:"center", cursor:"pointer", background:drag?C.purple+"11":C.card, transition:"all .2s", marginBottom:16 }}>
              <div style={{ fontSize:36, marginBottom:10 }}>📎</div>
              <div style={{ fontWeight:700, fontSize:16, marginBottom:6 }}>Scan a Trade Document</div>
              <div style={{ color:C.muted, fontSize:13, marginBottom:6 }}>WCB clearance letter, COR certification, or CGL insurance certificate · Photo or PDF</div>
              <div style={{ color:C.muted, fontSize:12 }}>Drag & drop or click to browse</div>
              <input ref={fileRef} type="file" multiple accept="image/*,application/pdf" style={{ display:"none" }} onChange={e=>handleFiles(e.target.files)} />
            </div>

            {loading && (
              <div style={{ background:"#1e3a5f", border:`1px solid ${C.blue}`, borderRadius:11, padding:"13px 20px", color:"#93c5fd", fontWeight:600, marginBottom:16 }}>
                ⏳ {loadMsg || "Processing…"}
              </div>
            )}

            <div style={{ display:"flex", gap:12, flexWrap:"wrap", marginBottom:28 }}>
              <button onClick={()=>setManualOpen(true)} style={{ background:C.card, border:`1px solid ${C.border}`, color:C.text, borderRadius:9, padding:"10px 20px", fontWeight:700, cursor:"pointer", fontSize:13 }}>✏️ Add Manually</button>
            </div>

            <div style={{ background:"#1a1040", border:`1px solid ${C.purple}44`, borderRadius:14, padding:"20px 24px" }}>
              <div style={{ fontWeight:700, fontSize:15, marginBottom:8 }}>🚨 CGL Compliance Check</div>
              <div style={{ color:C.sub, fontSize:13, lineHeight:1.7 }}>
                Every CGL Insurance Certificate is automatically checked for a per-occurrence limit of at least $5,000,000, with certificate holder "{CGL_CERT_HOLDER_LABEL}" and additional insured listing both "{CGL_ADDITIONAL_INSURED_LABELS[0]}" and "{CGL_ADDITIONAL_INSURED_LABELS[1]}". Anything that doesn't match shows up in the Compliance tab.
              </div>
            </div>
          </div>
        )}

        {/* DOCUMENTS LIST */}
        {tab==="docs" && (
          <div>
            <div style={{ fontWeight:700, fontSize:18, marginBottom:16 }}>Document Log</div>
            {tradeDocs.length===0
              ? <div style={{ color:C.muted, textAlign:"center", padding:"60px 0" }}>No trade documents yet. Scan one to get started.</div>
              : [...tradeDocs].sort((a,b)=>(daysUntilExpiry(a.expiry_date)??9999)-(daysUntilExpiry(b.expiry_date)??9999)).map(c => {
                const s = expiryStatus(c.expiry_date);
                const flags = cglComplianceFlags(c);
                return (
                  <div key={c.id} onClick={()=>setSelectedCompany(c.company_name)} style={{ background:C.card, border:`1px solid ${flags.length>0?C.red+"66":s.level==="expired"||s.level==="critical"?C.red+"55":s.level==="warning"?C.yellow+"44":C.border}`, borderRadius:12, padding:"15px 20px", marginBottom:10, cursor:"pointer" }}>
                    <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", flexWrap:"wrap", gap:8, marginBottom:7 }}>
                      <div>
                        <span style={{ fontWeight:800, fontSize:15 }}>🏢 {c.company_name||"Unknown Company"}</span>
                      </div>
                      <div style={{ display:"flex", gap:7, alignItems:"center" }}>
                        {flags.length>0 && <Badge color={C.red}>⚠ compliance</Badge>}
                        <Badge color={s.color}>{s.label}</Badge>
                        {(c.file_url||c.originalFile)&&<button onClick={e=>{ e.stopPropagation(); const src=c.file_url||c.originalFile; const isImg=/^data:image|\.(jpg|jpeg|png|gif|webp|heic)/i.test(src); const w=window.open(); w.document.write(isImg?`<html><body style="margin:0;background:#000;display:flex;align-items:center;justify-content:center;min-height:100vh"><img src="${src}" style="max-width:100%;max-height:100vh;object-fit:contain"></body></html>`:`<iframe src="${src}" width="100%" height="100%" style="border:none;position:fixed;top:0;left:0"></iframe>`); }} style={{background:"transparent",border:`1px solid ${C.blue}44`,color:C.blue,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>📄 View</button>}
                        <button onClick={e=>{ e.stopPropagation(); if(window.confirm(`Delete document for ${c.company_name}?`)) setCerts(prev=>prev.filter(x=>x.id!==c.id)); }} style={{ background:"transparent", border:`1px solid ${C.red}44`, color:C.red, borderRadius:6, padding:"3px 9px", fontSize:12, fontWeight:700, cursor:"pointer" }}>✕</button>
                      </div>
                    </div>
                    <div style={{ fontWeight:600, color:C.purple, fontSize:14, marginBottom:6 }}>{c.doc_type||"Unknown Document"}</div>
                    <div style={{ display:"flex", gap:16, fontSize:12, color:C.sub, flexWrap:"wrap" }}>
                      {c.issued_date  && <span>Issued: {c.issued_date}</span>}
                      {c.expiry_date  && <span>Expires: {c.expiry_date}</span>}
                      {c.doc_number   && <span>Doc #: {c.doc_number}</span>}
                      {c.issuing_body && <span>By: {c.issuing_body}</span>}
                    </div>
                  </div>
                );
              })
            }
          </div>
        )}

        {/* COMPANIES */}
        {tab==="companies" && (
          <div>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-end", gap:12, flexWrap:"wrap", marginBottom:16 }}>
              <div>
                <div style={{ fontWeight:700, fontSize:18 }}>Trade Companies & Documents</div>
                <div style={{ color:C.muted, fontSize:12, marginTop:4 }}>Select a company to see its requirements and files.</div>
              </div>
              <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
                <input value={companySearch} onChange={e=>setCompanySearch(e.target.value)} placeholder="Search companies…" style={{ width:210, background:C.card, border:`1px solid ${C.border}`, borderRadius:8, padding:"8px 11px", color:C.text, fontSize:12 }} />
                {[['all','All'],['action','Action Required'],['expired','Expired'],['missing','Missing'],['complete','Complete']].map(([id,label])=><button key={id} onClick={()=>setCompanyFilter(id)} style={{ background:companyFilter===id?C.purple:"transparent", color:companyFilter===id?"#fff":C.muted, border:`1px solid ${companyFilter===id?C.purple:C.border}`, borderRadius:7, padding:"7px 10px", fontSize:11, fontWeight:700, cursor:"pointer" }}>{label}</button>)}
              </div>
            </div>
            {companies.length===0
              ? <div style={{ color:C.muted, textAlign:"center", padding:"60px 0" }}>No companies yet. Scan a document to add one.</div>
              : companyGroups.map(group => {
                const name=group.name, cDocs=group.docs;
                const cExpired = cDocs.filter(c=>{ const d=daysUntilExpiry(c.expiry_date); return d!==null&&d<0; });
                const cIssues = cDocs.filter(c=>cglComplianceFlags(c).length>0);
                const presentTypes = new Set(cDocs.map(c=>c.doc_type));
                const missingTypes = TRADE_DOC_TYPES.filter(t=>!presentTypes.has(t));
                const hasIssues = cExpired.length>0||cIssues.length>0||missingTypes.length>0;
                return {group,name,cDocs,cExpired,cIssues,presentTypes,missingTypes,hasIssues};
              }).filter(x=>{
                const search=x.name.toLowerCase().includes(companySearch.trim().toLowerCase());
                const filter=companyFilter==='all'||(companyFilter==='action'&&x.hasIssues)||(companyFilter==='expired'&&x.cExpired.length)||(companyFilter==='missing'&&x.missingTypes.length)||(companyFilter==='complete'&&!x.hasIssues);
                return search&&filter;
              }).sort((a,b)=>a.name.localeCompare(b.name, undefined, { sensitivity:"base", numeric:true })).map(({group,name,cDocs,cExpired,cIssues,presentTypes,missingTypes,hasIssues}) => {
                const isOpen=expandedCompany===group.key;
                return (
                  <div key={group.key} style={{ background:C.card, border:`1px solid ${cIssues.length||cExpired.length?C.red+"66":missingTypes.length?C.yellow+"44":C.border}`, borderRadius:11, marginBottom:8, overflow:"hidden" }}>
                    <div onClick={()=>setExpandedCompany(isOpen?null:group.key)} style={{ display:"grid", gridTemplateColumns:"minmax(220px,2fr) repeat(4,minmax(80px,.6fr)) 24px", gap:10, alignItems:"center", padding:"13px 16px", cursor:"pointer" }}>
                      <div style={{fontWeight:800,fontSize:14}}>🏢 {name}</div>
                      <div style={{color:C.sub,fontSize:12}}><b style={{color:C.text}}>{presentTypes.size}/{TRADE_DOC_TYPES.length}</b> document types</div>
                      <div>{missingTypes.length?<Badge color={C.yellow}>{missingTypes.length} missing</Badge>:<Badge color={C.green}>None missing</Badge>}</div>
                      <div>{cExpired.length?<Badge color={C.red}>{cExpired.length} expired</Badge>:<span style={{color:C.muted,fontSize:11}}>No expired</span>}</div>
                      <div>{cIssues.length?<Badge color={C.red}>{cIssues.length} issue{cIssues.length!==1?'s':''}</Badge>:!hasIssues?<Badge color={C.green}>Complete</Badge>:<span style={{color:C.muted,fontSize:11}}>Action required</span>}</div>
                      <div style={{color:C.muted,transform:isOpen?'rotate(180deg)':'none'}}>⌄</div>
                    </div>
                    {isOpen&&<div style={{borderTop:`1px solid ${C.border}`,padding:"8px 16px 14px",background:C.bg+"88"}}>
                      {TRADE_DOC_TYPES.map(type=>{
                        const docs=cDocs.filter(c=>c.doc_type===type);
                        if(!docs.length)return <div key={type} style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:12,padding:"9px 8px",borderBottom:`1px solid ${C.border}55`}}><span style={{fontSize:12,color:C.sub}}>{type}</span><button onClick={()=>{setManual(m=>({...m,company_name:name,doc_type:type}));setManualOpen(true);}} style={{background:C.yellow+"18",color:C.yellow,border:`1px solid ${C.yellow}44`,borderRadius:6,padding:"4px 9px",fontSize:11,fontWeight:700,cursor:"pointer"}}>Missing · Add</button></div>;
                        return docs.map(c=>{const s=expiryStatus(c.expiry_date),flags=cglComplianceFlags(c),hasFile=!!(c.file_url||c.originalFile);return <div key={c.id} onClick={()=>viewTradeDocument(c)} role="button" tabIndex={0} onKeyDown={e=>{if(e.key==='Enter'||e.key===' ')viewTradeDocument(c)}} title={hasFile?'Click to view document':'No uploaded file attached'} style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:12,padding:"11px 8px",borderBottom:`1px solid ${C.border}55`,flexWrap:"wrap",cursor:hasFile?'pointer':'default',borderRadius:6}}><div><div style={{fontSize:12,fontWeight:700,color:hasFile?C.text:C.sub}}>📄 {type}</div><div style={{fontSize:10,color:C.muted}}>{c.expiry_date?`Expires ${c.expiry_date}`:'No expiry date recorded'} · {hasFile?'Click to view':'No file attached'}</div></div><div style={{display:"flex",gap:6,alignItems:"center"}}>{flags.length>0&&<Badge color={C.red}>Compliance issue</Badge>}<Badge color={s.color}>{s.label}</Badge>{hasFile&&<span style={{color:C.blue,fontSize:11,fontWeight:800,padding:"3px 8px",border:`1px solid ${C.blue}44`,borderRadius:6}}>View document ↗</span>}</div></div>})
                      })}
                      <div style={{display:"flex",justifyContent:"flex-end",marginTop:10}}><button onClick={()=>{setManual(m=>({...m,company_name:name,doc_type:""}));setManualOpen(true);}} style={{background:C.purple,color:"#fff",border:"none",borderRadius:7,padding:"7px 12px",fontSize:11,fontWeight:800,cursor:"pointer"}}>＋ Add Document</button></div>
                    </div>}
                  </div>
                );
              })
            }
          </div>
        )}

        {/* COMPLIANCE */}
        {tab==="compliance" && (
          <div>
            <div style={{ fontWeight:700, fontSize:18, marginBottom:6 }}>CGL Compliance Issues</div>
            <div style={{ color:C.muted, fontSize:13, marginBottom:22 }}>Certificates that don't meet the $5,000,000 limit, certificate holder, or additional insured requirements</div>
            {complianceIssues.length===0
              ? <div style={{ background:"#052e16", border:`1px solid ${C.green}44`, borderRadius:14, padding:"32px 24px", textAlign:"center" }}>
                  <div style={{ fontSize:32, marginBottom:10 }}>✅</div>
                  <div style={{ fontWeight:700, fontSize:16, color:C.green }}>All CGL certificates on file are compliant</div>
                </div>
              : complianceIssues.map(c => {
                const flags = cglComplianceFlags(c);
                return (
                  <div key={c.id} onClick={()=>setSelectedCompany(c.company_name)} style={{ background:C.card, border:`1px solid ${C.red}55`, borderRadius:11, padding:"14px 18px", marginBottom:9, cursor:"pointer" }}>
                    <div style={{ display:"flex", justifyContent:"space-between", flexWrap:"wrap", gap:8, marginBottom:8 }}>
                      <span style={{ fontWeight:800 }}>🏢 {c.company_name||"Unknown"}</span>
                      <Badge color={C.red}>{flags.length} issue{flags.length>1?"s":""}</Badge>
                    </div>
                    {flags.map((f,i) => <div key={i} style={{ color:"#fca5a5", fontSize:12, fontWeight:600, marginBottom:3 }}>⚠ {f}</div>)}
                  </div>
                );
              })
            }
          </div>
        )}

        {/* EXPIRING */}
        {tab==="expiring" && (
          <div>
            <div style={{ fontWeight:700, fontSize:18, marginBottom:6 }}>Expiry Alerts</div>
            <div style={{ color:C.muted, fontSize:13, marginBottom:22 }}>Documents expired or expiring within 60 days</div>
            {expired.length===0 && critical.length===0 && warning.length===0
              ? <div style={{ background:"#052e16", border:`1px solid ${C.green}44`, borderRadius:14, padding:"32px 24px", textAlign:"center" }}>
                  <div style={{ fontSize:32, marginBottom:10 }}>✅</div>
                  <div style={{ fontWeight:700, fontSize:16, color:C.green }}>All documents are current</div>
                  <div style={{ color:C.muted, fontSize:13, marginTop:6 }}>No expirations within 60 days</div>
                </div>
              : <div>
                {expiryCompanyGroups.map(group=>{
                  const sortedDocs=[...group.docs].sort((a,b)=>(daysUntilExpiry(a.expiry_date)??9999)-(daysUntilExpiry(b.expiry_date)??9999));
                  const expiredCount=group.docs.filter(c=>(daysUntilExpiry(c.expiry_date)??0)<0).length;
                  const soonCount=group.docs.length-expiredCount;
                  return <div key={group.key} style={{background:C.card,border:`1px solid ${expiredCount?C.red+"55":C.yellow+"44"}`,borderRadius:11,marginBottom:10,overflow:"hidden"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,flexWrap:"wrap",padding:"13px 18px",borderBottom:`1px solid ${C.border}`}}>
                      <span style={{fontWeight:800,fontSize:14}}>🏢 {group.name}</span>
                      <div style={{display:"flex",gap:6}}>{expiredCount>0&&<Badge color={C.red}>{expiredCount} expired</Badge>}{soonCount>0&&<Badge color={C.yellow}>{soonCount} expiring soon</Badge>}</div>
                    </div>
                    <div style={{padding:"4px 18px 8px"}}>{sortedDocs.map(c=>{const s=expiryStatus(c.expiry_date),hasFile=!!(c.file_url||c.originalFile);return <div key={c.id} onClick={()=>viewTradeDocument(c)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:12,flexWrap:"wrap",padding:"10px 2px",borderBottom:`1px solid ${C.border}55`,cursor:hasFile?"pointer":"default"}}>
                      <div><div style={{color:C.purple,fontWeight:700,fontSize:12}}>📄 {c.doc_type}</div><div style={{fontSize:11,color:C.sub}}>{c.expiry_date?`Expires: ${c.expiry_date}`:"No expiry date"}{hasFile?" · Click to view":""}</div></div>
                      <Badge color={s.color}>{s.label}</Badge>
                    </div>})}</div>
                  </div>;
                })}
              </div>
            }
          </div>
        )}
      </div>

      {/* Manual entry modal */}
      {manualOpen && (
        <div style={{ position:"fixed", inset:0, background:"#000b", zIndex:100, display:"flex", alignItems:"center", justifyContent:"center" }}
          onClick={e=>e.target===e.currentTarget&&setManualOpen(false)}>
          <div style={{ background:C.card, border:`1px solid ${C.border}`, borderRadius:16, padding:30, width:"92%", maxWidth:500, maxHeight:"90vh", overflowY:"auto" }}>
            <div style={{ fontWeight:800, fontSize:18, marginBottom:20 }}>✏️ Add Trade Document Manually</div>
            {INPUT("company_name","Company / Trade Name *")}
            {INPUT("doc_type","Document Type *","text",TRADE_DOC_TYPES)}
            {INPUT("doc_number","Document / Policy Number")}
            {INPUT("issuing_body","Issuing Body / Insurer")}
            {INPUT("issued_date","Issue Date","date")}
            {INPUT("expiry_date","Expiry Date","date")}
            {manual.doc_type === "CGL Insurance Certificate" && <>
              {INPUT("per_occurrence_limit","Per-Occurrence Limit ($)","number")}
              {INPUT("certificate_holder","Certificate Holder")}
              {INPUT("additional_insured","Additional Insured (comma-separated)")}
            </>}
            {INPUT("notes","Notes")}
            {manual.expiry_date && (() => {
              const s = expiryStatus(manual.expiry_date);
              if (s.level==="none") return null;
              return <div style={{ background:s.color+"15", border:`1px solid ${s.color}44`, borderRadius:8, padding:"9px 14px", marginBottom:12, fontSize:13, color:s.color, fontWeight:600 }}>{s.label}</div>;
            })()}
            <div style={{ display:"flex", gap:10, marginTop:18 }}>
              <button onClick={addManual} style={{ background:C.purple, color:"#fff", border:"none", borderRadius:9, padding:"11px 0", fontWeight:800, cursor:"pointer", flex:1 }}>Add Document</button>
              <button onClick={()=>setManualOpen(false)} style={{ background:C.bg, color:C.muted, border:`1px solid ${C.border}`, borderRadius:9, padding:"11px 18px", fontWeight:700, cursor:"pointer" }}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// CONCRETE MODULE (full v2 app, wrapped)
// ═══════════════════════════════════════════════════════════════════════════════
function ConcreteModule({ onBack }) {
  const [tickets, setTickets]   = useState([]);
  const [invoices, setInvoices] = useState([]);
  const [tab, setTab]           = useState("dashboard");
  const [loading, setLoading]   = useState(false);
  const [loadMsg, setLoadMsg]   = useState("");
  const [toast, setToast]       = useState(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [drag, setDrag]         = useState(false);
  const [invDrag, setInvDrag]   = useState(false);
  const [selectedInvoice, setSelectedInvoice] = useState(null);
  const [selectedTicket,  setSelectedTicket]  = useState(null);
  const [ratePerM3, setRatePerM3] = useState("");
  const [manual, setManual] = useState({ date:"",ticket_number:"",supplier:"",ticket_use:"structural",mix_design:"",volume_m3:"",volume_yd3:"",area:"",item:"",invoice_number:"",notes:"" });
  const [reviewQueue, setReviewQueue] = useState([]); // tickets pending area/element confirmation
  const [tests, setTests] = useState([]);
  const [testSearch, setTestSearch] = useState("");
  const [testView, setTestView] = useState("attention");
  const [expandedTests, setExpandedTests] = useState({});
  const [expandedTicketDates, setExpandedTicketDates] = useState({});
  const [expandedInvoiceDates, setExpandedInvoiceDates] = useState({});
  const [testDrag, setTestDrag] = useState(false);
  const [storageReady, setStorageReady] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saveStatus, setSaveStatus] = useState("loading");
  const [ticketSearch, setTicketSearch] = useState("");
  const [invoiceSearch, setInvoiceSearch] = useState("");
  const [costView, setCostView] = useState("categories");
  const [deletedRecords, setDeletedRecords] = useState([]);
  const [deletedOpen, setDeletedOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const skipInitialSaveRef = useRef(true);
  const fileRef    = useRef();
  const invFileRef = useRef();

  useEffect(() => {
    let cancelled=false;
    async function loadConcreteData(){
      for(let attempt=0;attempt<3;attempt++){
        const saved=await storageGet("concrete-data");
        if(cancelled)return;
        if(Array.isArray(saved?.tickets) &&
          [saved.invoices, saved.tests, saved.deletedRecords].every(records => records == null || Array.isArray(records))){
          const locationMigration = migrateConcreteTicketsV17(saved?.tickets || []);
          const foundationMigration = migrateFoundationScopeV195(locationMigration.tickets);
          const pumpMigration = migratePumpSlipAuthority(foundationMigration.tickets);
          setTickets(pumpMigration.tickets);
          if(saved?.invoices) setInvoices(saved.invoices);
          if(saved?.tests)    setTests(saved.tests);
          if(saved?.deletedRecords) setDeletedRecords(saved.deletedRecords);
          if(locationMigration.changed || foundationMigration.changed || pumpMigration.changed){
            const migrationSaved = await storageSet("concrete-data", { ...saved, tickets:pumpMigration.tickets });
            if(!migrationSaved) console.error("concrete ticket migration could not be saved");
          }
          if(cancelled)return;
          skipInitialSaveRef.current=true;
          setStorageReady(true);
          setSaveStatus("saved");
          return;
        }
        await new Promise(resolve=>setTimeout(resolve,500*(attempt+1)));
      }
      if(!cancelled){
        setSaveStatus("error");
      }
    }
    loadConcreteData();
    return()=>{cancelled=true;};
  }, [loadAttempt]);

  useEffect(() => {
    if (!storageReady) return;
    if(skipInitialSaveRef.current){
      skipInitialSaveRef.current=false;
      return;
    }
    setSaveStatus("saving");
    const timer=setTimeout(async()=>{
      const ok=await storageSet("concrete-data", { tickets, invoices, tests, deletedRecords });
      setSaveStatus(ok?"saved":"error");
      if (!ok) showToast("Could not save after 3 attempts. Keep this page open and try the action again.", "err");
    },500);
    return()=>clearTimeout(timer);
  }, [tickets, invoices, tests, deletedRecords, storageReady]);

  function showToast(msg, type="ok") { setToast({msg,type}); setTimeout(()=>setToast(null),3500); }
  function deleteTicket(ticket){
    setDeletedRecords(prev=>[{kind:"ticket",record:ticket,deleted_at:new Date().toISOString()},...prev].slice(0,25));
    setTickets(prev=>prev.filter(x=>x.id!==ticket.id));
    showToast(`Ticket #${ticket.ticket_number||"—"} deleted — it can be restored from Recently Deleted.`);
  }
  function deleteInvoice(invoice){
    setDeletedRecords(prev=>[{kind:"invoice",record:invoice,deleted_at:new Date().toISOString()},...prev].slice(0,25));
    setInvoices(prev=>prev.filter(x=>x.id!==invoice.id));
    showToast(`Invoice ${invoice.invoice_number||"—"} deleted — it can be restored from Recently Deleted.`);
  }
  function undoDelete(entry){
    if(entry.kind==="ticket"){
      const key=ticketNumberKey(entry.record.ticket_number);
      if(key&&tickets.some(t=>ticketNumberKey(t.ticket_number)===key)){
        showToast(`Ticket #${entry.record.ticket_number} is already in the log and cannot be restored twice.`,"err");
        return;
      }
      setTickets(prev=>[...prev,entry.record]);
    }else{
      setInvoices(prev=>[...prev,entry.record]);
    }
    setDeletedRecords(prev=>prev.filter(x=>x!==entry));
    showToast(`${entry.kind==="ticket"?"Ticket":"Invoice"} restored ✓`);
  }
  async function copyFeedbackTemplate(){
    const template=`Fortuna Tracker Feedback — v${APP_VERSION}

Date/time:
Your name:
Page/tab:
What were you trying to do?
What did you expect to happen?
What actually happened?
Ticket or invoice number (if applicable):
Browser/device:
Screenshot attached: Yes / No`;
    try{
      await navigator.clipboard.writeText(template);
      showToast("Feedback template copied ✓");
    }catch{
      showToast("Could not copy automatically—please select the template manually.","err");
    }
  }
  async function toB64(file) { return new Promise((res,rej)=>{ const r=new FileReader(); r.onload=()=>res(r.result.split(",")[1]); r.onerror=rej; r.readAsDataURL(file); }); }
  async function toDataURL(file) { return new Promise((res,rej)=>{ const r=new FileReader(); r.onload=()=>res(r.result); r.onerror=rej; r.readAsDataURL(file); }); }

  async function extractTicket(file) {
    const b64 = await toB64(file);
    const isPDF = file.type==="application/pdf";
    const block = isPDF ? {type:"document",source:{type:"base64",media_type:"application/pdf",data:b64}} : {type:"image",source:{type:"base64",media_type:file.type,data:b64}};
    const mpaRef = Object.entries(MPA_SPEC).map(([key,mpa])=>{
      const [area,item]=key.split("|||");
      return `${area} ${item}: ${mpa}`;
    }).join(", ");
    const prompt = `You are a construction data extraction assistant. This file may contain ONE or MULTIPLE concrete delivery dockets AND separate pumping/equipment slips. Extract EVERY concrete ticket and EVERY pumping slip as its own record. Do not ignore the last page just because it is a different form.
Project areas: ${AREAS.join(", ")}. Element types: ${ITEMS.join(", ")}.

CRITICAL FIELD EXTRACTION RULES — read carefully:

1. ticket_number: For a concrete delivery ticket, read ONLY from the box explicitly labelled "TICKET NO", "NO. BILLET", or "TICKET NO / NO. BILLET". For a separate "EXTRA WORK ORDERS / HOURLY EQUIPMENT RENTALS" pumping form, use the number labelled "Slip No." as ticket_number. Do NOT use ORDER NO, PO number, customer number, or unit number.

2. mix_design (MOST IMPORTANT): You must find the concrete STRENGTH in MPa. Look for ANY of these:
   - A field labelled "PRODUCT CODE" or "CODE DU PRODUIT" — will contain codes like "Q35NA1A", "Q25NB1A", "HRWR10"
   - A field labelled "MIX DESIGN" or "DESIGNATION"
   - Text anywhere on the ticket showing a number followed by "MPA" or "MPa" such as "35MPA N 20MM", "25 MPA", "32MPa"
   - On Quality Concrete tickets, look in the middle section of the ticket for the product/mix code row
   - The strength will be a number like 25, 32, or 35 followed by MPa
   - DO NOT use "ULTRA SLUMP", slump values in mm, or admixture descriptions as the mix_design
   - If you find a product code like "Q35NA1A" extract it AND note the 35 MPa strength
   - Return the full mix description you find, e.g. "35 MPa N 20mm" or "Q35NA1A — 35 MPa"
   - If the product code is partially visible but you can see a number (e.g. "Q35" or "35N"), return what you can see like "Q35NA1A" or "35 MPa"
   - If truly unreadable, return null. NEVER guess the strength; the user must review it.
   - NEVER return "ULTRA SLUMP" or slump/admixture descriptions as the mix_design

3. volume_m3: Read from "QUANTITY" or "QUANTITE" field — a number like 8.00, 7.50 in m³. Do NOT use yd³ values here.

4. date: The delivery/load date on the ticket in YYYY-MM-DD format. Read the printed dispatch date exactly. This project is active in 2026. For example, printed 2026/07/20 or handwritten 20/07/26 means 2026-07-20 — never 2020-07-26. Do not swap the day with digits from the year.

4A. location: Treat the printed WORK TYPE as authoritative when it clearly
names a project location. In particular, "CRANE BASE" means area "Crane Base"
and item "Pad footings"; "MUD SLAB" means area "Mud Slabs" and item "Slabs".
When the printed location identifies a foundation or frost wall, use
"Foundation Wall / Frost Wall". For a shear wall explicitly identified as
integral with a foundation wall, use "Shear Wall - Integral with Foundation Wall".
Choose the area from the printed level when known. Do not infer wall type from MPa.

4B. ticket_use: choose exactly one of "structural", "pump_priming_grout", or
"misc_non_structural". Use "pump_priming_grout" when the delivered product is
described as grout (for example "45 MPa Grout Plain") and appears to be pump
priming/line grout rather than a structural concrete placement. Use
"misc_non_structural" for other delivered material that is not part of the
structural concrete takeoff. Otherwise use "structural". For either
non-structural choice, return null for area and item; do not invent a building
location.

5. pumping: Look for a line item labelled "Pumping", "Pump", or "Pompage" on a delivery ticket AND look for a separate yellow or white "EXTRA WORK ORDERS / HOURLY EQUIPMENT RENTALS" form where TYPE OF EQUIPMENT says Pump. A pumping form is a valid record even though it has no concrete mix design. Extract:
   - pump_volume_m3: the volume pumped in m³ (e.g. 8.00)
   - pump_cost: the dollar amount charged for pumping (e.g. 450.00, as a number without $ sign)
   - pump_hours_worked: the number under TIME WORKED
   - pump_travel_hours: the number under TRAVEL TIME
   - pump_hours_charged: the number under TOTAL HOURS CHARGED
   - For a pumping form, put the pump unit number in truck_number and the operator/laborer in driver.
   - For a pumping form, set volume_m3 and volume_yd3 to null. The number under MATERIALS / QUANTITY USED is pump_volume_m3 and must not be counted again as delivered concrete.
   - pump_category: choose exactly one of: ${PUMP_CATEGORIES.join(", ")}. Use the form's description of work. "Mud slab" means "Mud Slabs"; do not also classify it as "Slab on Grade".
   - Use the description of work to select area/item. "Mud slab" should be area "Mud Slabs" and item "Slabs".
   If no pumping information exists on this record, return null for all pumping fields.

6. charge_items: Extract EVERY separately printed charge or product row on the concrete ticket, including the base concrete row and extras such as set retarder, water reducer, accelerator, fibre, air entrainment, hot water, winter heat, colour and other admixtures. Keep the printed description. Ocean wording such as "SUPER 7 / 175 MM" is a superplasticizer charge row and must be included. For each row return quantity, printed unit, unit price and amount when shown. Do not invent a price or amount. Do not include headings or totals.

Return ONLY a valid JSON array (even if only one ticket). No markdown, no explanation:
[{"date":"YYYY-MM-DD","ticket_number":"ticket number or pumping Slip No.","supplier":"supplier name","ticket_use":"structural|pump_priming_grout|misc_non_structural","mix_design":"MPa strength and mix code, or null for pumping slip","volume_m3":number or null,"volume_yd3":number or null,"pump_volume_m3":number or null,"pump_cost":number or null,"pump_hours_worked":number or null,"pump_travel_hours":number or null,"pump_hours_charged":number or null,"pump_category":"one exact pumping budget category or null","area":"best match from area list or null","item":"best match from element list or null","invoice_number":"string or null","driver":"driver or pump operator","truck_number":"truck or pump unit number","charge_items":[{"description":"exact printed description","quantity":number or null,"unit":"printed unit or null","unit_price":number or null,"amount":number or null}],"notes":"string or null"}]`;
    // Multi-page ticket PDFs can contain many records. A 4,000-token response
    // limit can cut the JSON array off mid-record, which makes it impossible to
    // parse even though Claude read the PDF successfully.
    const res = await fetch("/api/claude",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({model:"claude-sonnet-4-6",max_tokens:16000,messages:[{role:"user",content:[block,{type:"text",text:prompt}]}]})});
    const data = await res.json();
    if(data.error) throw new Error("API error: "+(data.error.message||JSON.stringify(data.error)));
    const text = data.content?.map(b=>b.text||"").join("")||"";
    if(!text) throw new Error("Empty API response (HTTP "+res.status+")");
    if(data.stop_reason === "max_tokens") {
      throw new Error("The PDF contains too many tickets to finish reading in one response. Split it into two smaller PDFs and upload each one.");
    }
    const parsed = extractJSON(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  async function extractInvoice(file) {
    const b64 = await toB64(file);
    const isPDF = file.type==="application/pdf";
    const block = isPDF ? {type:"document",source:{type:"base64",media_type:"application/pdf",data:b64}} : {type:"image",source:{type:"base64",media_type:file.type,data:b64}};
    const prompt = `You are a construction accounts assistant. Extract ALL information from this concrete supplier invoice OR CREDIT MEMO. Preserve EVERY invoice line separately, including concrete mixes, grout, set retarder, water reducer, accelerator, fibres, heat, pumping, environmental fees, taxes and credits. Read quantities exactly as printed. For CREDIT MEMOS set document_type to "credit_memo", copy original invoice numbers to credit_invoice_numbers (not ticket_numbers), and preserve negative/credit amount. For standard invoices set document_type to "invoice".
For total_volume_m3, sum ONLY the quantities of the base concrete and grout material rows. Do not count admixture, waterproofing, environmental-fee, pumping, or other extra-charge quantities as additional delivered volume. For example, 1.00 m³ grout + 7.65 m³ concrete + 38.25 m³ concrete equals 46.90 m³ total volume.
If the invoice states that it is a rebill/reissue/replacement of another invoice (for example "Rebill-C25716"), return that original invoice number in rebill_of_invoice_number. A rebill is still a positive invoice unless the document itself prints negative credit amounts. Preserve the rebill wording in notes as well.
Return ONLY valid JSON (no markdown):
{"document_type":"invoice or credit_memo","credit_invoice_numbers":["original invoice numbers referenced on credit"],"invoice_number":"string","invoice_date":"YYYY-MM-DD","supplier":"name","total_amount":number or null,"currency":"CAD/USD/AUD","ticket_numbers":["array"],"total_volume_m3":number or null,"total_volume_yd3":number or null,"rebill_of_invoice_number":"string or null","line_items":[{"description":"string","quantity":number or null,"unit":"string","unit_price":number or null,"amount":number or null}],"notes":"string or null"}`;
    const res = await fetch("/api/claude",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({model:"claude-sonnet-4-6",max_tokens:4000,messages:[{role:"user",content:[block,{type:"text",text:prompt}]}]})});
    const data = await res.json();
    if(data.error) throw new Error("API error: "+(data.error.message||JSON.stringify(data.error)));
    const text = data.content?.map(b=>b.text||"").join("")||"";
    if(!text) throw new Error("Empty API response (HTTP "+res.status+")");
    return extractJSON(text);
  }

  function suggestLocation(ticketMpa, currentTickets) {
    const ticketMpaNum = parseMpaNum(ticketMpa);
    // Build poured map from ALL tickets including pending batch
    const poured = {};
    currentTickets.forEach(t => {
      if (!isStructuralTicket(t) || !t.area || !t.item) return;
      const key = `${t.area}|||${ticketScopeItem(t.item)}`;
      poured[key] = (poured[key] || 0) + (parseFloat(t.volume_m3) || 0);
    });
    // Walk SCOPE in order — first line where MPa matches AND still has capacity
    for (const row of SCOPE) {
      if (!row.area || !row.item || !row.mpa) continue;
      const specNum = parseMpaNum(row.mpa);
      if (!ticketMpaNum || !specNum) continue;
      if (specNum !== ticketMpaNum) continue;
      const key = `${row.area}|||${row.item}`;
      const alreadyPoured = poured[key] || 0;
      const remaining = row.m3 - alreadyPoured;
      if (remaining > 0.01) {
        return { area: row.area, item: row.item, specMpa: row.mpa };
      }
    }
    // Fallback — first MPa match regardless of remaining
    for (const row of SCOPE) {
      if (!row.area || !row.item || !row.mpa) continue;
      const specNum = parseMpaNum(row.mpa);
      if (ticketMpaNum && specNum && specNum === ticketMpaNum) {
        return { area: row.area, item: row.item, specMpa: row.mpa };
      }
    }
    return { area: "", item: "", specMpa: null };
  }

  function matchInvoiceToTickets(invoice, allTickets) {
    if(isCreditMemo(invoice)) return {matched:[],unmatched:[],ticketsOnInvoice:[],ticketVolume:0,invoiceVolume:0,volumeMatch:null,volumeOverbilled:false,usesConsolidatedBatch:false,needsReconciliation:false,materialBreakdown:[]};
    const invoiceTicketNums=(invoice.ticket_numbers||[]).map(ticketNumberKey).filter(Boolean);
    const invoiceNumber=normalizeInvoiceNumber(invoice.invoice_number);
    const explicit=allTickets.filter(t=>invoiceTicketNums.includes(ticketNumberKey(t.ticket_number))||normalizeInvoiceNumber(t.invoice_number)===invoiceNumber&&invoiceNumber);
    const ocean=/ocean/i.test(String(invoice.supplier||''));
    const date=String(invoice.invoice_date||'').slice(0,10);
    const lines=invoiceMaterialLines(invoice);
    const day=allTickets.filter(t=>ocean&&date&&String(t.date||'').slice(0,10)===date&&/ocean/i.test(String(t.supplier||'')));
    const otherInvoices=invoices.filter(other=>other!==invoice&&!isCreditMemo(other)&&!invoiceSupersessionMap.has(normalizeInvoiceNumber(other.invoice_number))&&String(other.invoice_date||'').slice(0,10)===date&&/ocean/i.test(String(other.supplier||'')));
    const claimedByOthers=new Set(otherInvoices.flatMap(other=>(other.ticket_numbers||[]).map(ticketNumberKey)));
    // Use the entire day ONLY when each invoice base-material category reconciles.
    // Exclude loads explicitly referenced by another invoice on the same day.
    const candidate=day.filter(ticket=>!claimedByOthers.has(ticketNumberKey(ticket.ticket_number))||invoiceTicketNums.includes(ticketNumberKey(ticket.ticket_number)));
    const materialBreakdown=lines.map(line=>{
      // Match by documented date and material, with explicit printed ticket
      // references as a fallback when a grout ticket has no readable MPa/volume.
      const rows=candidate.filter(t=>ticketIsGrout(t)===line.grout&&(
        parseMpaNum(t.mix_design)===line.strength ||
        (invoiceTicketNums.includes(ticketNumberKey(t.ticket_number)) && !parseMpaNum(t.mix_design))
      ));
      const ticketQty=rows.reduce((n,t)=>n+Number(t.volume_m3||0),0);
      const missingQuantity=rows.filter(t=>!(Number(t.volume_m3)>0));
      return {...line,ticketQty,tickets:rows,missingQuantity};
    });
    const balanced=materialBreakdown.length>0&&materialBreakdown.every(row=>Math.abs(row.qty-row.ticketQty)<=0.055);
    const covered=new Set(materialBreakdown.flatMap(row=>row.tickets));
    // A supplier may issue TWO invoices for the same date and even the same
    // strength. When its printed references account for every invoice material
    // quantity, that explicit ticket set is authoritative. Never require every
    // unclaimed delivery made that day to belong to this one invoice.
    const explicitDelivery=explicit.filter(t=>!isStandalonePumpSlip(t)&&Number(t.volume_m3)>0);
    const explicitReferencesExist=invoiceTicketNums.length>0&&invoiceTicketNums.every(num=>
      explicitDelivery.some(t=>ticketNumberKey(t.ticket_number)===num));
    const exactMaterialBreakdown=lines.map(line=>{
      const matching=explicitDelivery.filter(t=>ticketIsGrout(t)===line.grout&&parseMpaNum(t.mix_design)===line.strength);
      return {...line,tickets:matching,ticketQty:matching.reduce((sum,t)=>sum+(Number(t.volume_m3)||0),0)};
    });
    const explicitMaterialMatch=exactMaterialBreakdown.length>0&&
      exactMaterialBreakdown.every(row=>Math.abs(row.qty-row.ticketQty)<=0.055)&&
      explicitDelivery.every(t=>exactMaterialBreakdown.some(row=>row.tickets.includes(t)));
    const overlapOtherReferences=explicitDelivery.some(t=>claimedByOthers.has(ticketNumberKey(t.ticket_number)));
    const verifiedExplicitBatch=!!(ocean&&explicitReferencesExist&&explicitMaterialMatch&&!overlapOtherReferences);
    // Pump slips are equipment records, not additional concrete deliveries.
    const deliveryCandidates=candidate.filter(t=>Number(t.volume_m3)>0 ||
      (!isStandalonePumpSlip(t) && (parseMpaNum(t.mix_design)!=null || ticketIsGrout(t))));
    const fullCoverage=deliveryCandidates.every(t=>covered.has(t));
    const anotherUnreferencedInvoice=otherInvoices.some(other=>!(other.ticket_numbers||[]).length);
    const usesConsolidatedBatch=!!(verifiedExplicitBatch||
      (ocean&&balanced&&fullCoverage&&deliveryCandidates.length>0&&!anotherUnreferencedInvoice&&!overlapOtherReferences));
    // Preserve the date-based fallback for invoices with partial ticket lists,
    // but don't discard an independently complete explicit ticket batch.
    const safelyAttributed=!!(ocean&&candidate.length>0&&!anotherUnreferencedInvoice&&otherInvoices.length===0);
    const matchedMaterialTickets=[...new Set(materialBreakdown.flatMap(row=>row.tickets))];
    const ticketsOnInvoice=verifiedExplicitBatch?explicitDelivery:
      usesConsolidatedBatch?deliveryCandidates:
      safelyAttributed&&matchedMaterialTickets.length>explicit.length?matchedMaterialTickets:explicit;
    const invoiceVolume=resolvedInvoiceVolumeM3(invoice);
    const ticketVolume=ticketsOnInvoice.reduce((n,t)=>n+(Number(t.volume_m3)||0),0);
    const needsReconciliation=!!(ocean&&!usesConsolidatedBatch&&
      (day.length>explicit.length||anotherUnreferencedInvoice||
       materialBreakdown.some(row=>Math.abs(row.qty-row.ticketQty)>0.055)));
    const materialDetail=(verifiedExplicitBatch?exactMaterialBreakdown:materialBreakdown).map(row=>({...row,matched:Math.abs(row.qty-row.ticketQty)<=0.055}));
    // Treat a probable OCR typo as resolved ONLY after the entire Ocean
    // date/material delivery batch has independently reconciled. A single
    // insertion/deletion in a printed reference is not enough by itself.
    const oneEditApart=(a,b)=>{
      if(!/^\d{5,8}$/.test(a)||!/^\d{5,8}$/.test(b)||Math.abs(a.length-b.length)!==1)return false;
      const shorter=a.length<b.length?a:b, longer=a.length>b.length?a:b;
      for(let i=0;i<longer.length;i++)if(longer.slice(0,i)+longer.slice(i+1)===shorter)return true;
      return false;
    };
    const referenceCorrections=[];
    const unmatched=invoiceTicketNums.filter(num=>{
      if(allTickets.some(t=>ticketNumberKey(t.ticket_number)===num))return false;
      if(usesConsolidatedBatch){
        const possibilities=(verifiedExplicitBatch?explicitDelivery:deliveryCandidates).filter(t=>oneEditApart(num,ticketNumberKey(t.ticket_number)));
        if(possibilities.length===1){referenceCorrections.push({printed:num,actual:String(possibilities[0].ticket_number)});return false;}
      }
      return true;
    });
    const volumeOverbilled=!needsReconciliation&&invoiceVolume-ticketVolume>0.5;
    return {matched:ticketsOnInvoice.map(ticket=>({invoiceRef:verifiedExplicitBatch?'Ocean verified printed ticket references':usesConsolidatedBatch?'Ocean verified date/material batch':ticket.ticket_number,ticket})),unmatched,ticketsOnInvoice,ticketVolume,invoiceVolume,volumeMatch:Math.abs(ticketVolume-invoiceVolume)<0.5,volumeOverbilled,usesConsolidatedBatch,needsReconciliation,materialBreakdown:materialDetail,referenceCorrections};
  }

  // ── Upload file to Supabase Storage and return public URL ──
  async function uploadFile(file, folder) {
    try {
      console.log("uploadFile: starting for", file.name, folder);
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      console.log("uploadFile: base64 ready, length:", base64.length);
      const res = await fetch("/api/file-upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base64, fileName: file.name, mimeType: file.type, folder }),
      });
      console.log("uploadFile: response status:", res.status);
      const data = await res.json();
      console.log("uploadFile: response data:", data);
      return data.url || null;
    } catch(e) {
      console.error("uploadFile error:", e);
      return null;
    }
  }

  async function extractTest(file) {
    const b64 = await toB64(file);
    const isPDF = file.type === "application/pdf";
    const block = isPDF
      ? { type:"document", source:{ type:"base64", media_type:"application/pdf", data:b64 } }
      : { type:"image",    source:{ type:"base64", media_type:file.type,          data:b64 } };
    const prompt = `You are a construction quality control assistant. Extract data from this concrete cylinder break / compressive strength test report.
Project areas: ${AREAS.join(", ")}.

Extract ALL of the following:
1. report_number: lab report or sample ID number
2. date_sampled: date concrete was sampled (YYYY-MM-DD)
3. date_cast: date cylinders were cast (YYYY-MM-DD)
4. pour_area: which project area this test relates to — match to one of: ${AREAS.join(", ")} (or null if unclear)
5. pour_element: element type e.g. "Slab", "Wall", "Column" (or null)
6. test_location: copy the complete value printed beside "Location in structure" exactly as written (for example "Staircase B GL 7-8 and D-E"). Do not shorten it to only the element type. Return null only if the report has no location in structure.
7. mix_design: concrete mix or MPa strength e.g. "35 MPa" or product code
8. supplier: concrete supplier name
9. ticket_number: delivery ticket number if shown
10. slump_mm: slump value in mm (number only)
11. air_content_pct: air content percentage (number only)
12. results: array of break results, each with:
    - age_days: number (7, 14, 28, 56 etc)
    - strength_mpa: compressive strength in MPa (number)
    - break_date: date of break test (YYYY-MM-DD or null)
    - result: "pass" if meets spec, "fail" if below spec, "pending" if not yet tested
13. specified_mpa: the specified design strength in MPa (number)
14. lab_name: testing laboratory name
15. technician: technician name if shown
16. notes: any other relevant notes

Return ONLY valid JSON, no markdown:
{"report_number":"string","date_sampled":"YYYY-MM-DD","date_cast":"YYYY-MM-DD","pour_area":"area or null","pour_element":"element or null","test_location":"exact Location in structure text or null","mix_design":"string","supplier":"string or null","ticket_number":"string or null","slump_mm":number or null,"air_content_pct":number or null,"specified_mpa":number or null,"lab_name":"string or null","technician":"string or null","results":[{"age_days":number,"strength_mpa":number or null,"break_date":"YYYY-MM-DD or null","result":"pass|fail|pending"}],"notes":"string or null"}`;
    const res = await fetch("/api/claude", { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ model:"claude-sonnet-4-6", max_tokens:2000, messages:[{ role:"user", content:[block, { type:"text", text:prompt }] }] }) });
    const data = await res.json();
    if (data.error) throw new Error("API error: " + (data.error.message || JSON.stringify(data.error)));
    const text = data.content?.map(b => b.text||"").join("") || "";
    const clean = text.replace(/```json|```/g,"").trim();
    return { ...JSON.parse(clean), id: Date.now() + Math.random(), file_name: file.name };
  }

  async function handleTestFiles(files) {
    if (!files?.length) return;
    if (!storageReady) { showToast("Concrete data is still loading. Please try again.", "err"); return; }
    setLoading(true);
    let added = 0, skipped = 0;
    // Include both previously displayed reports and newly accepted reports
    // from this same batch, so repeat selections cannot double-upload.
    const seen = [...tests];
    for (const file of Array.from(files)) {
      setLoadMsg(`Checking test report "${file.name}"…`);
      try {
        const bytes=await file.arrayBuffer();
        const digest=await crypto.subtle.digest("SHA-256",bytes);
        const fileHash=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
        if(seen.some(t=>t.file_sha256===fileHash)) { skipped++; continue; }

        setLoadMsg(`Reading test report "${file.name}"…`);
        const extracted = await extractTest(file);
        const candidate={...extracted,file_sha256:fileHash};
        if(isDuplicateConcreteTest(seen,candidate)) { skipped++; continue; }

        setLoadMsg(`Saving "${file.name}" to storage…`);
        const fileUrl = await uploadFile(file, "tests");
        // Preserve the existing data rather than recording an inaccessible report.
        if(!fileUrl) throw new Error("File storage did not return a link");
        seen.unshift({...candidate,file_url:fileUrl});
        added++;
      } catch(e) {
        showToast(`Failed to read ${file.name}: ${e.message}`, "err");
      }
    }
    if(added) setTests(prev=>[...seen.slice(0,added),...prev]);
    setLoading(false);
    setLoadMsg("");
    if(skipped) showToast(`${skipped} duplicate test report${skipped===1?"":"s"} blocked${added?` · ${added} new added`:""}`, "err");
    else if(added) showToast(`${added} test report${added!==1?"s":""} uploaded ✓`);
  }

  function editTestLocation(test) {
    const current = test.test_location || [test.pour_area, test.pour_element].filter(Boolean).join(" — ");
    const next = window.prompt("Test location / title", current);
    if (next === null) return;
    const cleaned = next.trim();
    if (!cleaned) { showToast("Enter a test location before saving.", "err"); return; }
    setTests(prev => prev.map(item => item.id===test.id ? { ...item, test_location: cleaned } : item));
    showToast("Test location updated ✓");
  }

  async function handleTicketFiles(files) {
    if(!files?.length) return; setLoading(true);
    const pending = [];
    const selectedFiles=Array.from(files);
    const oversized=selectedFiles.filter(file=>file.size>MAX_API_FILE_BYTES);
    const uploadable=selectedFiles.filter(file=>file.size<=MAX_API_FILE_BYTES);
    if(oversized.length){
      showToast(`${oversized.map(file=>file.name).join(", ")} is too large. Use a PDF under 3 MB or split it into smaller files.`,"err");
    }
    if(!uploadable.length){setLoading(false);return;}
    // Refresh first so duplicates uploaded by another user/device are caught.
    const latestSaved = await storageGet("concrete-data");
    const existingTickets = latestSaved?.tickets || tickets;
    const duplicateNumbers = [];
    for(const file of uploadable){
      setLoadMsg(`Reading "${file.name}"…`);
      try{
        const [extractedArr,fileUrl]=await Promise.all([extractTicket(file),uploadFile(file,"tickets")]);
        for(const extracted of extractedArr){
          extracted.date=normalizeTicketDate(extracted.date,file.name);
          const numberKey = ticketNumberKey(extracted.ticket_number);
          const isDuplicate = numberKey && [...existingTickets, ...pending].some(t=>ticketNumberKey(t.ticket_number)===numberKey);
          if(isDuplicate){ duplicateNumbers.push(extracted.ticket_number); continue; }
          if(extracted.volume_m3&&!extracted.volume_yd3) extracted.volume_yd3=+(extracted.volume_m3*M3_TO_YD3).toFixed(3);
          if(extracted.volume_yd3&&!extracted.volume_m3) extracted.volume_m3=+(extracted.volume_yd3/M3_TO_YD3).toFixed(3);
          extracted.ticket_use=inferredTicketUse(extracted);
          // Pass growing pending array so each ticket in batch accounts for previous ones
          const allSoFar = [...tickets, ...pending];
          const suggestion = isStructuralTicket(extracted) ? suggestLocation(extracted.mix_design, allSoFar) : {area:"",item:""};
          const printedArea = AREAS.find(area=>area.toLowerCase()===String(extracted.area||"").trim().toLowerCase()) || "";
          const printedItem = ITEMS.find(item=>item.toLowerCase()===String(extracted.item||"").trim().toLowerCase()) || "";
          extracted.area = isStructuralTicket(extracted) ? (printedArea || suggestion.area || "") : "";
          extracted.item = isStructuralTicket(extracted) ? (printedItem || suggestion.item || "") : "";
          pending.push({id:Date.now()+Math.random(),filename:file.name,fileType:file.type,file_url:fileUrl,added_at:new Date().toISOString(),audit_version:20,...extracted,_suggested:!printedArea&&!!(suggestion.area)});
        }
      }catch(e){ showToast(`Could not read "${file.name}": ${e.message}`,"err"); }
    }
    setLoading(false); setLoadMsg("");
    if(duplicateNumbers.length > 0){
      showToast(`Duplicate ticket${duplicateNumbers.length>1?"s":""} blocked: ${duplicateNumbers.join(", ")}`,"err");
    }
    if(pending.length > 0){
      setReviewQueue(pending);
      setTab("dashboard");
      showToast(`${pending.length} ticket${pending.length>1?"s":""} scanned — please confirm location below`);
    }
  }

  async function handleInvoiceFiles(files) {
    if(!files?.length) return;
    setLoading(true);
    let added=0;
    const duplicateNumbers=[];
    const pending=[];
    // Refresh before adding a batch to catch documents uploaded on another device.
    const latestSaved=await storageGet("concrete-data");
    if(latestSaved===null){
      setLoading(false);
      showToast("Unable to check saved invoices. Upload cancelled to prevent duplicates. Please retry.","err");
      return;
    }
    const existing=latestSaved.invoices||[];
    for(const file of Array.from(files)){
      setLoadMsg(`Reading invoice: "${file.name}"…`);
      try{
        // Read first; a rejected duplicate never needs to be stored as a file.
        const extracted=await extractInvoice(file);
        const invoiceNumber=normalizeInvoiceNumber(extracted?.invoice_number);
        if(!invoiceNumber){
          showToast(`Upload blocked: ${file.name} has no readable invoice/credit number. Please check the document.`,"err");
          continue;
        }
        if(invoiceDocumentDuplicate([...existing,...pending,...invoices],extracted)){
          duplicateNumbers.push(invoiceNumber);
          continue;
        }
        const fileUrl=await uploadFile(file,"invoices");
        pending.push({id:Date.now()+Math.random(),filename:file.name,fileType:file.type,file_url:fileUrl,added_at:new Date().toISOString(),audit_version:20,...extracted,document_type:extracted.document_type||(/credit/i.test(file.name)?"credit_memo":"invoice"),confirmed_invoice_numbers:[]});
        added++;
      }catch(e){ showToast(`Could not read invoice "${file.name}": ${e.message}`,"err"); }
    }
    if(pending.length){
      // Merge the freshly read invoice register, keeping any local unsaved entries.
      setInvoices(prev=>{
        const merged=[...prev];
        [...existing,...pending].forEach(inv=>{
          if(!invoiceDocumentDuplicate(merged,inv)) merged.push(inv);
        });
        return merged;
      });
    }
    setLoading(false);
    setLoadMsg("");
    if(duplicateNumbers.length) showToast(`Duplicate invoice/credit blocked: ${[...new Set(duplicateNumbers)].join(", ")}`,"err");
    else if(added){showToast(`${added} document${added>1?"s":""} scanned ✓`);}
    if(added) setTab("invoices");
  }

  const invoiceSupersessionMap=buildInvoiceSupersessionMap(invoices);
  const supersededInvoiceNumbers=new Set(invoiceSupersessionMap.keys());
  const supersededReversals=buildSupersededReversalMap(invoices,invoiceSupersessionMap);
  // Financial calculations exclude both the replaced original and its complete
  // credit reversal. Keep all credit documents visible in the credit memo register.
  const activeInvoices=invoices.filter(inv=>!supersededInvoiceNumbers.has(normalizeInvoiceNumber(inv.invoice_number))&&!supersededReversals.has(normalizeInvoiceNumber(inv.invoice_number)));
  const supersededInvoiceCount=supersededInvoiceNumbers.size;

  const structuralTickets=tickets.filter(isStructuralTicket);
  const ancillaryTickets=tickets.filter(t=>!isStructuralTicket(t));
  const totalPoured=structuralTickets.reduce((s,t)=>s+(parseFloat(t.volume_m3)||0),0);
  const totalYd3=structuralTickets.reduce((s,t)=>s+(parseFloat(t.volume_yd3)||0),0);
  const ancillaryVolume=ancillaryTickets.reduce((s,t)=>s+(parseFloat(t.volume_m3)||0),0);
  const totalPumpM3   = tickets.reduce((s,t) => s + (parseFloat(t.pump_volume_m3)||0), 0);
  // Invoice hourly rows are authoritative once received. Pump slips fill the
  // gap for dates that have not yet been invoiced, so hours are never counted
  // twice and a missing standalone slip does not hide invoiced hours.
  const invoicePumpHoursData = activeInvoices.map(inv => {
    const hours = (inv.line_items||[])
      .filter(line=>/pump/i.test(String(line.description||"")) && /hour|hr\b/i.test(`${line.description||""} ${line.unit||""}`))
      .reduce((sum,line)=>sum+(parseFloat(line.quantity)||0),0);
    return { date:String(inv.invoice_date||"").slice(0,10), hours };
  }).filter(row=>row.hours>0);
  const invoicedPumpHourDates = new Set(invoicePumpHoursData.map(row=>row.date).filter(Boolean));
  const invoicePumpHours = invoicePumpHoursData.reduce((sum,row)=>sum+row.hours,0);
  const uninvoicedSlipHours = tickets.reduce((sum,ticket)=>{
    const date=String(ticket.date||"").slice(0,10);
    return sum+(invoicedPumpHourDates.has(date)?0:(parseFloat(ticket.pump_hours_charged)||0));
  },0);
  const totalPumpHours = invoicePumpHours + uninvoicedSlipHours;
  // Pump slips usually record volume/hours but not pricing. Pull pumping charges
  // from uploaded invoice line items, while retaining ticket-entered costs only
  // when that ticket is not already represented by a priced invoice.
  const invoicePumpData = activeInvoices.map(inv => {
    const pumpCost = (inv.line_items||[])
      .filter(line=>/pump/i.test(String(line.description||"")))
      .reduce((s,line)=>s+(parseFloat(line.amount)||0),0);
    const ticketKeys = new Set((inv.ticket_numbers||[]).map(ticketNumberKey).filter(Boolean));
    return { pumpCost, ticketKeys };
  });
  const invoicePumpCost = invoicePumpData.reduce((s,inv)=>s+inv.pumpCost,0);
  const invoicedPumpTicketKeys = new Set(invoicePumpData.filter(inv=>inv.pumpCost>0).flatMap(inv=>[...inv.ticketKeys]));
  const ticketPumpCost = tickets.reduce((s,t)=>{
    const key=ticketNumberKey(t.ticket_number);
    return s+(key&&invoicedPumpTicketKeys.has(key)?0:(parseFloat(t.pump_cost)||0));
  },0);
  const totalPumpCost = invoicePumpCost + ticketPumpCost;
  const pumpRemaining = Math.max(0, TOTAL_PUMP_BUDGET_M3 - totalPumpM3);
  const pumpHoursRemaining = Math.max(0, TOTAL_PUMP_BUDGET_HOURS - totalPumpHours);
  const pumpPct       = TOTAL_PUMP_BUDGET_M3 > 0 ? Math.min(100,(totalPumpM3/TOTAL_PUMP_BUDGET_M3)*100) : 0;
  const mpaMismatches=structuralTickets.filter(t=>checkMpaMismatch(t));
  const pouredMap={};
  structuralTickets.forEach(t=>{
    // Special drawing-based labels retain their own MPa validation while their
    // volume rolls into the corresponding base scope allowance.
    const scopeItem=ticketScopeItem(t.item);
    const key=`${t.area||"Unknown"}|||${scopeItem}`;
    pouredMap[key]=(pouredMap[key]||0)+(parseFloat(t.volume_m3)||0);
  });
  const scopeProgress=SCOPE.map(r=>{ const poured=pouredMap[`${r.area}|||${r.item}`]||0; return{...r,poured,remaining:Math.max(0,r.m3-poured),overage:Math.max(0,poured-r.m3)}; });
  // Scope is controlled at the area level. Estimate subcategories are useful
  // for coding, but an overrun in one element can be covered by unused scope
  // in another element within the same area.
  const areaTotals={};
  SCOPE.forEach(r=>{ if(!areaTotals[r.area]) areaTotals[r.area]={scope:0,poured:0}; areaTotals[r.area].scope+=r.m3; });
  Object.entries(pouredMap).forEach(([key,val])=>{ const area=key.split("|||")[0]; if(!areaTotals[area]) areaTotals[area]={scope:0,poured:0}; areaTotals[area].poured+=val; });
  const areaProgress=Object.entries(areaTotals).filter(([area])=>area!=="Unknown").map(([area,v])=>({area,...v,remaining:Math.max(0,v.scope-v.poured),overage:Math.max(0,v.poured-v.scope)}));
  const remaining=areaProgress.reduce((s,r)=>s+r.remaining,0);
  const totalOverage=areaProgress.reduce((s,r)=>s+r.overage,0);
  const overageAreas=areaProgress.filter(r=>r.overage>0.01);
  const codedPoured=scopeProgress.reduce((s,r)=>s+r.poured,0);
  const pct=(codedPoured/TOTAL_SCOPE_M3)*100;
  // Use confirmed quoted rates directly. Never learn a contract rate from an
  // invoice, because an overbilled invoice must not redefine the contract rate.
  const liveOceanContractRates={...OCEAN_CONTRACT_BASE_RATES};
  const groutRateBaselines=oceanGroutRateBaselines(activeInvoices);
  const liveOceanForecastRates={...OCEAN_BASE_RATES};
  const costReport=invoiceCostReport(activeInvoices);
  const creditMemos=invoices.filter(isCreditMemo);
  const billingInvoices=activeInvoices.filter(inv=>!isCreditMemo(inv));
  const findingsForInvoice=inv=>{
    const m=matchInvoiceToTickets(inv,tickets);
    const audit=invoiceChargeAudit(inv,m.needsReconciliation?[]:m.ticketsOnInvoice);
    return invoiceFindings(inv,m,audit,invoiceCalculatedChecks(inv),invoiceContractRateChecks(inv,m.needsReconciliation?[]:m.ticketsOnInvoice,liveOceanContractRates,groutRateBaselines));
  };
  const outstandingForInvoice=inv=>invoiceSupersessionMap.has(normalizeInvoiceNumber(inv.invoice_number))?[]:findingsForInvoice(inv).filter(f=>!findingResolution(inv,f)&&!invoiceResolvedByCredit(inv,creditMemos));
  const invoicesWithIssues=billingInvoices.filter(inv=>outstandingForInvoice(inv).length>0).length;
  const creditReviewCount=creditMemos.filter(credit=>{
    if(supersededReversals.has(normalizeInvoiceNumber(credit.invoice_number))) return false;
    const refs=referencedCreditInvoices(credit,invoices);
    return refs.length===0||refs.some(inv=>outstandingForInvoice(inv).length>0);
  }).length;
  const matchedInvoiceCount=Math.max(0,billingInvoices.length-invoicesWithIssues);
  const totalInvoiced=activeInvoices.reduce((s,inv)=>s+(isCreditMemo(inv)?-creditGrossAmount(inv):(parseFloat(inv.total_amount)||0)),0);
  const invoicedBeforeHst=activeInvoices.reduce((s,inv)=>s+invoiceAmountBeforeHst(inv),0);
  const actualBaseConcreteCost=billingInvoices.reduce((s,inv)=>s+invoiceBaseConcreteBeforeHst(inv),0);
  const actualAllowanceCost=Math.max(0,invoicedBeforeHst-actualBaseConcreteCost);
  const scopeByStrength={};
  SCOPE.forEach(row=>{ const strength=parseMpaNum(row.mpa); if(strength) scopeByStrength[strength]=(scopeByStrength[strength]||0)+row.m3; });
  const pouredByStrength={};
  structuralTickets.forEach(ticket=>{ const strength=parseMpaNum(ticket.mix_design); if(strength) pouredByStrength[strength]=(pouredByStrength[strength]||0)+(parseFloat(ticket.volume_m3)||0); });
  const originalBaseEstimate=Object.entries(scopeByStrength).reduce((sum,[strength,volume])=>sum+(liveOceanForecastRates[strength]||0)*volume,0);
  const originalForecastAllowances=TOTAL_SCOPE_M3*OCEAN_ALLOWANCE_PER_M3;
  const originalForecast=originalBaseEstimate+originalForecastAllowances;
  const remainingBaseEstimate=Object.entries(scopeByStrength).reduce((sum,[strength,scopeVolume])=>{
    const remainingVolume=Math.max(0,scopeVolume-(pouredByStrength[strength]||0));
    return sum+remainingVolume*(liveOceanForecastRates[strength]||0);
  },0);
  // Additives/pumping are deliberately not spread across remaining volume.
  // Early pours can consume waterproofing, cooling and pumping unevenly. Draw
  // actual non-base invoice charges from the original allowance pool so those
  // costs are never projected a second time.
  const remainingForecastAllowances=Math.max(0,originalForecastAllowances-actualAllowanceCost);
  const remainingAllowanceRate=remaining>0?remainingForecastAllowances/remaining:0;
  const estimateToComplete=remainingBaseEstimate+remainingForecastAllowances;
  const forecastAtCompletion=invoicedBeforeHst+estimateToComplete;
  const forecastVariance=forecastAtCompletion-originalForecast;
  const costProgressPct=originalForecast>0?(invoicedBeforeHst/originalForecast)*100:0;
  const forecastVariancePct=originalForecast>0?(forecastVariance/originalForecast)*100:0;
  const forecastOverPct=Math.max(0,forecastVariancePct);
  const forecastStatus=forecastOverPct<=1
    ? {label:"On Track",color:C.green,icon:"✓"}
    : forecastOverPct<=3
      ? {label:"Monitor",color:C.yellow,icon:"⚠"}
      : {label:"Review Required",color:C.red,icon:"⚠"};
  const searchableDate=value=>{
    const raw=String(value||"").trim();
    if(!raw) return "";
    const variants=[raw,raw.replace(/-/g,"/")];
    const match=raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if(match){
      const d=new Date(+match[1],+match[2]-1,+match[3],12,0,0);
      variants.push(
        `${match[2]}/${match[3]}/${match[1]}`,
        `${match[3]}/${match[2]}/${match[1]}`,
        d.toLocaleDateString("en-CA",{year:"numeric",month:"long",day:"numeric"}),
        d.toLocaleDateString("en-CA",{month:"short",day:"numeric",year:"numeric"})
      );
    }
    return variants.join(" ").toLowerCase();
  };
  const ticketNeedle=ticketSearch.trim().toLowerCase();
  const invoiceNeedle=invoiceSearch.trim().toLowerCase();
  const filteredTickets=ticketNeedle?tickets.filter(t=>[
    searchableDate(t.date),t.ticket_number,t.supplier,ticketUseLabel(t),t.mix_design,t.area,t.item,t.invoice_number,t.driver,t.truck_number
  ].some(value=>String(value||"").toLowerCase().includes(ticketNeedle))):tickets;
  const filteredInvoices=invoiceNeedle?invoices.filter(inv=>[
    searchableDate(inv.invoice_date),inv.invoice_number,inv.supplier,inv.total_amount,
    ...(inv.ticket_numbers||[])
  ].some(value=>String(value||"").toLowerCase().includes(invoiceNeedle))):invoices;

  function exportXLSX() {
    const wb=XLSX.utils.book_new();
    const toExcelDate=value=>{
      const match=String(value||"").match(/^(\d{4})-(\d{2})-(\d{2})$/);
      return match?new Date(+match[1],+match[2]-1,+match[3],12,0,0):value||"";
    };
    const ticketRows=tickets.map((t,i)=>{
      const mismatch=checkMpaMismatch(t);
      // Use the exact same reconciliation logic as the Invoices tab so the
      // exported Ticket Log shows the invoice number on EVERY matched ticket.
      // This is especially important for Ocean consolidated invoices, where the
      // invoice may list only a reference ticket even though the full same-day
      // batch is correctly reconciled to that invoice in the app.
      const ticketKey=ticketNumberKey(t.ticket_number);
      const matchedInvoice=invoices.find(inv=>{
        const match=matchInvoiceToTickets(inv,tickets);
        return match.ticketsOnInvoice.some(mt=>{
          if(mt.id!=null&&t.id!=null&&mt.id===t.id) return true;
          const matchedKey=ticketNumberKey(mt.ticket_number);
          return ticketKey!==""&&matchedKey===ticketKey;
        });
      });
      const exportInvoiceNumber=matchedInvoice?.invoice_number||t.invoice_number||"";
      return {"#":i+1,"Date":toExcelDate(t.date),"Ticket #":t.ticket_number||"","Supplier":t.supplier||"","Ticket Use":ticketUseLabel(t),"Counts Toward Structural Progress":isStructuralTicket(t)?"Yes":"No","Mix Design (Ticket)":t.mix_design||"","Spec MPa":t.area&&t.item?(MPA_SPEC[`${t.area}|||${t.item}`]||""):"","MPa Status":!isStructuralTicket(t)?"Not applicable":mismatch?`⚠ MISMATCH (spec: ${mismatch.specMpa})`:t.mix_design?"✓ OK":"—","Area":t.area||"","Element":t.item||"","Volume (m³)":parseFloat(t.volume_m3)||"","Volume (yd³)":parseFloat(t.volume_yd3)||"","Pumped (m³)":parseFloat(t.pump_volume_m3)||"","Pump Hours Charged":parseFloat(t.pump_hours_charged)||"","Invoice #":exportInvoiceNumber,"Driver / Operator":t.driver||"","Truck / Unit #":t.truck_number||"","Notes":t.notes||""};
    });
    const ws1=XLSX.utils.json_to_sheet(ticketRows,{cellDates:true,dateNF:"yyyy-mm-dd"});
    ws1["!cols"]=[4,12,16,22,26,18,18,16,20,14,14,14,14,14,14,12,22].map(w=>({wch:w}));
    if(ws1["!ref"]) ws1["!autofilter"]={ref:ws1["!ref"]};
    XLSX.utils.book_append_sheet(wb,ws1,"Ticket Log");
    const ws2=XLSX.utils.json_to_sheet(scopeProgress.map(r=>({"Area":r.area,"Element":r.item,"Spec MPa":r.mpa||"","Scope (m³)":r.m3,"Poured (m³)":r.poured||"","Remaining (m³)":r.remaining||"","Overage (m³)":r.overage||"","Variance (m³)":+(r.poured-r.m3).toFixed(2),"% Complete":r.m3>0?((r.poured/r.m3)*100).toFixed(1)+"%":"0%"})));
    ws2["!cols"]=[14,22,14,14,14,16,14,14,12].map(w=>({wch:w}));
    XLSX.utils.book_append_sheet(wb,ws2,"Progress by Element");
    const pumpDates=[...new Set([
      ...tickets.filter(t=>(parseFloat(t.pump_volume_m3)||0)>0||(parseFloat(t.pump_hours_charged)||0)>0).map(t=>String(t.date||"").slice(0,10)),
      ...invoicePumpHoursData.map(row=>row.date),
    ].filter(Boolean))].sort();
    const pumpRows=pumpDates.map(date=>{
      const dateTickets=tickets.filter(t=>String(t.date||"").slice(0,10)===date);
      const pumped=dateTickets.reduce((sum,t)=>sum+(parseFloat(t.pump_volume_m3)||0),0);
      const invoiceHoursForDate=invoicePumpHoursData.filter(row=>row.date===date).reduce((sum,row)=>sum+row.hours,0);
      const slipHoursForDate=dateTickets.reduce((sum,t)=>sum+(parseFloat(t.pump_hours_charged)||0),0);
      return {
        "Date":toExcelDate(date),
        "Pumped (m³)":pumped,
        "Pump Hours Charged":invoiceHoursForDate||slipHoursForDate,
        "Hours Source":invoiceHoursForDate?"Invoice":"Pump slip",
      };
    });
    pumpRows.push({"Date":"TOTAL","Pumped (m³)":totalPumpM3,"Pump Hours Charged":totalPumpHours,"Hours Source":"Reconciled"});
    const wsp=XLSX.utils.json_to_sheet(pumpRows,{cellDates:true,dateNF:"yyyy-mm-dd"});
    wsp["!cols"]=[14,18,20,18].map(w=>({wch:w}));
    XLSX.utils.book_append_sheet(wb,wsp,"Pumping Summary");
    if(mpaMismatches.length>0){ const wsm=XLSX.utils.json_to_sheet(mpaMismatches.map(t=>({ "Ticket #":t.ticket_number||"","Date":t.date||"","Area":t.area||"","Element":t.item||"","Ticket Mix":t.mix_design||"","Spec MPa":MPA_SPEC[`${t.area}|||${t.item}`]||"","Supplier":t.supplier||"","Volume (m³)":parseFloat(t.volume_m3)||"" }))); wsm["!cols"]=[14,12,14,16,20,16,20,14].map(w=>({wch:w})); XLSX.utils.book_append_sheet(wb,wsm,"⚠ MPa Mismatches"); }
    XLSX.writeFile(wb,`concrete-tracker-${new Date().toISOString().slice(0,10)}.xlsx`);
    showToast("Spreadsheet downloaded ✓");
  }

  async function addManual() {
    if(!manual.ticket_number&&!manual.date){showToast("Enter at least a date or ticket number.","err");return;}
    const codingIssue=ticketCodingIssue(manual);
    if(codingIssue){showToast(`Select a ${codingIssue} before saving this concrete ticket.`,"err");return;}
    const manualMismatch=checkMpaMismatch(manual);
    if(manualMismatch&&!window.confirm(`MPa mismatch: ticket shows ${manualMismatch.ticketMpa}, but ${manual.area} — ${manual.item} requires ${manualMismatch.specMpa}. Save the actual ticket anyway?`)) return;
    const latestSaved = await storageGet("concrete-data");
    const existingTickets = latestSaved?.tickets || tickets;
    const numberKey = ticketNumberKey(manual.ticket_number);
    if(numberKey && existingTickets.some(t=>ticketNumberKey(t.ticket_number)===numberKey)){
      showToast(`Duplicate ticket blocked: ${manual.ticket_number} is already saved.`,"err");
      return;
    }
    let m={...manual,ticket_use:inferredTicketUse(manual)};
    if(!isStructuralTicket(m)){m.area="";m.item="";}
    if(m.volume_m3&&!m.volume_yd3) m.volume_yd3=+(parseFloat(m.volume_m3)*M3_TO_YD3).toFixed(3);
    if(m.volume_yd3&&!m.volume_m3) m.volume_m3=+(parseFloat(m.volume_yd3)/M3_TO_YD3).toFixed(3);
    const ticket={id:Date.now(),filename:"Manual entry",added_at:new Date().toISOString(),...m};
    setTickets(prev=>[...prev,ticket]);
    const mismatch=checkMpaMismatch(ticket);
    setManual({date:"",ticket_number:"",supplier:"",ticket_use:"structural",mix_design:"",volume_m3:"",volume_yd3:"",area:"",item:"",invoice_number:"",notes:""});
    setManualOpen(false);
    if(mismatch) showToast(`Ticket added — ⚠ MPa mismatch! Ticket: ${mismatch.ticketMpa}, Spec: ${mismatch.specMpa}`,"err");
    else showToast("Ticket added ✓");
  }

  async function saveTicketEdits(original, draft) {
    const codingIssue=ticketCodingIssue(draft);
    if(codingIssue){showToast(`Select a ${codingIssue} before saving this concrete ticket.`,"err");return false;}
    const mismatch=checkMpaMismatch(draft);
    if(mismatch&&!window.confirm(`MPa mismatch: ticket shows ${mismatch.ticketMpa}, but ${draft.area} — ${draft.item} requires ${mismatch.specMpa}. Save the actual ticket anyway?`)) return false;
    const latestSaved=await storageGet("concrete-data");
    const latestTickets=latestSaved?.tickets||tickets;
    const newNumberKey=ticketNumberKey(draft.ticket_number);
    const duplicate=newNumberKey&&latestTickets.some(t=>t.id!==original.id&&ticketNumberKey(t.ticket_number)===newNumberKey);
    if(duplicate){showToast(`Ticket number ${draft.ticket_number} is already in the log.`,"err");return false;}
    const volumeM3=parseFloat(draft.volume_m3)||0;
    const normalizedDraft={...draft,ticket_use:inferredTicketUse(draft)};
    if(!isStructuralTicket(normalizedDraft)){normalizedDraft.area="";normalizedDraft.item="";}
    const updated={...original,...normalizedDraft,volume_m3:volumeM3||null,volume_yd3:volumeM3?+(volumeM3*M3_TO_YD3).toFixed(3):null,modified_at:new Date().toISOString()};
    const exists=latestTickets.some(t=>t.id===original.id);
    if(!exists){showToast("This ticket changed on another device. Refresh and try again.","err");return false;}
    setTickets(latestTickets.map(t=>t.id===original.id?updated:t));
    setSelectedTicket(updated);
    showToast(`Ticket #${updated.ticket_number||"—"} updated ✓`);
    return true;
  }

  const TAB=(t,label)=>(<button onClick={()=>setTab(t)} style={{padding:"8px 16px",borderRadius:8,cursor:"pointer",fontWeight:700,fontSize:12,border:"none",background:tab===t?C.accent:"transparent",color:tab===t?"#fff":C.muted,transition:"all .15s",whiteSpace:"nowrap"}}>{label}</button>);
  const INPUT=(key,label,type="text",opts=null)=>(<div style={{marginBottom:12}}><label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:4}}>{label}</label>{opts?<select value={manual[key]} onChange={e=>setManual(m=>({...m,[key]:e.target.value}))} style={{width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box"}}><option value="">— select —</option>{opts.map(o=><option key={o} value={o}>{o}</option>)}</select>:<input type={type} value={manual[key]} onChange={e=>setManual(m=>({...m,[key]:e.target.value}))} style={{width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box"}}/>}</div>);

  function TicketModal({ticket,onClose,onSave}){
    const [editing,setEditing]=useState(false);
    const [draft,setDraft]=useState({...ticket});
    const shown=editing?draft:ticket;
    const mismatch=checkMpaMismatch(shown);
    const specMpa=shown.area&&shown.item?MPA_SPEC[`${shown.area}|||${shown.item}`]:null;
    const editFieldStyle={width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box"};
    const editField=(label,field,type="text")=><div style={{marginBottom:11}}><label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>{label}</label><input type={type} value={draft[field]??""} onChange={e=>setDraft(d=>({...d,[field]:e.target.value}))} style={editFieldStyle}/></div>;
    return(<div style={{position:"fixed",inset:0,background:"#000c",zIndex:200,display:"flex",alignItems:"center",justifyContent:"center"}} onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={{background:C.card,border:`1px solid ${mismatch?C.red:C.border}`,borderRadius:16,padding:28,width:"94%",maxWidth:520,maxHeight:"90vh",overflowY:"auto"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20}}>
          <div><div style={{fontWeight:800,fontSize:18}}>🧾 Ticket #{shown.ticket_number||"—"}</div><div style={{color:C.muted,fontSize:13}}>{shown.supplier} · {shown.date}</div></div>
          <Badge color={mismatch?C.red:C.green}>{mismatch?"⚠ MPa Mismatch":"✓ OK"}</Badge>
        </div>
        {mismatch&&<div style={{background:"#450a0a",border:`1px solid ${C.red}`,borderRadius:10,padding:"14px 16px",marginBottom:16}}><div style={{color:C.red,fontWeight:800,fontSize:14,marginBottom:6}}>⚠ Mix Design Mismatch — Do Not Pour</div><div style={{color:"#fca5a5",fontSize:13}}>Ticket shows <b>{mismatch.ticketMpa}</b> but this element requires <b>{mismatch.specMpa}</b>.<br/>Verify with supplier before proceeding.</div></div>}
        {editing?<div style={{marginBottom:16}}>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>{editField("Ticket #","ticket_number")}{editField("Date","date","date")}</div>
          {editField("Supplier","supplier")}
          <div style={{marginBottom:11}}><label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>Ticket Use</label><select value={ticketUse(draft)} onChange={e=>setDraft(d=>({...d,ticket_use:e.target.value,...(e.target.value!=="structural"?{area:"",item:""}:{})}))} style={editFieldStyle}>{TICKET_USES.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}</select></div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>{editField("Volume (m³)","volume_m3","number")}{editField("Ticket Mix / MPa","mix_design")}</div>
          {isStructuralTicket(draft)&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
            <div style={{marginBottom:11}}><label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>Area</label><select value={draft.area||""} onChange={e=>setDraft(d=>({...d,area:e.target.value,item:""}))} style={editFieldStyle}><option value="">— select area —</option>{AREAS.map(a=><option key={a} value={a}>{a}</option>)}</select></div>
            <div style={{marginBottom:11}}><label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>Element</label><select value={draft.item||""} onChange={e=>setDraft(d=>({...d,item:e.target.value}))} style={editFieldStyle}><option value="">— select element —</option>{ITEMS.map(it=><option key={it} value={it}>{it}</option>)}</select></div>
          </div>}
          {editField("Invoice #","invoice_number")}
          <div style={{marginBottom:11}}><label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>Notes</label><textarea value={draft.notes||""} onChange={e=>setDraft(d=>({...d,notes:e.target.value}))} rows={3} style={{...editFieldStyle,resize:"vertical"}}/></div>
          {specMpa&&<div style={{background:mismatch?"#450a0a":"#052e16",border:`1px solid ${mismatch?C.red:C.green}55`,borderRadius:8,padding:"9px 12px",fontSize:13,color:mismatch?"#fca5a5":"#86efac"}}>Specified mix for {draft.area} — {draft.item}: <b>{specMpa}</b></div>}
          {!isStructuralTicket(draft)&&<div style={{background:C.teal+"12",border:`1px solid ${C.teal}55`,borderRadius:8,padding:"9px 12px",fontSize:13,color:"#99f6e4"}}>This material remains available for invoice reconciliation but is excluded from structural progress.</div>}
        </div>:<>
        <div style={{display:"flex",gap:10,flexWrap:"wrap",marginBottom:16}}>
          {ticket.volume_m3&&<div style={{background:C.bg,borderRadius:10,padding:"12px 16px",flex:1}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase"}}>Volume</div><div style={{color:C.accent,fontWeight:800,fontSize:20,fontFamily:"monospace"}}>{parseFloat(ticket.volume_m3).toFixed(2)} m³</div></div>}
          {ticket.pump_volume_m3&&<div style={{background:C.bg,borderRadius:10,padding:"12px 16px",flex:1}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase"}}>Pumped</div><div style={{color:C.teal,fontWeight:800,fontSize:20,fontFamily:"monospace"}}>{parseFloat(ticket.pump_volume_m3).toFixed(2)} m³</div></div>}
          {ticket.pump_hours_charged&&<div style={{background:C.bg,borderRadius:10,padding:"12px 16px",flex:1}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase"}}>Pump Hours</div><div style={{color:C.blue,fontWeight:800,fontSize:20,fontFamily:"monospace"}}>{parseFloat(ticket.pump_hours_charged)} hrs</div></div>}
          <div style={{background:C.bg,borderRadius:10,padding:"12px 16px",flex:1}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase"}}>Ticket Mix</div><div style={{color:mismatch?C.red:C.text,fontWeight:800,fontSize:16}}>{ticket.mix_design||"—"}</div></div>
          {specMpa&&<div style={{background:C.bg,borderRadius:10,padding:"12px 16px",flex:1}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase"}}>Spec MPa</div><div style={{color:C.green,fontWeight:800,fontSize:16}}>{specMpa}</div></div>}
        </div>
        <div style={{background:C.bg,borderRadius:10,padding:"14px 16px",marginBottom:16,fontSize:13}}>
          <div style={{marginBottom:6}}><span style={{color:C.muted}}>Ticket use: </span><b>{ticketUseLabel(ticket)}</b></div>
          {ticket.area&&<div style={{marginBottom:6}}><span style={{color:C.muted}}>Location: </span><b>{ticket.area}{ticket.item?` — ${ticket.item}`:""}</b></div>}
          {ticket.supplier&&<div style={{marginBottom:6}}><span style={{color:C.muted}}>Supplier: </span><b>{ticket.supplier}</b></div>}
          {ticket.invoice_number&&<div style={{marginBottom:6}}><span style={{color:C.muted}}>Invoice #: </span><b>{ticket.invoice_number}</b></div>}
          {ticket.truck_number&&<div style={{marginBottom:6}}><span style={{color:C.muted}}>Truck: </span><b>{ticket.truck_number}</b></div>}
          {ticket.driver&&<div style={{marginBottom:6}}><span style={{color:C.muted}}>Driver: </span><b>{ticket.driver}</b></div>}
          {ticket.notes&&<div style={{marginTop:8,color:C.muted,fontStyle:"italic"}}>{ticket.notes}</div>}
        </div>
        </>}
        <div style={{display:"flex",gap:10}}>{editing?<><button onClick={async()=>{if(await onSave(ticket,draft)){setEditing(false);onClose();}}} style={{background:C.accent,color:"#fff",border:"none",borderRadius:9,padding:"10px 20px",fontWeight:800,cursor:"pointer",flex:1}}>Save Changes</button><button onClick={()=>{setDraft({...ticket});setEditing(false);}} style={{background:C.bg,color:C.muted,border:`1px solid ${C.border}`,borderRadius:9,padding:"10px 20px",fontWeight:700,cursor:"pointer"}}>Cancel</button></>:<><button onClick={()=>setEditing(true)} style={{background:C.blue,color:"#fff",border:"none",borderRadius:9,padding:"10px 20px",fontWeight:800,cursor:"pointer",flex:1}}>✏️ Edit Ticket</button><button onClick={onClose} style={{background:C.bg,color:C.muted,border:`1px solid ${C.border}`,borderRadius:9,padding:"10px 20px",fontWeight:700,cursor:"pointer"}}>Close</button></>}</div>
      </div>
    </div>);
  }

  function InvoiceModal({invoice,onClose}){
    const m=matchInvoiceToTickets(invoice,tickets);
    const isCredit=isCreditMemo(invoice);
    const fullReversal=isCredit?supersededReversals.get(normalizeInvoiceNumber(invoice.invoice_number)):null;
    const suggestedCreditLinks=isCredit?(fullReversal?[fullReversal.original]:referencedCreditInvoices(invoice,invoices)):[];
    const confirmedCreditLinks=isCredit?(invoice.confirmed_invoice_numbers||[]):[];
    const linkedCredits=creditMemos.filter(credit=>invoiceResolvedByCredit(invoice,[credit]));
    const chargeAudit=invoiceChargeAudit(invoice,m.needsReconciliation?[]:m.ticketsOnInvoice);
    const fibreDesign=fibreMixReferenceForInvoice(invoice,m);
    const calculatedChecks=invoiceCalculatedChecks(invoice);
    const contractRateChecks=invoiceContractRateChecks(invoice,m.needsReconciliation?[]:m.ticketsOnInvoice,liveOceanContractRates,groutRateBaselines);
    const invoiceNumber=normalizeInvoiceNumber(invoice.invoice_number);
    const supersession=invoiceSupersessionMap.get(invoiceNumber);
    const rebillOf=invoiceRebillReference(invoice);
    const isSuperseded=!!supersession;
    const hasIssues=!isCredit&&!invoiceResolvedByCredit(invoice,creditMemos)&&!isSuperseded&&outstandingForInvoice(invoice).length>0;
    const findings=invoiceFindings(invoice,m,chargeAudit,calculatedChecks,contractRateChecks);
    const hasWarnings=m.needsReconciliation&&!findings.some(f=>f.key==="tickets:reconciliation"&&findingResolution(invoice,f));
    const outstanding=findings.filter(f=>!findingResolution(invoice,f)&&!invoiceResolvedByCredit(invoice,creditMemos));
    const saveReview=(finding,status)=>{
      const note=window.prompt(status==='accepted'?'Optional review note (accepted as billed):':'Optional resolution note:', '') ;
      if(note===null)return;
      const currentReviews=invoice.discrepancy_reviews||{};
      const next={...currentReviews,[finding.key]:{status,signature:finding.signature,label:finding.label,note:note.trim(),date:new Date().toISOString()}};
      setInvoices(prev=>prev.map(item=>item.id===invoice.id?{...item,discrepancy_reviews:next}:item));
      setSelectedInvoice({...invoice,discrepancy_reviews:next});
    };
    const reopenReview=finding=>{
      if(!window.confirm(`Reopen ${finding.label}?`))return;
      const next={...(invoice.discrepancy_reviews||{})};delete next[finding.key];
      setInvoices(prev=>prev.map(item=>item.id===invoice.id?{...item,discrepancy_reviews:next}:item));
      setSelectedInvoice({...invoice,discrepancy_reviews:next});
    };
    return(<div style={{position:"fixed",inset:0,background:"#000c",zIndex:200,display:"flex",alignItems:"center",justifyContent:"center"}} onClick={e=>e.target===e.currentTarget&&onClose()}>
      <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:28,width:"94%",maxWidth:580,maxHeight:"90vh",overflowY:"auto"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20}}>
          <div><div style={{fontWeight:800,fontSize:18}}>🧾 Invoice {invoice.invoice_number||"—"}</div><div style={{color:C.muted,fontSize:13}}>{invoice.supplier} · {invoice.invoice_date}</div></div>
          <Badge color={isSuperseded?C.muted:hasIssues?C.red:hasWarnings?C.yellow:C.green}>{isCredit?"↩ Credit memo":linkedCredits.length?"✓ Credited":isSuperseded?"↪ Superseded":hasIssues?"⚠ Review":hasWarnings?"Support Check":"✓ OK"}</Badge>
        </div>
        {isCredit&&<section style={{padding:14,background:C.bg,border:`1px solid ${C.blue}66`,borderRadius:10,marginBottom:15}}>
          <h3 style={{margin:"0 0 8px"}}>Credit memo · {money(creditNetAmount(invoice))} before HST</h3>
          {fullReversal&&<p style={{fontSize:12,color:C.green,fontWeight:700}}>✓ Full reversal matched to {fullReversal.original.invoice_number}; corrected rebill {fullReversal.replacement.invoice_number} is counted once in project totals. This credit is retained for audit and is NOT deducted again.</p>}
          <p style={{fontSize:12,color:C.sub}}>{fullReversal?"Full credit and rebill detected automatically; no checkbox needed. The original invoice and fibre warning are retained in audit history.":"Original invoices detected from this credit. Tick an invoice ONLY if this credit resolves every outstanding issue on that invoice. For partial credits, use the individual discrepancy controls on the original invoice."}</p>
          {suggestedCreditLinks.length===0?<p style={{color:C.yellow,fontSize:12}}>No matching original invoices found. Check the extracted references; no warnings have been cleared.</p>:suggestedCreditLinks.map(original=>{const number=normalizeInvoiceNumber(original.invoice_number);const checked=confirmedCreditLinks.includes(number);return <label key={number} style={{display:"flex",gap:9,alignItems:"center",padding:7,fontSize:13}}><input type="checkbox" disabled={!!fullReversal} checked={fullReversal?true:checked} onChange={e=>{const next=e.target.checked?[...new Set([...confirmedCreditLinks,number])]:confirmedCreditLinks.filter(n=>n!==number);setInvoices(prev=>prev.map(x=>x.id===invoice.id?{...x,confirmed_invoice_numbers:next}:x));setSelectedInvoice({...invoice,confirmed_invoice_numbers:next});}}/>Invoice {number} — {checked?"Resolved by confirmed credit":"Needs review"}</label>})}
          {invoice.file_url&&<a href={invoice.file_url} target="_blank" rel="noreferrer" style={{color:C.blue,fontSize:12}}>Open original credit memo</a>}
        </section>}
        {!isCredit&&linkedCredits.length>0&&<div style={{padding:12,background:C.green+"16",border:`1px solid ${C.green}55`,borderRadius:9,marginBottom:12}}>✓ Resolved by confirmed credit: {linkedCredits.map(x=>x.invoice_number).join(", ")}. Original audit findings retained below.</div>}
        {!isCredit&&!isSuperseded&&findings.length>0&&<section style={{padding:14,border:`1px solid ${C.blue}66`,borderRadius:10,marginBottom:16,background:C.bg}}>
          <div style={{fontWeight:800,marginBottom:5}}>Discrepancy review · {outstanding.length} outstanding</div>
          <p style={{fontSize:12,color:C.sub,marginBottom:12}}>Review each issue separately. Approved items remain in the audit history. If source amounts or quantities change, their approval becomes invalid and the warning returns. Both current app users may approve.</p>
          {findings.map(f=>{const review=findingResolution(invoice,f);const credited=invoiceResolvedByCredit(invoice,creditMemos);return <div key={f.key} style={{padding:10,border:`1px solid ${review||credited?C.green+'55':C.red+'77'}`,borderRadius:8,marginBottom:8}}>
            <div style={{display:'flex',justifyContent:'space-between',gap:8,alignItems:'center'}}><b style={{fontSize:12}}>{f.label}</b><Badge color={review||credited?C.green:C.red}>{review?review.status.replaceAll('_',' '):credited?'Credited':'Review'}</Badge></div>
            {f.amount!=null&&Number.isFinite(f.amount)&&<div style={{fontSize:11,color:C.sub,marginTop:4}}>Calculated difference: {money(f.amount)}</div>}
            {review?<div style={{fontSize:11,color:C.sub,marginTop:6}}>Reviewed {new Date(review.date).toLocaleDateString('en-CA')}{review.note?` · ${review.note}`:''}<button style={{marginLeft:10,background:'transparent',color:C.yellow,border:'none',cursor:'pointer'}} onClick={()=>reopenReview(f)}>Reopen</button></div>:!credited?<div style={{display:'flex',gap:6,flexWrap:'wrap',marginTop:9}}>{[['accepted','Accept as billed'],['credit_received','Credit received'],['corrected_invoice','Corrected invoice']].map(([status,label])=><button key={status} onClick={()=>saveReview(f,status)} style={{background:C.card2,color:C.text,border:`1px solid ${C.border}`,borderRadius:6,padding:'6px 9px',fontSize:11,cursor:'pointer'}}>{label}</button>)}</div>:<div style={{fontSize:11,color:C.green,marginTop:5}}>Linked credit memo confirmed. Original warning retained.</div>}
          </div>})}
        </section>}
        {isSuperseded&&<div style={{background:C.purple+"14",border:`1px solid ${C.purple}66`,borderRadius:10,padding:"12px 16px",marginBottom:14,color:"#e9d5ff",fontSize:13}}>↪ This invoice was superseded by <b>{supersession.replacement.invoice_number||"a replacement invoice"}</b> and is retained for audit history only. Its dollars, concrete cost and invoice-side pumping charges are excluded from project totals.</div>}
        {!isSuperseded&&rebillOf&&<div style={{background:C.blue+"14",border:`1px solid ${C.blue}66`,borderRadius:10,padding:"12px 16px",marginBottom:14,color:"#bfdbfe",fontSize:13}}>↩ Replacement / rebill of <b>{rebillOf}</b>. This invoice is the active version used in project totals.</div>}
        <div style={{display:"flex",gap:12,marginBottom:20,flexWrap:"wrap"}}>
          {invoice.total_amount>0&&<div style={{background:C.bg,borderRadius:10,padding:"12px 18px",flex:1}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1}}>Total</div><div style={{color:C.green,fontWeight:800,fontSize:20,fontFamily:"monospace"}}>{invoice.currency||""} {invoice.total_amount?.toLocaleString()}</div></div>}
          {m.invoiceVolume>0&&<div style={{background:C.bg,borderRadius:10,padding:"12px 18px",flex:1}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1}}>Invoice Volume</div><div style={{color:C.accent,fontWeight:800,fontSize:20,fontFamily:"monospace"}}>{fmt(m.invoiceVolume)} m³</div></div>}
          {m.ticketVolume>0&&<div style={{background:C.bg,borderRadius:10,padding:"12px 18px",flex:1}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1}}>Ticket Volume</div><div style={{color:m.volumeOverbilled?C.red:C.green,fontWeight:800,fontSize:20,fontFamily:"monospace"}}>{fmt(m.ticketVolume)} m³</div></div>}
        </div>
        {hasWarnings&&<div style={{background:"#451a03",border:`1px solid ${C.yellow}`,borderRadius:9,padding:12,marginBottom:12,color:"#fde68a"}}>⚠ Full delivery batch needs reconciliation — printed references may be partial. This is NOT a confirmed overcharge; related extra-charge comparisons are deferred until tickets reconcile.</div>}
        {m.volumeOverbilled&&<div style={{background:"#450a0a",border:`1px solid ${C.red}`,borderRadius:10,padding:"12px 16px",marginBottom:14,color:"#fca5a5",fontSize:13}}>⚠ Possible volume overbilling — invoice shows {fmt(m.invoiceVolume)} m³ but matched tickets support {fmt(m.ticketVolume)} m³</div>}
        {m.needsReconciliation&&m.materialBreakdown?.length>0&&<div style={{background:"#1c1917",border:`1px solid ${C.yellow}66`,borderRadius:10,padding:"12px 16px",marginBottom:14,fontSize:12}}><b style={{color:"#fde68a"}}>Delivery-date reconciliation details</b>{m.materialBreakdown.map((row,i)=><div key={i} style={{color:row.matched?"#86efac":"#fde68a",marginTop:5}}>{row.desc}: invoice {fmt(row.qty)} m³ / same-date tickets {fmt(row.ticketQty)} m³ ({row.tickets.length} loads) {row.matched?"✓":row.missingQuantity?.length?`— Ticket ${row.missingQuantity.map(t=>t.ticket_number).join(", ")} exists, but its volume is missing. Open that ticket and enter the volume printed on the delivery slip.`:"— review this material"}</div>)}<div style={{color:C.sub,marginTop:8}}>Matching a ticket number alone cannot verify its delivered quantity; a missing material quantity requires review, not automatic approval.</div></div>}
        {m.usesConsolidatedBatch&&<div style={{background:"#082f49",border:`1px solid ${C.blue}`,borderRadius:10,padding:"12px 16px",marginBottom:14,color:"#bae6fd",fontSize:13}}>✓ Ocean consolidated invoice — reconciled against {m.matched.length} delivery tickets (concrete and grout separately) dated {invoice.invoice_date}. Ocean does not print every delivery ticket number on its invoice.</div>}
        {m.referenceCorrections?.length>0&&<div style={{background:"#082f49",border:`1px solid ${C.blue}`,borderRadius:10,padding:"10px 14px",marginBottom:12,fontSize:12,color:"#bae6fd"}}>ℹ Probable invoice-reference OCR typo (quantity independently reconciled): {m.referenceCorrections.map(x=>`${x.printed} → ${x.actual}`).join(", ")}. Original invoice reference retained.</div>}
        {m.unmatched.length>0&&<div style={{background:"#451a03",border:`1px solid ${C.yellow}`,borderRadius:10,padding:"12px 16px",marginBottom:14,color:"#fde68a",fontSize:13}}>⚠ {m.unmatched.length} ticket{m.unmatched.length>1?"s":""} on invoice not in system: <b>{m.unmatched.join(", ")}</b></div>}
        {fibreDesign&&<div style={{background:fibreDesign.mismatch?"#450a0a":C.bg,border:`1px solid ${fibreDesign.mismatch?C.red:fibreDesign.needsMixConfirmation?C.yellow:C.green}66`,borderRadius:9,padding:"12px 16px",marginBottom:14,fontSize:12}}>
          <b style={{color:fibreDesign.mismatch?C.red:fibreDesign.needsMixConfirmation?C.yellow:C.green}}>{fibreDesign.mismatch?"⚠ Potential fibre dosage discrepancy":fibreDesign.needsMixConfirmation?"ⓘ Invoice dosage matches S25P20 reference — confirm mix ID":fibreDesign.belowReference?"ⓘ Fibre below reviewed mix reference":"✓ Invoice fibre matches reviewed mix"}</b>
          <div style={{color:C.sub,marginTop:6}}>Mix {fibreDesign.mix}: {fmt(fibreDesign.volume)} m³ × {fmt(fibreDesign.expectedDosage)} kg/m³ = {fmt(fibreDesign.expectedKg)} kg expected; invoice: {fmt(fibreDesign.billedKg)} kg ({fmt(fibreDesign.billedDosage)} kg/m³).</div>
          <div style={{color:C.muted,marginTop:5}}>{fibreDesign.reference}. {fibreDesign.needsMixConfirmation?"Mix ID not explicitly captured on all matched tickets; comparison is provisional until S25P20 is confirmed. ":""}This confirms billed dosage only, not what the batch plant physically added.</div>
          {fibreDesign.mismatch&&fibreDesign.potentialExcess!=null&&<div style={{color:C.red,marginTop:5}}>Potential excess before tax/fees: {money(fibreDesign.potentialExcess)}</div>}
        </div>}
        {chargeAudit.comparisons.length>0&&<div style={{marginBottom:16}}>
          <div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:10}}>Admixture & Extra-Charge Audit</div>
          {chargeAudit.comparisons.map(row=>{
            const potential=row.quantityMismatch&&row.difference>0&&row.unitPrice?row.difference*row.unitPrice:null;
            const rowColor=row.acceleratorNeedsDosage?C.yellow:row.mismatch?C.red:C.green;
            return <div key={row.key} style={{background:row.acceleratorNeedsDosage?"#451a03":row.mismatch?"#450a0a":C.bg,border:`1px solid ${rowColor}`,borderRadius:9,padding:"11px 14px",marginBottom:8}}>
              <div style={{display:"flex",justifyContent:"space-between",gap:10,flexWrap:"wrap"}}><b>{row.label}</b><Badge color={rowColor}>{row.acceleratorNeedsDosage?"⚠ Verify ticket dosage":row.mismatch?"⚠ Possible overcharge":row.missingFibreTickets?"ⓘ Ticket fibre incomplete":"✓ Match"}</Badge></div>
              {row.acceleratorNeedsDosage&&<div style={{fontSize:11,color:C.yellow,marginTop:7}}>One or more accelerator ticket lines are missing a readable dosage or unit. Verify the original slips before reconciling billed litres; this is not a confirmed overcharge.</div>}
              {row.missingFibreTickets&&<div style={{fontSize:11,color:C.yellow,marginTop:7}}>Some ticket fibre fields are blank or zero-filled. These are unverified quantities, not evidence that fibre was omitted. Use the reviewed-mix invoice check above where available.</div>}
              {row.inferredFibre&&<div style={{fontSize:11,color:C.yellow,marginTop:7}}>Fibre dosage cross-check: {fmt(row.recordedTicketQuantity)} kg recorded on {row.inferredFibre.observed} tickets; {row.inferredFibre.inferred} more loads estimated at {fmt(row.inferredFibre.dosage)} kg/m³. Total {fmt(row.inferredFibre.predicted)} kg agrees with invoice. Estimated from ticket data — verify against original slips if needed.</div>}
              {!row.missingFibreTickets&&<div style={{display:"flex",gap:16,flexWrap:"wrap",fontSize:12,color:C.sub,marginTop:6}}>{(row.hasTicketQuantity||row.hasInvoiceQuantity)&&<><span>Tickets: <b style={{color:C.text}}>{row.hasTicketQuantity?`${fmt(row.ticketQuantity)} ${row.unit}`:"not shown"}</b></span><span>Invoice: <b style={{color:C.text}}>{row.hasInvoiceQuantity?`${fmt(row.invoiceQuantity)} ${row.unit}`:"not shown"}</b></span>{!row.acceleratorNeedsDosage&&row.hasTicketQuantity&&row.hasInvoiceQuantity&&<span>Difference: <b style={{color:row.quantityMismatch?C.red:C.green}}>{row.difference>0?"+":""}{fmt(row.difference)} {row.unit}</b></span>}</>}{row.ticketRate!=null&&row.invoiceRate!=null&&<span>Rate: <b style={{color:row.rateMismatch?C.red:C.green}}>{money(row.ticketRate)} ticket / {money(row.invoiceRate)} invoice</b></span>}{row.ticketAmount>0&&row.invoiceAmount>0&&<span>Amount: <b style={{color:row.amountMismatch?C.red:C.green}}>{money(row.ticketAmount)} ticket / {money(row.invoiceAmount)} invoice</b></span>}{potential!=null&&<span>Potential excess: <b style={{color:C.red}}>{money(potential)}</b></span>}</div>}
            </div>;
          })}
        </div>}
        {calculatedChecks.length>0&&<div style={{marginBottom:16}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:10}}>Calculated Fee Check</div>{calculatedChecks.map((check,index)=><div key={`${check.label}-${index}`} style={{background:check.mismatch?"#450a0a":C.bg,border:`1px solid ${check.mismatch?C.red:C.green+"44"}`,borderRadius:9,padding:"11px 14px",marginBottom:8}}><div style={{display:"flex",justifyContent:"space-between",gap:10,flexWrap:"wrap"}}><b>{check.label}</b><Badge color={check.mismatch?C.red:C.green}>{check.mismatch?"⚠ Math mismatch":"✓ Math checks"}</Badge></div><div style={{display:"flex",gap:16,flexWrap:"wrap",fontSize:12,color:C.sub,marginTop:6}}><span>Expected: <b style={{color:C.text}}>{money(check.expected)}</b></span><span>Billed: <b style={{color:C.text}}>{money(check.billed)}</b></span><span>Difference: <b style={{color:check.mismatch?C.red:C.green}}>{money(check.difference)}</b></span></div></div>)}</div>}
        {contractRateChecks.length>0&&<div style={{marginBottom:16}}><div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:10}}>Ocean Contract-Rate Audit</div>{contractRateChecks.map((check,index)=><div key={`${check.label}-${index}`} style={{background:check.mismatch?"#450a0a":C.bg,border:`1px solid ${check.missingContractRate?C.yellow+"66":check.mismatch?C.red:C.green+"44"}`,borderRadius:9,padding:"11px 14px",marginBottom:8}}><div style={{display:"flex",justifyContent:"space-between",gap:10,flexWrap:"wrap"}}><b>{check.label}</b><Badge color={check.missingContractRate?C.yellow:check.mismatch?C.red:C.green}>{check.missingContractRate?"⚠ Rate unavailable":check.mismatch?(check.label.includes("grout")?"⚠ Grout rate increased":"⚠ Contract mismatch"):(check.label.includes("grout")?"✓ Historical rate":"✓ Contract rate")}</Badge></div>{check.rateBasisLabel&&<div style={{color:check.missingContractRate?"#fde68a":C.blue,fontSize:11,marginTop:6}}>Rate basis: <b>{check.rateBasisLabel}</b></div>}{check.pricingBasis?.length>0&&<div style={{marginTop:7}}>{check.pricingBasis.map((basis,basisIndex)=><div key={`${basis.spec}-${basisIndex}`} style={{fontSize:11,color:C.sub,marginTop:3}}>• {basis.spec}{basis.locations?.length?` · ${basis.locations.join(", ")}`:""} · {fmt(basis.quantity)} m³ @ <b style={{color:C.text}}>{money(basis.rate)}/m³</b></div>)}</div>}{check.missingContractRate?<div style={{color:"#fde68a",fontSize:11,marginTop:6}}>The matched ticket does not provide enough project-class information to choose safely between Ocean's quoted rates. Review the ticket coding/spec before approving this line.</div>:<div style={{display:"flex",gap:16,flexWrap:"wrap",fontSize:12,color:C.sub,marginTop:7}}><span>{check.label.includes("grout")?"Historical baseline":check.pricingBasis?.length>1?"Weighted contract":"Contract"}: <b style={{color:C.text}}>{money(check.contractRate)}/m³</b></span><span>Invoice: <b style={{color:check.rateMismatch?C.red:C.text}}>{check.billedRate==null?"not shown":`${money(check.billedRate)}/m³`}</b></span>{check.expectedAmount!=null&&<span>Expected amount: <b style={{color:C.text}}>{money(check.expectedAmount)}</b></span>}{check.amount!=null&&<span>Billed amount: <b style={{color:check.amountMismatch?C.red:C.text}}>{money(check.amount)}</b></span>}{check.difference!=null&&Math.abs(check.difference)>0.02&&<span>Difference: <b style={{color:check.mismatch?C.red:C.green}}>{money(check.difference)}</b></span>}</div>}</div>)}</div>}
        {m.matched.length>0&&<div style={{marginBottom:16}}>
          <div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:10}}>Matched Tickets ({m.matched.length})</div>
          {m.matched.map(({ticket:t})=>{ const mm=checkMpaMismatch(t); return(<div key={t.id} style={{background:C.bg,borderRadius:9,padding:"10px 14px",marginBottom:8,border:`1px solid ${mm?C.red+"44":"transparent"}`}}><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:6}}><div><span style={{fontWeight:700}}>#{t.ticket_number}</span><span style={{color:C.muted,fontSize:12,marginLeft:8}}>{t.date}</span>{t.area&&<span style={{color:C.sub,fontSize:12,marginLeft:8}}>📍 {t.area}{t.item?` — ${t.item}`:""}</span>}</div><div style={{display:"flex",gap:6,flexWrap:"wrap"}}>{t.mix_design&&<Badge color={mm?C.red:C.green}>{t.mix_design}</Badge>}{t.volume_m3&&<Badge color={C.accent}>{parseFloat(t.volume_m3).toFixed(2)} m³</Badge>}{mm&&<Badge color={C.red}>⚠ MPa</Badge>}</div></div></div>); })}
        </div>}
        <button onClick={onClose} style={{background:C.bg,color:C.muted,border:`1px solid ${C.border}`,borderRadius:9,padding:"10px 20px",fontWeight:700,cursor:"pointer",width:"100%"}}>Close</button>
      </div>
    </div>);
  }

  if (!storageReady) {
    const loadFailed = saveStatus === "error";
    return (
      <main style={{minHeight:"100vh",background:C.bg,color:C.text,fontFamily:"'DM Sans','Segoe UI',sans-serif",padding:24}}>
        <button type="button" onClick={onBack} style={{background:C.card,color:C.text,border:`1px solid ${C.border}`,borderRadius:8,padding:"8px 14px",cursor:"pointer"}}>← Back</button>
        <section style={{maxWidth:480,margin:"64px auto",padding:24,background:C.card,border:`1px solid ${C.border}`,borderRadius:14}}>
          <h1 style={{fontSize:22,marginTop:0}}>Concrete Tracker</h1>
          <p role={loadFailed ? "alert" : "status"} style={{color:loadFailed ? C.red : C.text}}>
            {loadFailed ? "Couldn’t load saved records." : "Loading saved records…"}
          </p>
          {loadFailed && (
            <button type="button" onClick={()=>{
              setSaveStatus("loading");
              setLoadAttempt(attempt => attempt + 1);
            }} style={{background:C.card,color:C.text,border:`1px solid ${C.blue}`,borderRadius:8,padding:"8px 14px",fontWeight:700,cursor:"pointer"}}>Retry</button>
          )}
        </section>
      </main>
    );
  }

  return(
    <div style={{minHeight:"100vh",background:C.bg,color:C.text,fontFamily:"'DM Sans','Segoe UI',sans-serif",paddingBottom:60}}>
      {toast&&<div style={{position:"fixed",top:18,right:18,zIndex:999,background:toast.type==="err"?"#450a0a":"#052e16",color:toast.type==="err"?"#fca5a5":"#86efac",border:`1px solid ${toast.type==="err"?C.red:C.green}`,borderRadius:10,padding:"12px 22px",fontWeight:600,fontSize:14,boxShadow:"0 8px 32px #0009"}}>{toast.msg}</div>}
      {selectedTicket&&<TicketModal ticket={selectedTicket} onClose={()=>setSelectedTicket(null)} onSave={saveTicketEdits}/>} 
      {selectedInvoice&&<InvoiceModal invoice={selectedInvoice} onClose={()=>setSelectedInvoice(null)}/>}
      {feedbackOpen&&<div style={{position:"fixed",inset:0,background:"#000c",zIndex:250,display:"flex",alignItems:"center",justifyContent:"center",padding:16}} onClick={e=>e.target===e.currentTarget&&setFeedbackOpen(false)}>
        <div style={{background:C.card,border:`1px solid ${C.blue}66`,borderRadius:16,padding:26,width:"94%",maxWidth:560,maxHeight:"90vh",overflowY:"auto"}}>
          <div style={{fontWeight:800,fontSize:19,marginBottom:6}}>💬 Help Improve the Tracker</div>
          <div style={{color:C.sub,fontSize:13,lineHeight:1.6,marginBottom:16}}>If something looks wrong or could work better, please include the details below and attach a screenshot where possible. Do not delete or re-upload a record just to reproduce an issue.</div>
          <pre style={{background:C.bg,border:`1px solid ${C.border}`,borderRadius:10,padding:"14px 16px",whiteSpace:"pre-wrap",fontFamily:"inherit",fontSize:12,color:C.text,lineHeight:1.7,marginBottom:16}}>{`Fortuna Tracker Feedback — v${APP_VERSION}

Date/time:
Your name:
Page/tab:
What were you trying to do?
What did you expect to happen?
What actually happened?
Ticket or invoice number (if applicable):
Browser/device:
Screenshot attached: Yes / No`}</pre>
          <div style={{display:"flex",gap:9}}>
            <button onClick={copyFeedbackTemplate} style={{background:C.blue,color:"#fff",border:"none",borderRadius:9,padding:"10px 18px",fontWeight:800,cursor:"pointer",flex:1}}>📋 Copy Template</button>
            <button onClick={()=>setFeedbackOpen(false)} style={{background:C.bg,color:C.muted,border:`1px solid ${C.border}`,borderRadius:9,padding:"10px 18px",fontWeight:700,cursor:"pointer"}}>Close</button>
          </div>
        </div>
      </div>}
      {deletedOpen&&<div style={{position:"fixed",inset:0,background:"#000c",zIndex:250,display:"flex",alignItems:"center",justifyContent:"center",padding:16}} onClick={e=>e.target===e.currentTarget&&setDeletedOpen(false)}>
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:26,width:"94%",maxWidth:650,maxHeight:"90vh",overflowY:"auto"}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:12,marginBottom:18}}>
            <div><div style={{fontWeight:800,fontSize:19}}>🗑 Recently Deleted</div><div style={{color:C.muted,fontSize:12,marginTop:3}}>The 25 most recent deleted tickets and invoices can be restored here.</div></div>
            <button onClick={()=>setDeletedOpen(false)} style={{background:"transparent",color:C.muted,border:"none",fontSize:22,cursor:"pointer"}}>×</button>
          </div>
          {deletedRecords.length===0?<div style={{color:C.muted,textAlign:"center",padding:"36px 0"}}>Nothing has been deleted.</div>:deletedRecords.map((entry,i)=>{
            const r=entry.record||{};
            const label=entry.kind==="ticket"?`Ticket #${r.ticket_number||"—"}`:`Invoice ${r.invoice_number||"—"}`;
            return <div key={`${entry.deleted_at}-${i}`} style={{background:C.bg,border:`1px solid ${C.border}`,borderRadius:10,padding:"12px 14px",marginBottom:9,display:"flex",justifyContent:"space-between",alignItems:"center",gap:12,flexWrap:"wrap"}}>
              <div><div style={{fontWeight:750}}>{entry.kind==="ticket"?"🧾":"💰"} {label}</div><div style={{color:C.muted,fontSize:11,marginTop:3}}>{r.date||r.invoice_date||"No record date"} · deleted {new Date(entry.deleted_at).toLocaleString("en-CA")}</div></div>
              <button onClick={()=>undoDelete(entry)} style={{background:C.green+"18",color:C.green,border:`1px solid ${C.green}55`,borderRadius:8,padding:"7px 13px",fontWeight:800,cursor:"pointer"}}>↶ Restore</button>
            </div>;
          })}
        </div>
      </div>}

      <div style={{background:C.card,borderBottom:`1px solid ${C.border}`,padding:"16px 28px",display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:12}}>
        <div style={{display:"flex",alignItems:"center",gap:13}}>
          <button onClick={onBack} style={{background:"transparent",border:`1px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"6px 13px",fontWeight:700,fontSize:12,cursor:"pointer"}}>← Back</button>
          <div style={{width:40,height:40,borderRadius:11,background:C.accent,display:"flex",alignItems:"center",justifyContent:"center",fontSize:20}}>🏗️</div>
          <div>
            <div style={{fontWeight:800,fontSize:17}}>Concrete Tracker <span style={{color:C.muted,fontSize:10,fontWeight:700,verticalAlign:"middle",border:`1px solid ${C.border}`,borderRadius:5,padding:"2px 6px",marginLeft:5}}>v{APP_VERSION}</span></div>
            <div style={{color:C.muted,fontSize:12}}>{fmt(TOTAL_SCOPE_M3,1)} m³ scope · {tickets.length} tickets · {invoices.length} invoices{mpaMismatches.length>0?` · ⚠ ${mpaMismatches.length} MPa mismatch${mpaMismatches.length>1?"es":""}`:""}</div>
          </div>
        </div>
        <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
          <span style={{fontSize:11,color:saveStatus==="error"?C.red:saveStatus==="saved"?C.green:C.muted,fontWeight:700}}>
            {saveStatus==="saved"?"💾 Saved":saveStatus==="saving"?"⏳ Saving...":saveStatus==="error"?"⚠ Save error":"⏳ Loading..."}
          </span>
          <button onClick={()=>setFeedbackOpen(true)} style={{background:"transparent",color:C.blue,border:`1px solid ${C.blue}55`,borderRadius:9,padding:"9px 13px",fontWeight:750,fontSize:12,cursor:"pointer"}}>💬 Feedback</button>
          <button onClick={()=>setDeletedOpen(true)} style={{background:"transparent",color:C.muted,border:`1px solid ${C.border}`,borderRadius:9,padding:"9px 13px",fontWeight:750,fontSize:12,cursor:"pointer"}}>🗑 Deleted{deletedRecords.length?` (${deletedRecords.length})`:""}</button>
          <button onClick={exportXLSX} style={{background:C.green,color:"#052e16",border:"none",borderRadius:9,padding:"10px 22px",fontWeight:800,fontSize:14,cursor:"pointer"}}>⬇ Export .xlsx</button>
        </div>
      </div>

      {mpaMismatches.length>0&&<div style={{background:"#450a0a",borderBottom:`1px solid ${C.red}`,padding:"10px 28px",display:"flex",alignItems:"center",gap:12}}>
        <span style={{color:C.red,fontWeight:800,fontSize:13}}>⚠ {mpaMismatches.length} ticket{mpaMismatches.length>1?"s":""} with MPa mismatch</span>
        <button onClick={()=>setTab("tickets")} style={{background:C.red+"22",color:C.red,border:`1px solid ${C.red}44`,borderRadius:6,padding:"4px 12px",fontSize:12,fontWeight:700,cursor:"pointer"}}>View Tickets →</button>
      </div>}

      <div style={{padding:"14px 28px 0",display:"flex",gap:4,borderBottom:`1px solid ${C.border}`,overflowX:"auto"}}>
        {TAB("dashboard","📊 Dashboard")}
        {TAB("tickets",`🧾 Tickets (${tickets.length})${mpaMismatches.length>0?" ⚠":""}`)}
        {TAB("invoices",`💰 Invoices (${invoices.length})${invoicesWithIssues>0?` ⚠${invoicesWithIssues}`:""}`)}
        {TAB("costs","📈 Invoiced Costs")}
        {TAB("remaining","🔮 Forecast & Remaining")}
        {TAB("pumping","💧 Pumping")}
        {TAB("testing",`🔬 Testing (${tests.length})`)}
        {TAB("mpa","🧪 By MPa")}
        {TAB("scope","📋 Full Scope")}
      </div>

      <div style={{padding:"26px 28px"}}>
        {tab==="dashboard"&&(
          <div>
            <div style={{display:"flex",gap:14,flexWrap:"wrap",marginBottom:26}}>
              <Stat label="Structural Poured" value={`${fmt(totalPoured)} m³`} sub={`${fmt(totalYd3)} yd³${ancillaryVolume>0?` · ${fmt(ancillaryVolume)} m³ ancillary excluded`:""}`} color={C.accent}/>
              <Stat label="Remaining"      value={`${fmt(remaining)} m³`}    sub={`${fmt(remaining*M3_TO_YD3)} yd³`}  color={remaining>0?C.yellow:C.green}/>
              <Stat label="Overage"        value={`${fmt(totalOverage)} m³`} sub={overageAreas.length?`${overageAreas.length} area${overageAreas.length>1?"s":""} over scope`:"none recorded"} color={totalOverage>0?C.red:C.green}/>
              <Stat label="Tickets"        value={tickets.length}             sub="dockets scanned"                    color={C.blue}/>
              <Stat label="Pump Used"      value={`${fmt(totalPumpM3)} m³`}  sub={`$${totalPumpCost.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})} charged`} color={pumpPct>90?C.red:C.teal}/>
              <Stat label="MPa Mismatches" value={mpaMismatches.length}       sub={mpaMismatches.length>0?"⚠ review required":"✓ all clear"} color={mpaMismatches.length>0?C.red:C.green}/>
              <Stat label="Invoices"       value={invoices.length}            sub={invoicesWithIssues>0?`⚠ ${invoicesWithIssues} need review`:invoices.length>0?"✓ all matched":"none yet"} color={invoicesWithIssues>0?C.red:C.purple}/>
            </div>
            <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:"20px 24px",marginBottom:24}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:10}}><span style={{fontWeight:700}}>Overall Progress</span><span style={{color:C.accent,fontWeight:800,fontFamily:"monospace"}}>{fmt(pct,1)}%</span></div>
              <Bar pct={pct} color={pct>=100?C.green:C.accent}/>
              <div style={{display:"flex",justifyContent:"space-between",marginTop:8,color:C.muted,fontSize:12}}><span>{fmt(codedPoured)} m³ coded to scope</span><span>{fmt(TOTAL_SCOPE_M3,1)} m³ total scope</span></div>
            </div>
            <div style={{display:"flex",gap:14,marginBottom:16,flexWrap:"wrap"}}>
              <div onDragOver={e=>{e.preventDefault();setDrag(true);}} onDragLeave={()=>setDrag(false)} onDrop={e=>{e.preventDefault();setDrag(false);handleTicketFiles(e.dataTransfer.files);}} onClick={()=>fileRef.current.click()} style={{border:`2px dashed ${drag?C.accent:C.border}`,borderRadius:14,padding:"28px 20px",textAlign:"center",cursor:"pointer",flex:1,minWidth:200,background:drag?C.accent+"11":C.card,transition:"all .2s"}}>
                <div style={{fontSize:28,marginBottom:8}}>📎</div>
                <div style={{fontWeight:700,fontSize:14,marginBottom:4}}>Scan Ticket</div>
                <div style={{color:C.muted,fontSize:12}}>Photo or PDF · MPa auto-checked</div>
                <input ref={fileRef} type="file" multiple accept="image/*,application/pdf" style={{display:"none"}} onChange={e=>handleTicketFiles(e.target.files)}/>
              </div>
              <div onDragOver={e=>{e.preventDefault();setInvDrag(true);}} onDragLeave={()=>setInvDrag(false)} onDrop={e=>{e.preventDefault();setInvDrag(false);handleInvoiceFiles(e.dataTransfer.files);}} onClick={()=>invFileRef.current.click()} style={{border:`2px dashed ${invDrag?C.purple:C.border}`,borderRadius:14,padding:"28px 20px",textAlign:"center",cursor:"pointer",flex:1,minWidth:200,background:invDrag?C.purple+"11":C.card,transition:"all .2s"}}>
                <div style={{fontSize:28,marginBottom:8}}>💰</div>
                <div style={{fontWeight:700,fontSize:14,marginBottom:4}}>Scan Invoice</div>
                <div style={{color:C.muted,fontSize:12}}>Auto-matches to tickets</div>
                <input ref={invFileRef} type="file" multiple accept="image/*,application/pdf" style={{display:"none"}} onChange={e=>handleInvoiceFiles(e.target.files)}/>
              </div>
            </div>
            {loading&&<div style={{background:"#1e3a5f",border:`1px solid ${C.blue}`,borderRadius:11,padding:"13px 20px",color:"#93c5fd",fontWeight:600,marginBottom:16}}>⏳ {loadMsg||"Processing…"}</div>}
            <button onClick={()=>setManualOpen(true)} style={{background:C.card,border:`1px solid ${C.border}`,color:C.text,borderRadius:9,padding:"10px 20px",fontWeight:700,cursor:"pointer",fontSize:13}}>✏️ Add Ticket Manually</button>

            {/* REVIEW QUEUE */}
            {reviewQueue.length > 0 && (
              <div style={{marginTop:28}}>
                <div style={{background:"#1a2e1a",border:`2px solid ${C.green}`,borderRadius:16,padding:"20px 24px"}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18,flexWrap:"wrap",gap:10}}>
                    <div>
                      <div style={{fontWeight:800,fontSize:17,color:C.green}}>📍 Confirm Ticket Locations</div>
                      <div style={{color:C.muted,fontSize:13,marginTop:3}}>{reviewQueue.length} ticket{reviewQueue.length>1?"s":""} scanned — assign each to the correct area and element before saving</div>
                    </div>
                    <button
                      onClick={async()=>{
                        const uncategorizedPump = reviewQueue.find(t=>parseFloat(t.pump_volume_m3)>0 && !PUMP_CATEGORIES.includes(t.pump_category));
                        if(uncategorizedPump){
                          showToast(`Select a pumping budget category for slip ${uncategorizedPump.ticket_number||"—"} before saving.`,"err");
                          return;
                        }
                        const codingProblem=reviewQueue.find(t=>ticketCodingIssue(t));
                        if(codingProblem){
                          showToast(`Ticket ${codingProblem.ticket_number||"—"} needs a ${ticketCodingIssue(codingProblem)} before it can be saved.`,"err");
                          return;
                        }
                        // Re-check the shared store at the final commit point in
                        // case somebody saved one of these tickets during review.
                        const latestSaved = await storageGet("concrete-data");
                        const latestTickets = latestSaved?.tickets || tickets;
                        const duplicateNumbers = reviewQueue
                          .filter(t=>ticketNumberKey(t.ticket_number) && latestTickets.some(saved=>ticketNumberKey(saved.ticket_number)===ticketNumberKey(t.ticket_number)))
                          .map(t=>t.ticket_number);
                        if(duplicateNumbers.length){
                          showToast(`Save blocked — ticket${duplicateNumbers.length>1?"s":""} already exist${duplicateNumbers.length===1?"s":""}: ${duplicateNumbers.join(", ")}`,"err");
                          return;
                        }
                        const mpaWarnings=[];
                        reviewQueue.forEach(t=>{const mm=checkMpaMismatch(t);if(mm)mpaWarnings.push(t);});
                        if(mpaWarnings.length&&!window.confirm(`${mpaWarnings.length} ticket${mpaWarnings.length>1?"s have":" has"} an MPa mismatch. Save the actual ticket data anyway?`)) return;
                        // Merge with the freshest shared copy so another user's
                        // recently saved tickets are not overwritten.
                        const ticketsToSave=reviewQueue;
                        // If this batch includes a standalone pump slip, it
                        // replaces any pump estimate copied onto that date's
                        // delivery tickets instead of being added to it.
                        const pumpMigration=migratePumpSlipAuthority([...latestTickets,...ticketsToSave]);
                        setTickets(pumpMigration.tickets);
                        setReviewQueue([]);
                        if(mpaWarnings.length>0) showToast(`⚠ ${mpaWarnings.length} MPa mismatch${mpaWarnings.length>1?"es":""} detected!`,"err");
                        else showToast(`${reviewQueue.length} ticket${reviewQueue.length>1?"s":""} saved ✓`);
                        setTab("tickets");
                      }}
                      style={{background:C.green,color:"#052e16",border:"none",borderRadius:9,padding:"10px 22px",fontWeight:800,fontSize:14,cursor:"pointer"}}>
                      ✓ Save All Tickets
                    </button>
                  </div>

                  {reviewQueue.map((t,i)=>{
                    const specMpa = t.area && t.item ? MPA_SPEC[`${t.area}|||${t.item}`] : null;
                    const mismatch = checkMpaMismatch(t);
                    return(
                      <div key={t.id} style={{background:C.card,border:`1px solid ${mismatch?C.red+"66":C.border}`,borderRadius:12,padding:"16px 18px",marginBottom:12}}>
                        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",flexWrap:"wrap",gap:8,marginBottom:12}}>
                          <div>
                            <span style={{fontWeight:800,fontSize:15}}>🧾 Ticket #{t.ticket_number||"—"}</span>
                            <span style={{color:C.muted,fontSize:12,marginLeft:10}}>{t.date}</span>
                            <span style={{color:C.muted,fontSize:12,marginLeft:10}}>🏭 {t.supplier}</span>
                          </div>
                          <div style={{display:"flex",gap:7,flexWrap:"wrap",alignItems:"center"}}>
                            {t.volume_m3&&<Badge color={C.accent}>{parseFloat(t.volume_m3).toFixed(2)} m³</Badge>}
                            {t.pump_volume_m3&&<Badge color={C.teal}>{parseFloat(t.pump_volume_m3).toFixed(2)} m³ pumped</Badge>}
                            {t.pump_hours_charged&&<Badge color={C.blue}>{parseFloat(t.pump_hours_charged)} pump hrs</Badge>}
                            {t.mix_design&&<Badge color={mismatch?C.red:specMpa?C.green:C.muted}>{t.mix_design}</Badge>}
                          </div>
                        </div>

                        <div style={{display:"flex",gap:10,flexWrap:"wrap",alignItems:"flex-end"}}>
                          <div style={{flex:1,minWidth:210}}>
                            <label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:4}}>Ticket Use *</label>
                            <select value={ticketUse(t)} onChange={e=>{
                              const val=e.target.value;
                              setReviewQueue(q=>q.map((x,j)=>j===i?{...x,ticket_use:val,...(val!=="structural"?{area:"",item:"",_suggested:false}:{})}:x));
                            }} style={{width:"100%",background:C.bg,border:`1px solid ${isStructuralTicket(t)?C.blue:C.teal}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box"}}>
                              {TICKET_USES.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}
                            </select>
                          </div>
                          <div style={{flex:1,minWidth:160}}>
                            <label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:4}}>
                              Area {isStructuralTicket(t)?"*":"— not required"} {t._suggested&&t.area?<span style={{color:C.blue,fontWeight:600,fontSize:9,letterSpacing:.5}}> 🤖 suggested</span>:null}
                            </label>
                            <select disabled={!isStructuralTicket(t)} value={t.area||""} onChange={e=>{
                              const val=e.target.value;
                              setReviewQueue(q=>q.map((x,j)=>j===i?{...x,area:val,item:"",_suggested:false}:x));
                            }} style={{width:"100%",background:C.bg,border:`1px solid ${!isStructuralTicket(t)?C.border:t.area?C.blue:C.yellow}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box",opacity:isStructuralTicket(t)?1:.55}}>
                              <option value="">{isStructuralTicket(t)?"— select area —":"— ancillary material —"}</option>
                              {AREAS.map(a=><option key={a} value={a}>{a}</option>)}
                            </select>
                          </div>
                          {parseFloat(t.pump_volume_m3)>0&&<div style={{flex:1,minWidth:190}}>
                            <label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:4}}>Pumping Budget Category *</label>
                            <select value={t.pump_category||""} onChange={e=>setReviewQueue(q=>q.map((x,j)=>j===i?{...x,pump_category:e.target.value}:x))} style={{width:"100%",background:C.bg,border:`1px solid ${PUMP_CATEGORIES.includes(t.pump_category)?C.teal:C.yellow}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box"}}>
                              <option value="">— select pumping category —</option>
                              {PUMP_CATEGORIES.map(category=><option key={category} value={category}>{category}</option>)}
                            </select>
                          </div>}
                          <div style={{flex:1,minWidth:160}}>
                            <label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:4}}>
                              Element {isStructuralTicket(t)?"*":"— not required"} {t._suggested&&t.item?<span style={{color:C.blue,fontWeight:600,fontSize:9,letterSpacing:.5}}> 🤖 suggested</span>:null}
                            </label>
                            <select disabled={!isStructuralTicket(t)} value={t.item||""} onChange={e=>{
                              const val=e.target.value;
                              setReviewQueue(q=>q.map((x,j)=>j===i?{...x,item:val,_suggested:false}:x));
                            }} style={{width:"100%",background:C.bg,border:`1px solid ${!isStructuralTicket(t)?C.border:t.item?C.blue:C.yellow}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box",opacity:isStructuralTicket(t)?1:.55}}>
                              <option value="">{isStructuralTicket(t)?"— select element —":"— ancillary material —"}</option>
                              {ITEMS.map(it=><option key={it} value={it}>{it}</option>)}
                            </select>
                          </div>
                          <div style={{minWidth:160}}>
                            <label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:4}}>Spec MPa</label>
                            <div style={{background:C.bg,border:`1px solid ${mismatch?C.red:specMpa?C.blue+"66":C.border}`,borderRadius:8,padding:"9px 12px",fontSize:14,fontWeight:700,color:mismatch?C.red:specMpa?C.blue:C.muted,minHeight:38,boxSizing:"border-box"}}>
                              {!isStructuralTicket(t)?"Not applicable":specMpa||"— select area & element —"}
                            </div>
                          </div>
                          {parseFloat(t.volume_m3)>0&&<div style={{flex:1,minWidth:180}}>
                            <label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:4}}>Ticket Mix / MPa *</label>
                            <input value={t.mix_design||""} onChange={e=>setReviewQueue(q=>q.map((x,j)=>j===i?{...x,mix_design:e.target.value}:x))} placeholder="e.g. 35 MPa" style={{width:"100%",background:C.bg,border:`1px solid ${parseMpaNum(t.mix_design)?C.blue:C.yellow}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box",minHeight:38}}/>
                          </div>}
                        </div>

                        {mismatch&&(
                          <div style={{marginTop:10,background:"#450a0a",border:`1px solid ${C.red}`,borderRadius:8,padding:"9px 14px",fontSize:13,color:"#fca5a5",fontWeight:600}}>
                            ⚠ MPa mismatch — ticket says <b>{mismatch.ticketMpa}</b> but spec requires <b>{mismatch.specMpa}</b> — verify against the drawing and mix record
                          </div>
                        )}
                        {specMpa&&parseMpaNum(t.mix_design)&&!mismatch&&(
                          <div style={{marginTop:10,background:"#052e16",border:`1px solid ${C.green}44`,borderRadius:8,padding:"9px 14px",fontSize:13,color:"#86efac",fontWeight:600}}>
                            ✓ Ticket strength meets or exceeds spec. Verify exposure class against the approved mix.
                          </div>
                        )}
                        {!isStructuralTicket(t)&&(
                          <div style={{marginTop:10,background:C.teal+"12",border:`1px solid ${C.teal}55`,borderRadius:8,padding:"9px 14px",fontSize:13,color:"#99f6e4",fontWeight:600}}>
                            Kept for ticket history and invoice reconciliation · excluded from structural progress and remaining quantities
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {tab==="tickets"&&(
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20,flexWrap:"wrap",gap:12}}>
              <div><div style={{fontWeight:700,fontSize:18}}>Ticket Log</div>{mpaMismatches.length>0&&<div style={{color:C.red,fontSize:13,marginTop:2}}>⚠ {mpaMismatches.length} ticket{mpaMismatches.length>1?"s":""} with MPa mismatch</div>}</div>
              <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"}}>
                <div style={{position:"relative"}}>
                  <span style={{position:"absolute",left:12,top:"50%",transform:"translateY(-50%)",color:C.muted,pointerEvents:"none"}}>⌕</span>
                  <input value={ticketSearch} onChange={e=>setTicketSearch(e.target.value)} placeholder="Search date, ticket #, supplier…" style={{width:280,maxWidth:"70vw",background:C.card,border:`1px solid ${C.border}`,borderRadius:9,padding:"9px 34px 9px 34px",color:C.text,fontSize:13,boxSizing:"border-box"}}/>
                  {ticketSearch&&<button onClick={()=>setTicketSearch("")} title="Clear search" style={{position:"absolute",right:9,top:"50%",transform:"translateY(-50%)",background:"transparent",border:"none",color:C.muted,cursor:"pointer",fontSize:16,padding:2}}>×</button>}
                </div>
                <button onClick={()=>fileRef.current.click()} style={{background:C.accent,color:"#fff",border:"none",borderRadius:9,padding:"9px 18px",fontWeight:700,cursor:"pointer",fontSize:13}}>+ Scan Ticket</button>
              </div>
              <input ref={fileRef} type="file" multiple accept="image/*,application/pdf" style={{display:"none"}} onChange={e=>handleTicketFiles(e.target.files)}/>
            </div>
            {tickets.length===0?<div style={{color:C.muted,textAlign:"center",padding:"60px 0"}}>No tickets yet.</div>
            :filteredTickets.length===0?<div style={{color:C.muted,textAlign:"center",padding:"60px 0"}}>No tickets match “{ticketSearch}”.</div>
            :(()=>{
              const dateKey=value=>String(value||"").trim().slice(0,10)||"No date";
              const formatDate=value=>{
                if(value==="No date") return "No Date Assigned";
                const parts=String(value).split("-").map(Number);
                const d=parts.length===3?new Date(parts[0],parts[1]-1,parts[2]):new Date(value);
                return Number.isNaN(d.getTime())?value:d.toLocaleDateString("en-CA",{year:"numeric",month:"short",day:"numeric"});
              };
              const grouped=new Map();
              [...filteredTickets]
                .sort((a,b)=>dateKey(b.date).localeCompare(dateKey(a.date)))
                .forEach(ticket=>{
                  const key=dateKey(ticket.date);
                  if(!grouped.has(key)) grouped.set(key,[]);
                  grouped.get(key).push(ticket);
                });
              return <div>{[...grouped.entries()].map(([date,dayTickets])=>{
                const isOpen=!!expandedTicketDates[date];
                return <div key={date} style={{background:C.card,border:`1px solid ${isOpen?C.accent+"66":C.border}`,borderRadius:12,marginBottom:9,overflow:"hidden"}}>
                  <button type="button" onClick={()=>setExpandedTicketDates(current=>({...current,[date]:!current[date]}))} style={{width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,background:"transparent",border:"none",padding:"14px 16px",color:C.text,textAlign:"left",cursor:"pointer",fontFamily:"inherit"}}>
                    <span style={{fontWeight:800,fontSize:14}}>{formatDate(date)}</span>
                    <span style={{fontSize:18,color:C.muted,transform:isOpen?"rotate(180deg)":"none",transition:"transform .15s"}}>⌄</span>
                  </button>
                  {isOpen&&<div style={{borderTop:`1px solid ${C.border}`,padding:"10px 14px 4px"}}>
                    {dayTickets.map(t=>{
                      const mismatch=checkMpaMismatch(t);
                      const specMpa=t.area&&t.item?MPA_SPEC[`${t.area}|||${t.item}`]:null;
                      return <div key={t.id} onClick={()=>setSelectedTicket(t)} style={{background:C.bg,border:`1px solid ${mismatch?C.red+"88":C.border}`,borderRadius:10,padding:"14px 16px",marginBottom:10,cursor:"pointer"}}>
                        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:8,flexWrap:"wrap",gap:8}}>
                          <div><span style={{fontWeight:800,fontSize:15}}>{t.ticket_number||"No ticket #"}</span></div>
                          <div style={{display:"flex",gap:7,flexWrap:"wrap",alignItems:"center"}}>
                            {!isStructuralTicket(t)&&<Badge color={C.teal}>{ticketUseLabel(t)}</Badge>}
                            {t.volume_m3&&<Badge color={C.accent}>{parseFloat(t.volume_m3).toFixed(2)} m³</Badge>}
                            {t.mix_design&&<Badge color={mismatch?C.red:C.green}>{t.mix_design}{mismatch?" ⚠":""}</Badge>}
                            {specMpa&&!mismatch&&<Badge color={C.muted}>spec: {specMpa}</Badge>}
                            {parseFloat(t.pump_volume_m3)>0&&<Badge color={C.teal}>💧 {parseFloat(t.pump_volume_m3).toFixed(2)} m³</Badge>}
                            {(t.file_url||t.originalFile)&&<button onClick={e=>{ e.stopPropagation(); const src=t.file_url||t.originalFile; const isImg=/^data:image|\.(jpg|jpeg|png|gif|webp|heic)/i.test(src); const w=window.open(); w.document.write(isImg?`<html><body style="margin:0;background:#000;display:flex;align-items:center;justify-content:center;min-height:100vh"><img src="${src}" style="max-width:100%;max-height:100vh;object-fit:contain"></body></html>`:`<iframe src="${src}" width="100%" height="100%" style="border:none;position:fixed;top:0;left:0"></iframe>`); }} style={{background:"transparent",border:`1px solid ${C.blue}44`,color:C.blue,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>📄 View</button>}
                            <button onClick={e=>{ e.stopPropagation(); if(window.confirm(`Delete ticket #${t.ticket_number||"this ticket"}? This will restore its volume to the remaining-work totals. You can undo this from Recently Deleted.`)) deleteTicket(t); }} style={{background:"transparent",border:`1px solid ${C.red}44`,color:C.red,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>🗑 Delete</button>
                          </div>
                        </div>
                        <div style={{display:"flex",gap:16,flexWrap:"wrap",fontSize:13,color:C.sub}}>
                          {t.supplier&&<span>🏭 {t.supplier}</span>}
                          {!isStructuralTicket(t)&&<span style={{color:C.teal}}>↳ Excluded from structural progress</span>}
                          {t.area&&<span>📍 {t.area}{t.item?` — ${t.item}`:""}</span>}
                          {t.invoice_number&&<span>🧾 Inv: {t.invoice_number}</span>}
                        </div>
                        {mismatch&&<div style={{marginTop:8,background:"#450a0a",borderRadius:7,padding:"7px 12px",fontSize:12,color:"#fca5a5",fontWeight:600}}>⚠ MPa mismatch — ticket: {mismatch.ticketMpa} · spec: {mismatch.specMpa}</div>}
                      </div>;
                    })}
                  </div>}
                </div>;
              })}</div>;
            })()}
          </div>
        )}

        {tab==="costs"&&(
          <div>
            <div style={{display:'flex',justifyContent:'space-between',gap:12,alignItems:'center',flexWrap:'wrap',marginBottom:18}}>
              <div><div style={{fontSize:20,fontWeight:800}}>Invoiced Cost Breakdown</div><div style={{color:C.sub,fontSize:12}}>Actual invoice lines · Before HST · Not a payment ledger</div></div>
              <button onClick={()=>{
                const wb=XLSX.utils.book_new();
                const add=(name,data)=>XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(data.length?data:[{Note:'No data'}]),name);
                add('Categories',costReport.categories.map(c=>({Category:c.label,Type:c.kind,'Invoiced Before HST':Math.round(c.amount*100)/100,Quantities:Object.entries(c.quantities).map(([unit,qty])=>`${qty.toFixed(2)} ${unit}`).join('; ')})));
                add('Monthly',costReport.months.map(m=>({Month:m.month,'Net Invoiced':Math.round(m.total*100)/100,'Admixture and Weather Extras':Math.round(m.extras*100)/100,'Cold Associated':Math.round(m.cold*100)/100,'Hot Associated':Math.round(m.hot*100)/100,'Concrete m3':Math.round(m.concreteM3*100)/100,'Extras per Concrete m3':m.concreteM3?Math.round(m.extras/m.concreteM3*100)/100:''})));
                add('Invoice Lines',costReport.rows.map(r=>({Invoice:r.invoice,'Invoice Date':r.date,Description:r.description,Category:r.label,Quantity:r.quantity||'',Unit:r.unit,'Amount Before HST':Math.round(r.amount*100)/100,Source:r.source})));
                XLSX.writeFile(wb,`Fortuna_Invoiced_Costs_${new Date().toISOString().slice(0,10)}.xlsx`);
              }} style={{background:C.green,color:'#052e16',border:0,borderRadius:9,padding:'10px 16px',cursor:'pointer',fontWeight:800}}>⬇ Export Cost Breakdown</button>
            </div>
            <div style={{display:'flex',gap:12,flexWrap:'wrap',marginBottom:16}}>
              <Stat label="Gross invoiced · pre-HST" value={money(costReport.gross)} color={C.blue}/>
              <Stat label="Credit memos · pre-HST" value={money(costReport.credits)} color={C.green}/>
              <Stat label="Net invoiced · pre-HST" value={money(costReport.net)} color={C.teal}/>
            </div>
            <div style={{background:C.card,border:`1px solid ${C.border}`,padding:16,borderRadius:12,marginBottom:15}}>
              <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Costs are grouped from Ocean's saved invoice line descriptions. Waterproofing is tracked across every level. Grout is included in billed costs but excluded from structural poured volume. Credits are shown separately rather than assigned to a material without supporting details.</div>
              <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>{[['categories','By Category'],['monthly','Monthly / Seasonal'],['details','Invoice Lines']].map(([key,label])=><button key={key} onClick={()=>setCostView(key)} style={{background:costView===key?C.blue:C.card2,color:C.text,border:`1px solid ${C.border}`,padding:'8px 12px',borderRadius:8,cursor:'pointer',fontWeight:700}}>{label}</button>)}</div>
            </div>
            {costView==='categories'&&<div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:12,padding:18,overflowX:'auto'}}><div style={{fontWeight:800,marginBottom:12}}>Cost categories</div><table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}><thead><tr style={{textAlign:'left',color:C.sub}}><th style={{padding:10}}>Category</th><th style={{padding:10}}>Invoiced quantity (from invoice)</th><th style={{padding:10,textAlign:'right'}}>Amount before HST</th></tr></thead><tbody>{costReport.categories.map(c=><tr key={c.key} style={{borderTop:`1px solid ${C.border}`}}><td style={{padding:10}}>{c.label}</td><td style={{padding:10,color:C.sub}}>{Object.entries(c.quantities).map(([unit,qty])=>`${qty.toFixed(2)} ${unit}`).join(' · ')||'—'}</td><td style={{padding:10,textAlign:'right',fontWeight:700,color:c.amount<0?C.green:C.text}}>{c.amount<0?'-':''}{money(Math.abs(c.amount))}</td></tr>)}</tbody><tfoot><tr style={{borderTop:`2px solid ${C.blue}`}}><td style={{padding:12,fontWeight:800}}>Net invoiced</td><td></td><td style={{padding:12,textAlign:'right',fontWeight:800}}>{money(costReport.reconciled)}</td></tr></tfoot></table></div>}
            {costView==='monthly'&&<div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:12,padding:18,overflowX:'auto'}}><div style={{fontWeight:800,marginBottom:6}}>Monthly admixture & weather-related costs</div><div style={{fontSize:12,color:C.sub,marginBottom:12}}>Grouped by invoice month (delivery date may differ). Cold/hot describes typical product use, not proven weather causation. The per-m³ measure is indicative only when concrete and extras appear on invoices in the same month.</div><table style={{width:'100%',borderCollapse:'collapse',fontSize:12}}><thead><tr style={{color:C.sub,textAlign:'right'}}>{['Month','Net billed','Additives / specialty','Cold-associated','Hot-associated','Concrete m³','Extras / m³'].map(x=><th key={x} style={{padding:9}}>{x}</th>)}</tr></thead><tbody>{costReport.months.map(m=><tr key={m.month} style={{borderTop:`1px solid ${C.border}`,textAlign:'right'}}><td style={{padding:9}}>{m.month}</td><td style={{padding:9}}>{money(m.total)}</td><td style={{padding:9}}>{money(m.extras)}</td><td style={{padding:9}}>{money(m.cold)}</td><td style={{padding:9}}>{money(m.hot)}</td><td style={{padding:9}}>{m.concreteM3.toFixed(2)}</td><td style={{padding:9}}>{m.concreteM3?money(m.extras/m.concreteM3):'—'}</td></tr>)}</tbody></table></div>}
            {costView==='details'&&<div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:12,padding:18,overflowX:'auto'}}><div style={{fontWeight:800,marginBottom:12}}>Supporting invoice charges</div><table style={{width:'100%',borderCollapse:'collapse',fontSize:12}}><thead><tr style={{color:C.sub,textAlign:'left'}}>{['Invoice','Date','Description','Category','Quantity','Amount'].map(t=><th key={t} style={{padding:8}}>{t}</th>)}</tr></thead><tbody>{costReport.rows.map((r,i)=><tr key={i} style={{borderTop:`1px solid ${C.border}`}}><td style={{padding:8}}>{r.invoice}</td><td style={{padding:8}}>{r.date}</td><td style={{padding:8}}>{r.description}</td><td style={{padding:8}}>{r.label}</td><td style={{padding:8}}>{r.quantity?`${r.quantity} ${r.unit}`:'—'}</td><td style={{padding:8,textAlign:'right'}}>{money(r.amount)}</td></tr>)}</tbody></table></div>}
            <div style={{color:Math.abs(costReport.net-costReport.reconciled)<0.02?C.green:C.yellow,fontSize:12,marginTop:12}}>Reconciliation: category total {money(costReport.reconciled)} / net invoiced {money(costReport.net)} {Math.abs(costReport.net-costReport.reconciled)<0.02?'✓ Balanced':'⚠ Review extraction or rounding'}</div>
          </div>
        )}

        {tab==="invoices"&&(
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20,flexWrap:"wrap",gap:12}}>
              <div><div style={{fontWeight:700,fontSize:18}}>Invoice Matching</div><div style={{color:C.muted,fontSize:13,marginTop:2}}>Auto-matched against logged tickets</div></div>
              <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"}}>
                <div style={{position:"relative"}}>
                  <span style={{position:"absolute",left:12,top:"50%",transform:"translateY(-50%)",color:C.muted,pointerEvents:"none"}}>⌕</span>
                  <input value={invoiceSearch} onChange={e=>setInvoiceSearch(e.target.value)} placeholder="Search date, invoice #, supplier…" style={{width:280,maxWidth:"70vw",background:C.card,border:`1px solid ${C.border}`,borderRadius:9,padding:"9px 34px 9px 34px",color:C.text,fontSize:13,boxSizing:"border-box"}}/>
                  {invoiceSearch&&<button onClick={()=>setInvoiceSearch("")} title="Clear search" style={{position:"absolute",right:9,top:"50%",transform:"translateY(-50%)",background:"transparent",border:"none",color:C.muted,cursor:"pointer",fontSize:16,padding:2}}>×</button>}
                </div>
                <button onClick={()=>invFileRef.current.click()} style={{background:C.purple,color:"#fff",border:"none",borderRadius:9,padding:"9px 18px",fontWeight:700,cursor:"pointer",fontSize:13}}>+ Scan Invoice / Credit</button>
              </div>
              <input ref={invFileRef} type="file" multiple accept="image/*,application/pdf" style={{display:"none"}} onChange={e=>handleInvoiceFiles(e.target.files)}/>
            </div>
            <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:"18px 22px",marginBottom:20}}>
              <div style={{color:C.muted,fontSize:11,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:5}}>Total Billed to Date — Before HST</div>
              <div style={{fontWeight:850,fontSize:28,color:C.green}}>${invoicedBeforeHst.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})}</div>
              <div style={{color:C.muted,fontSize:11,marginTop:4}}>Before HST · {billingInvoices.length} active invoice{activeInvoices.length===1?"":"s"}{supersededInvoiceCount?` · ${supersededInvoiceCount} superseded excluded`:""}</div>
            </div>
            <section style={{background:C.card,border:`1px solid ${C.blue}77`,borderRadius:12,padding:'16px 20px',marginBottom:18}}>
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:10,flexWrap:'wrap',gap:8}}><b style={{fontSize:16}}>Credit Memos ({creditMemos.length})</b><Badge color={creditReviewCount?C.yellow:C.green}>{creditReviewCount?`${creditReviewCount} awaiting review`:'No outstanding credit links'}</Badge></div>
              <p style={{color:C.sub,fontSize:12,marginBottom:12}}>Credits stay visible here after uploading, even when they have no errors. Open one to confirm its original invoice references.</p>
              {creditMemos.length===0?<div style={{color:C.muted,fontSize:12}}>No credit memos uploaded yet.</div>:[...creditMemos].sort((a,b)=>String(b.invoice_date||'').localeCompare(String(a.invoice_date||''))).map(credit=>{const pair=supersededReversals.get(normalizeInvoiceNumber(credit.invoice_number));const refs=pair?[pair.original]:referencedCreditInvoices(credit,invoices);const pending=pair?[]:refs.filter(inv=>outstandingForInvoice(inv).length>0);return <button key={credit.id} onClick={()=>setSelectedInvoice(credit)} style={{display:'flex',alignItems:'center',justifyContent:'space-between',width:'100%',gap:10,background:C.bg,border:`1px solid ${C.border}`,borderRadius:8,color:C.text,padding:'12px',marginBottom:7,cursor:'pointer',textAlign:'left'}}><span><b>{credit.invoice_number||'Credit memo'}</b><span style={{display:'block',fontSize:11,color:C.sub}}>{credit.invoice_date||'No date'} · {refs.length} referenced invoice(s){pair?` · full reversal of ${pair.original.invoice_number}`:""}</span></span><span style={{textAlign:'right'}}><b style={{color:C.green}}>-{money(creditNetAmount(credit))}</b><span style={{display:'block',fontSize:11,color:pending.length?C.yellow:C.green}}>{pair?'Reversal linked · not deducted twice':pending.length?`${pending.length} needing review`:'Links reviewed / no active warnings'}</span></span></button>})}
            </section>
            {invoices.length===0?<div style={{color:C.muted,textAlign:"center",padding:"60px 0"}}>No invoices yet.</div>
            :filteredInvoices.length===0?<div style={{color:C.muted,textAlign:"center",padding:"60px 0"}}>No invoices match “{invoiceSearch}”.</div>
            :(()=>{
              const dateKey=value=>String(value||"").trim().slice(0,10)||"No date";
              const formatDate=value=>{
                if(value==="No date") return "No Date Assigned";
                const parts=String(value).split("-").map(Number);
                const d=parts.length===3?new Date(parts[0],parts[1]-1,parts[2]):new Date(value);
                return Number.isNaN(d.getTime())?value:d.toLocaleDateString("en-CA",{year:"numeric",month:"short",day:"numeric"});
              };
              const grouped=new Map();
              [...filteredInvoices].filter(inv=>!isCreditMemo(inv))
                .sort((a,b)=>dateKey(b.invoice_date).localeCompare(dateKey(a.invoice_date)))
                .forEach(invoice=>{
                  const key=dateKey(invoice.invoice_date);
                  if(!grouped.has(key)) grouped.set(key,[]);
                  grouped.get(key).push(invoice);
                });
              return <div>{[...grouped.entries()].map(([date,dayInvoices])=>{
                const isOpen=!!expandedInvoiceDates[date];
                const invoicesNeedingReview=dayInvoices.filter(inv=>!isCreditMemo(inv)&&outstandingForInvoice(inv).length>0);
                const groupHasIssues=invoicesNeedingReview.length>0;
                return <div key={date} style={{background:C.card,border:`1px solid ${groupHasIssues?C.red+"77":isOpen?C.purple+"66":C.border}`,borderRadius:12,marginBottom:9,overflow:"hidden"}}>
                  <button type="button" onClick={()=>setExpandedInvoiceDates(current=>({...current,[date]:!current[date]}))} style={{width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,background:groupHasIssues?C.red+"08":"transparent",border:"none",padding:"14px 16px",color:C.text,textAlign:"left",cursor:"pointer",fontFamily:"inherit"}}>
                    <span style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
                      <span style={{fontWeight:800,fontSize:14}}>{formatDate(date)}</span>
                      {groupHasIssues&&<Badge color={C.red}>⚠ {invoicesNeedingReview.length} need review</Badge>}
                    </span>
                    <span style={{fontSize:18,color:groupHasIssues?C.red:C.muted,transform:isOpen?"rotate(180deg)":"none",transition:"transform .15s"}}>⌄</span>
                  </button>
                  {isOpen&&<div style={{borderTop:`1px solid ${C.border}`,padding:"10px 14px 4px"}}>
                    {dayInvoices.map(inv=>{ const m=matchInvoiceToTickets(inv,tickets); const chargeAudit=invoiceChargeAudit(inv,m.needsReconciliation?[]:m.ticketsOnInvoice); const calculatedIssues=invoiceCalculatedChecks(inv).filter(check=>check.mismatch); const rateIssues=invoiceContractRateChecks(inv,m.needsReconciliation?[]:m.ticketsOnInvoice,liveOceanContractRates,groutRateBaselines).filter(check=>check.mismatch); const supersession=invoiceSupersessionMap.get(normalizeInvoiceNumber(inv.invoice_number)); const rebillOf=invoiceRebillReference(inv); const isSuperseded=!!supersession; const hasIssues=outstandingForInvoice(inv).length>0; const hasWarnings=m.needsReconciliation&&outstandingForInvoice(inv).some(f=>f.key==="tickets:reconciliation");
                      return <div key={inv.id} onClick={()=>setSelectedInvoice(inv)} style={{background:C.bg,border:`1px solid ${hasIssues?C.red+"66":C.border}`,borderRadius:10,padding:"15px 16px",marginBottom:10,cursor:"pointer"}}>
                        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:10,flexWrap:"wrap",gap:8}}>
                          <div><span style={{fontWeight:800,fontSize:15}}>Invoice {inv.invoice_number||"—"}</span></div>
                          <div style={{display:"flex",gap:7,flexWrap:"wrap",alignItems:"center"}}>{inv.total_amount>0&&<Badge color={isSuperseded?C.muted:C.green}>{inv.currency||""} {inv.total_amount?.toLocaleString()}</Badge>}{isSuperseded?<Badge color={C.muted}>↪ Superseded by {supersession.replacement.invoice_number||"replacement"}</Badge>:rebillOf?<Badge color={C.blue}>↩ Rebill of {rebillOf}</Badge>:null}<Badge color={isSuperseded?C.muted:hasIssues?C.red:hasWarnings?C.yellow:C.green}>{isCreditMemo(inv)?"↩ Credit memo":invoiceResolvedByCredit(inv,creditMemos)?"✓ Credited":!hasIssues&&findingsForInvoice(inv).some(f=>findingResolution(inv,f))?"✓ Reviewed":isSuperseded?"Audit history":hasIssues?"⚠ Review":hasWarnings?"Support Check":"✓ Matched"}</Badge>
                            {(inv.file_url||inv.originalFile)&&<button onClick={e=>{ e.stopPropagation(); const src=inv.file_url||inv.originalFile; const isImg=/^data:image|\.(jpg|jpeg|png|gif|webp|heic)/i.test(src); const w=window.open(); w.document.write(isImg?`<html><body style="margin:0;background:#000;display:flex;align-items:center;justify-content:center;min-height:100vh"><img src="${src}" style="max-width:100%;max-height:100vh;object-fit:contain"></body></html>`:`<iframe src="${src}" width="100%" height="100%" style="border:none;position:fixed;top:0;left:0"></iframe>`); }} style={{background:"transparent",border:`1px solid ${C.blue}44`,color:C.blue,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>📄 View</button>}
                            <button onClick={e=>{ e.stopPropagation(); if(window.confirm(`Delete invoice ${inv.invoice_number||"this invoice"}? You can undo this from Recently Deleted.`)) deleteInvoice(inv); }} style={{background:"transparent",border:`1px solid ${C.red}44`,color:C.red,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>🗑 Delete</button>
                          </div>
                        </div>
                        <div style={{display:"flex",gap:20,fontSize:13,color:C.sub,flexWrap:"wrap"}}>
                          {inv.supplier&&<span>🏭 {inv.supplier}</span>}
                          <span style={{color:m.matched.length>0?C.green:C.muted}}>✓ {m.matched.length} matched</span>
                          {isSuperseded&&<span style={{color:C.muted}}>↪ excluded from totals · original retained for audit</span>}
                          {!isSuperseded&&m.unmatched.length>0&&<span style={{color:C.red}}>⚠ {m.unmatched.length} not found</span>}
                          {!isSuperseded&&m.volumeOverbilled&&<span style={{color:C.red}}>⚠ Possible volume overbilling</span>}
                          {!isSuperseded&&chargeAudit.issues.length>0&&<span style={{color:C.red}}>⚠ {chargeAudit.issues.length} charge mismatch{chargeAudit.issues.length===1?"":"es"}</span>}
                          {!isSuperseded&&calculatedIssues.length>0&&<span style={{color:C.red}}>⚠ calculated fee mismatch</span>}
                          {!isSuperseded&&rateIssues.length>0&&<span style={{color:C.red}}>⚠ {rateIssues.length} contract-rate issue{rateIssues.length===1?"":"s"}</span>}
                          {!isSuperseded&&chargeAudit.comparisons.length>0&&chargeAudit.issues.length===0&&<span style={{color:C.green}}>✓ extra charges checked</span>}
                        </div>
                      </div>;
                    })}
                  </div>}
                </div>;
              })}</div>;
            })()}
          </div>
        )}

        {tab==="pumping"&&(
          <div>
            <div style={{display:"flex",gap:14,flexWrap:"wrap",marginBottom:24}}>
              <Stat label="Total Pumped"    value={`${fmt(totalPumpM3)} m³`}        sub={`of ${fmt(TOTAL_PUMP_BUDGET_M3)} m³ budgeted`} color={pumpPct>100?C.red:C.teal}/>
              <Stat label="Pump Remaining"  value={`${fmt(pumpRemaining)} m³`}      sub="budget left"                                    color={pumpRemaining<50?C.red:C.yellow}/>
              <Stat label="Pump Hours Used" value={`${fmt(totalPumpHours)} hrs`}    sub={`of ${fmt(TOTAL_PUMP_BUDGET_HOURS)} hrs budgeted`} color={totalPumpHours>TOTAL_PUMP_BUDGET_HOURS?C.red:C.blue}/>
              <Stat label="Hours Remaining" value={`${fmt(pumpHoursRemaining)} hrs`} sub="budget left" color={pumpHoursRemaining<10?C.red:C.yellow}/>
              <Stat label="Pumping Charged" value={`$${totalPumpCost.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})}`} sub="before HST · from invoices/tickets" color={C.green}/>
              <Stat label="Tickets w/ Pump" value={tickets.filter(t=>parseFloat(t.pump_volume_m3)>0).length} sub="of total tickets" color={C.blue}/>
            </div>
            <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:"20px 24px",marginBottom:24}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:10}}><span style={{fontWeight:700}}>Overall Pump Usage vs Budget</span><span style={{color:pumpPct>90?C.red:C.teal,fontWeight:800,fontFamily:"monospace"}}>{fmt(pumpPct,1)}%</span></div>
              <Bar pct={pumpPct} color={pumpPct>100?C.red:pumpPct>80?C.yellow:C.teal}/>
              <div style={{display:"flex",justifyContent:"space-between",marginTop:8,color:C.muted,fontSize:12}}><span>{fmt(totalPumpM3)} m³ used</span><span>{fmt(TOTAL_PUMP_BUDGET_M3)} m³ budgeted</span></div>
            </div>
            <div style={{fontWeight:800,fontSize:15,marginBottom:12}}>Budget Breakdown by Category</div>
            {PUMP_BUDGET.map(row => {
              const categoryTickets = tickets.filter(t => t.pump_category === row.category);
              const used = categoryTickets.reduce((s,t) => s + (parseFloat(t.pump_volume_m3)||0), 0);
              const ticketHours = categoryTickets.reduce((s,t) => {
                const date=String(t.date||"").slice(0,10);
                return s+(invoicedPumpHourDates.has(date)?0:(parseFloat(t.pump_hours_charged)||0));
              }, 0);
              const invoiceHours = invoicePumpHoursData.reduce((sum,invoiceRow)=>{
                // Assign an invoice's hourly charge to the pumping category
                // with the greatest pumped volume on that date. This correctly
                // places shared-pour invoices such as July 27 with the primary
                // pumped scope instead of duplicating hours across categories.
                const volumeByCategory={};
                tickets.filter(t=>String(t.date||"").slice(0,10)===invoiceRow.date).forEach(t=>{
                  if(!t.pump_category)return;
                  volumeByCategory[t.pump_category]=(volumeByCategory[t.pump_category]||0)+(parseFloat(t.pump_volume_m3)||0);
                });
                const primaryCategory=Object.entries(volumeByCategory).sort((a,b)=>b[1]-a[1])[0]?.[0];
                return sum+(primaryCategory===row.category?invoiceRow.hours:0);
              },0);
              const hoursUsed = ticketHours + invoiceHours;
              const pct2 = row.volume_m3 > 0 ? Math.min(100,(used/row.volume_m3)*100) : 0;
              const over = used > row.volume_m3;
              const hoursOver = hoursUsed > row.hours;
              return (
                <div key={row.category} style={{background:C.card,border:`1px solid ${over?C.red+"66":C.border}`,borderRadius:13,padding:"16px 20px",marginBottom:10}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8,flexWrap:"wrap",gap:8}}>
                    <span style={{fontWeight:700}}>{row.category}</span>
                    <div style={{display:"flex",gap:8,alignItems:"center"}}>
                      {(over||hoursOver) && <Badge color={C.red}>⚠ Over Budget</Badge>}
                      <Badge color={C.teal}>{fmt(used)} / {fmt(row.volume_m3)} m³</Badge>
                      <Badge color={hoursOver?C.red:C.blue}>{fmt(hoursUsed)} / {fmt(row.hours)} hrs</Badge>
                    </div>
                  </div>
                  <Bar pct={pct2} color={over?C.red:pct2>80?C.yellow:C.teal}/>
                  <div style={{display:"flex",justifyContent:"space-between",marginTop:6,color:C.muted,fontSize:12}}>
                    <span>{fmt(used)} m³ used</span>
                    <span style={{color:over?C.red:C.muted}}>{over ? `⚠ ${fmt(used-row.volume_m3)} m³ over` : `${fmt(row.volume_m3-used)} m³ remaining`}</span>
                  </div>
                  <div style={{display:"flex",justifyContent:"space-between",marginTop:4,color:C.muted,fontSize:12}}>
                    <span>{fmt(hoursUsed)} hrs charged</span>
                    <span style={{color:hoursOver?C.red:C.muted}}>{hoursOver ? `⚠ ${fmt(hoursUsed-row.hours)} hrs over` : `${fmt(row.hours-hoursUsed)} hrs remaining`}</span>
                  </div>
                </div>
              );
            })}
            <div style={{marginTop:20,fontWeight:800,fontSize:15,marginBottom:12}}>Tickets with Pumping</div>
            {tickets.filter(t=>parseFloat(t.pump_volume_m3)>0).length===0
              ? <div style={{color:C.muted,textAlign:"center",padding:"40px 0"}}>No tickets with pumping charges yet</div>
              : tickets.filter(t=>parseFloat(t.pump_volume_m3)>0).map(t=>(
                <div key={t.id} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:12,padding:"14px 18px",marginBottom:8,display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:8}}>
                  <div><span style={{fontWeight:700}}>#{t.ticket_number||"—"}</span><span style={{color:C.muted,fontSize:12,marginLeft:10}}>{t.date}</span>{t.area&&<span style={{color:C.sub,fontSize:12,marginLeft:10}}>📍 {t.area}{t.item?` — ${t.item}`:""}</span>}</div>
                  <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                    <Badge color={C.teal}>{fmt(parseFloat(t.pump_volume_m3))} m³ pumped</Badge>
                    {t.pump_hours_charged&&<Badge color={C.blue}>{fmt(parseFloat(t.pump_hours_charged))} hrs charged</Badge>}
                    {t.pump_cost&&<Badge color={C.green}>${parseFloat(t.pump_cost).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})}</Badge>}
                  </div>
                </div>
              ))
            }
          </div>
        )}

        {tab==="testing"&&(
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20,flexWrap:"wrap",gap:12}}>
              <div>
                <div style={{fontWeight:800,fontSize:18}}>Concrete Test Reports</div>
                <div style={{color:C.muted,fontSize:13,marginTop:2}}>{tests.length} report{tests.length!==1?"s":""} uploaded · cylinder break results</div>
              </div>
              <div
                onDragEnter={e=>{e.preventDefault();setTestDrag(true);}}
                onDragOver={e=>{e.preventDefault();setTestDrag(true);}}
                onDragLeave={e=>{e.preventDefault();if(!e.currentTarget.contains(e.relatedTarget))setTestDrag(false);}}
                onDrop={e=>{e.preventDefault();setTestDrag(false);handleTestFiles(e.dataTransfer.files);}}
                onClick={()=>{ const i=document.createElement("input"); i.type="file"; i.multiple=true; i.accept="image/*,application/pdf"; i.onchange=e=>handleTestFiles(e.target.files); i.click(); }}
                style={{border:`2px dashed ${testDrag?C.blue:C.border}`,borderRadius:12,padding:"16px 24px",textAlign:"center",cursor:"pointer",background:testDrag?C.blue+"12":C.card,transition:"all .15s"}}>
                <div style={{fontSize:22,marginBottom:4}}>🔬</div>
                <div style={{fontWeight:700,fontSize:13}}>{testDrag?"Drop Test Reports Here":"Drag & Drop Test Reports"}</div>
                <div style={{color:C.muted,fontSize:11}}>or click to browse · PDF or photo</div>
              </div>
            </div>
            {tests.length>0&&<div style={{marginBottom:18}}>
              <div style={{position:"relative",maxWidth:520}}>
                <span style={{position:"absolute",left:13,top:"50%",transform:"translateY(-50%)",color:C.muted,fontSize:14}}>⌕</span>
                <input
                  type="text"
                  value={testSearch}
                  onChange={e=>setTestSearch(e.target.value)}
                  placeholder="Search report #, date, area, element, lab, ticket or mix…"
                  style={{width:"100%",boxSizing:"border-box",background:C.card,border:`1px solid ${C.border}`,borderRadius:10,padding:"11px 38px 11px 38px",color:C.text,fontSize:13,outline:"none"}}
                />
                {testSearch&&<button onClick={()=>setTestSearch("")} title="Clear search" style={{position:"absolute",right:9,top:"50%",transform:"translateY(-50%)",background:"transparent",border:"none",color:C.muted,fontSize:18,cursor:"pointer",padding:4}}>×</button>}
              </div>
            </div>}
            {tests.length===0
              ? <div style={{color:C.muted,textAlign:"center",padding:"60px 0",fontSize:15}}>No test reports uploaded yet<br/><span style={{fontSize:13}}>Upload lab cylinder break reports to track 7/14/28 day results</span></div>
              : (() => {
                  const formatTestDate = value => {
                    if (!value) return "Date Not Assigned";
                    const parts = String(value).split("-").map(Number);
                    const d = parts.length===3 ? new Date(parts[0], parts[1]-1, parts[2]) : new Date(value);
                    if (Number.isNaN(d.getTime())) return value;
                    return d.toLocaleDateString("en-CA", { year:"numeric", month:"short", day:"numeric" });
                  };

                  const search = testSearch.trim().toLowerCase();
                  const visibleTests = !search ? tests : tests.filter(test => {
                    const haystack = [
                      test.report_number, test.date_sampled, test.date_cast, test.pour_area, test.pour_element, test.test_location,
                      test.lab_name, test.ticket_number, test.mix_design, test.supplier, test.technician,
                      test.slump_mm, test.air_content_pct, test.specified_mpa, test.notes
                    ].filter(v=>v!=null).join(" ").toLowerCase();
                    return haystack.includes(search);
                  });

                  if (visibleTests.length===0) return (
                    <div style={{color:C.muted,textAlign:"center",padding:"46px 0",fontSize:14}}>
                      No concrete test reports match “{testSearch}”.
                    </div>
                  );

                  const sortedTests=[...visibleTests].sort((a,b)=>{
                    const dateCompare=String(b.date_cast||b.date_sampled||"").localeCompare(String(a.date_cast||a.date_sampled||""));
                    if(dateCompare!==0) return dateCompare;
                    const aLocation=a.test_location||[a.pour_area,a.pour_element].filter(Boolean).join(" — ")||"";
                    const bLocation=b.test_location||[b.pour_area,b.pour_element].filter(Boolean).join(" — ")||"";
                    return aLocation.localeCompare(bLocation);
                  });

                  const groupMap=new Map();
                  sortedTests.forEach(test=>{
                    const castDate=test.date_cast||test.date_sampled||"";
                    const location=test.test_location||[test.pour_area,test.pour_element].filter(Boolean).join(" — ")||"Location not assigned";
                    const normalizedDate=String(castDate).trim().slice(0,10).toLowerCase();
                    const normalizedLocation=String(location).toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
                    const groupKey=`${normalizedDate}|||${normalizedLocation}`;
                    if(!groupMap.has(groupKey))groupMap.set(groupKey,{key:groupKey,castDate,location,tests:[]});
                    groupMap.get(groupKey).tests.push(test);
                  });
                  const testGroups=[...groupMap.values()];

                  const groupStatus = group => {
                    const currentTests=currentConcreteTestReports(group.tests);
                    const statuses=currentTests.map(concreteTestStatus);
                    const counts={
                      pass:statuses.filter(item=>item.level==="pass").length,
                      pending:statuses.filter(item=>item.level==="pending"&&!/review required/i.test(item.label||"")).length,
                      followup:statuses.filter(item=>item.level==="extended_pending").length,
                      fail:statuses.filter(item=>item.level==="fail").length,
                      review:statuses.filter(item=>item.level==="pending"&&/review required/i.test(item.label||"")).length,
                    };
                    const fail=statuses.find(item=>item.level==="fail");
                    if(fail) return {...fail,category:"fail",currentTests,counts};
                    const followup=statuses.find(item=>item.level==="extended_pending");
                    if(followup) return {...followup,category:"followup",currentTests,counts};
                    const review=statuses.find(item=>item.level==="pending"&&/review required/i.test(item.label||""));
                    if(review) return {...review,category:"review",currentTests,counts};
                    if(counts.pass>0&&counts.pending>0) return {level:"pending",label:"Mixed progress",category:"mixed",currentTests,counts,color:C.blue};
                    if(statuses.length&&counts.pass===statuses.length) return {...statuses[0],category:"pass",currentTests,counts};
                    const pending=statuses.find(item=>item.level!=="pass")||statuses[0];
                    return {...pending,category:"pending",currentTests,counts};
                  };

                  const groupsWithStatus=testGroups.map(group=>{
                    const monitorStatus=groupStatus(group);
                    return {...group,currentTests:monitorStatus.currentTests||currentConcreteTestReports(group.tests),monitorStatus};
                  });
                  const summaryCounts=groupsWithStatus.reduce((totals,group)=>{
                    const counts=group.monitorStatus.counts||{};
                    totals.pass+=counts.pass||0;
                    totals.pending+=counts.pending||0;
                    totals.followup+=counts.followup||0;
                    totals.fail+=(counts.fail||0)+(counts.review||0);
                    return totals;
                  },{pass:0,pending:0,followup:0,fail:0});
                  const attentionGroups=groupsWithStatus.filter(group=>["followup","fail","review"].includes(group.monitorStatus.category));
                  const displayedGroups=testView==="attention"?attentionGroups:groupsWithStatus;
                  const followupGroups=groupsWithStatus.filter(group=>group.monitorStatus.category==="followup");

                  return <div>
                    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(150px,1fr))",gap:10,marginBottom:14}}>
                      {[
                        {label:"Strength Met",count:summaryCounts.pass,color:C.green,icon:"✓"},
                        {label:"28-Day Pending",count:summaryCounts.pending,color:C.blue,icon:"○"},
                        {label:"Follow-Up Required",count:summaryCounts.followup,color:C.yellow,icon:"⚠"},
                        {label:"Action / Review",count:summaryCounts.fail,color:C.red,icon:"!"},
                      ].map(item=><div key={item.label} style={{background:item.color+"10",border:`1px solid ${item.color}44`,borderRadius:11,padding:"12px 14px"}}><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8}}><span style={{color:C.muted,fontSize:10,fontWeight:800,textTransform:"uppercase",letterSpacing:.7}}>{item.label}</span><span style={{color:item.color,fontWeight:900,fontSize:18}}>{item.icon} {item.count}</span></div></div>)}
                    </div>

                    {followupGroups.length>0&&<div style={{background:C.yellow+"12",border:`1px solid ${C.yellow}77`,borderRadius:12,padding:"13px 16px",marginBottom:14}}>
                      <div style={{fontWeight:850,color:C.yellow,marginBottom:6}}>⚠ Follow-Up Required</div>
                      {followupGroups.map(group=>{ const status=group.monitorStatus; const next=pendingTestsForGroup(group,status)[0]; return <div key={group.key} style={{fontSize:12,color:C.sub,marginTop:4}}><b style={{color:C.text}}>{formatTestDate(group.castDate)} · {group.location}</b>{Number.isFinite(status.average)?` — ${status.age}-day average ${status.average.toFixed(1)} MPa`:""}{next?.break_date?` · ${next.age_days||"Follow-up"}-day test ${formatTestDate(next.break_date)}`:""}</div>;})}
                    </div>}

                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,flexWrap:"wrap",marginBottom:12}}>
                      <div style={{display:"flex",gap:7}}>
                        <button type="button" onClick={()=>setTestView("attention")} style={{background:testView==="attention"?C.yellow+"22":C.card,border:`1px solid ${testView==="attention"?C.yellow:C.border}`,color:testView==="attention"?C.yellow:C.sub,borderRadius:8,padding:"7px 12px",fontSize:12,fontWeight:800,cursor:"pointer"}}>Needs Attention {attentionGroups.length?`(${attentionGroups.length})`:""}</button>
                        <button type="button" onClick={()=>setTestView("all")} style={{background:testView==="all"?C.blue+"18":C.card,border:`1px solid ${testView==="all"?C.blue:C.border}`,color:testView==="all"?C.blue:C.sub,borderRadius:8,padding:"7px 12px",fontSize:12,fontWeight:800,cursor:"pointer"}}>All Tests ({groupsWithStatus.length})</button>
                      </div>
                      {testView==="attention"&&attentionGroups.length===0&&<span style={{color:C.green,fontSize:12,fontWeight:700}}>✓ No tests currently require attention</span>}
                    </div>

                    {displayedGroups.length>0&&<div style={{display:"grid",gridTemplateColumns:"110px minmax(0,1.35fr) minmax(0,1.15fr) minmax(0,1fr) 22px",gap:10,padding:"0 14px 8px",color:C.muted,fontSize:10,fontWeight:800,letterSpacing:.7,textTransform:"uppercase"}}>
                      <span>Cast / Cure Date</span><span>Location</span><span>Status</span><span>Next Test</span><span></span>
                    </div>}
                    {displayedGroups.length===0&&<div style={{background:C.green+"0D",border:`1px solid ${C.green}33`,borderRadius:12,padding:"30px 18px",textAlign:"center",color:C.green,fontWeight:800}}>✓ Nothing currently needs follow-up or action</div>}
                    {displayedGroups.map(group=>{
                      const status=group.monitorStatus;
                      const registerStatus=status.category==="pass"
                        ? {label:"Strength Met",color:C.green,icon:"✓"}
                        : status.category==="fail"
                          ? {label:"Action Required",color:C.red,icon:"⚠"}
                          : status.category==="review"
                            ? {label:"Review Required",color:C.red,icon:"⚠"}
                            : status.category==="followup"
                              ? {label:`${status.age||28}-Day Low — Follow-Up`,color:C.yellow,icon:"⚠"}
                              : status.category==="mixed"
                                ? {label:`✓ ${status.counts?.pass||0} Met · ○ ${status.counts?.pending||0} Pending`,color:C.blue,icon:""}
                                : {label:"28-Day Pending",color:C.blue,icon:"○"};
                      const nextTest=status.category==="pass"?null:pendingTestsForGroup(group,status)[0];
                      const isOpen=!!expandedTests[group.key];
                      const nextTestText=status.category==="pass"
                        ? "Strength requirement met"
                        : nextTest?.break_date
                          ? `${formatTestDate(nextTest.break_date)}${nextTest.age_days?` · ${nextTest.age_days}-day`:""}`
                          : nextTest?.age_days
                            ? `${nextTest.age_days}-day test pending`
                            : status.category==="fail"?"Testing complete":"Awaiting test date";
                      const rowTint=status.category==="pass"?C.green+"0A":status.category==="followup"?C.yellow+"12":["fail","review"].includes(status.category)?C.red+"12":C.card;
                      const rowBorder=status.category==="pass"?C.green+"44":status.category==="followup"?C.yellow+"88":["fail","review"].includes(status.category)?C.red+"88":C.blue+"33";
                      const nextColor=status.category==="followup"?C.yellow:["fail","review"].includes(status.category)?C.red:nextTest?C.blue:C.muted;
                      return <div key={group.key} style={{background:rowTint,border:`1px solid ${isOpen?registerStatus.color+"99":rowBorder}`,borderRadius:12,marginBottom:9,overflow:"hidden"}}>
                        <button type="button" onClick={()=>setExpandedTests(current=>({...current,[group.key]:!current[group.key]}))} style={{width:"100%",display:"grid",gridTemplateColumns:"110px minmax(0,1.35fr) minmax(0,1.15fr) minmax(0,1fr) 22px",gap:10,alignItems:"center",background:"transparent",border:"none",padding:"14px",color:C.text,textAlign:"left",cursor:"pointer",fontFamily:"inherit"}}>
                          <div><div style={{fontWeight:800,fontSize:13,color:status.category==="pass"?C.green:C.text}}>{formatTestDate(group.castDate)}</div><div style={{color:C.muted,fontSize:10,marginTop:2}}>{group.tests.length} report{group.tests.length!==1?"s":""}{group.currentTests&&group.currentTests.length!==group.tests.length?` · ${group.currentTests.length} current test set${group.currentTests.length!==1?"s":""}`:""}</div></div>
                          <div style={{fontWeight:750,fontSize:13}}>{group.location}</div>
                          <div style={{minWidth:0}}><Badge color={registerStatus.color}>{registerStatus.icon?`${registerStatus.icon} `:""}{registerStatus.label}</Badge></div>
                          <div style={{fontSize:12,color:nextColor,fontWeight:nextTest?700:500}}>{nextTestText}</div>
                          <div style={{fontSize:18,color:C.muted,textAlign:"center",transform:isOpen?"rotate(180deg)":"none",transition:"transform .15s"}}>⌄</div>
                        </button>

                        {isOpen&&<div style={{borderTop:`1px solid ${C.border}`,padding:"0 18px"}}>
                          {group.tests.map((test,reportIndex)=>{ const detailStatus=concreteTestStatus(test); const isCurrent=(group.currentTests||[]).includes(test); const detailBadge=!isCurrent?{label:"Historical report",color:C.muted}:detailStatus.level==="pass"?{label:"✓ Strength Met",color:C.green}:detailStatus.level==="extended_pending"?{label:"⚠ Follow-Up Required",color:C.yellow}:detailStatus.level==="fail"?{label:"⚠ Action Required",color:C.red}:/review required/i.test(detailStatus.label||"")?{label:"⚠ Review Required",color:C.red}:{label:"○ 28-Day Pending",color:C.blue}; return <div key={test.id||reportIndex} style={{padding:"16px 0 18px",borderTop:reportIndex?`1px solid ${C.border}`:"none"}}>
                          <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",flexWrap:"wrap",gap:10,marginBottom:14}}>
                            <div><div style={{fontWeight:800,fontSize:15}}>Report #{test.report_number||"—"}</div><div style={{color:C.muted,fontSize:12,marginTop:3}}>{test.lab_name||"Lab unknown"}{test.ticket_number&&<span> · Ticket #{test.ticket_number}</span>}</div></div>
                            <div style={{display:"flex",gap:7,flexWrap:"wrap",alignItems:"center"}}>
                              <Badge color={detailBadge.color}>{detailBadge.label}</Badge>
                              {test.mix_design&&<Badge color={C.accent}>{test.mix_design}</Badge>}
                              {test.file_url&&<button onClick={()=>window.open(test.file_url,"_blank")} style={{background:"transparent",border:`1px solid ${C.blue}44`,color:C.blue,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>📄 View</button>}
                              <button onClick={()=>editTestLocation(test)} title="Edit the descriptive location only; test results remain locked" style={{background:"transparent",border:`1px solid ${C.accent}44`,color:C.accent,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>✎ Edit Label</button>
                              <button onClick={()=>setTests(prev=>prev.filter(x=>x.id!==test.id))} style={{background:"transparent",border:`1px solid ${C.red}44`,color:C.red,borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:700,cursor:"pointer"}}>✕</button>
                            </div>
                          </div>
                          <div style={{display:"flex",gap:10,flexWrap:"wrap",marginBottom:12}}>
                            {test.slump_mm!=null&&<div style={{background:C.bg,borderRadius:8,padding:"8px 14px",fontSize:12}}><span style={{color:C.muted}}>Slump </span><span style={{fontWeight:700}}>{test.slump_mm} mm</span></div>}
                            {test.air_content_pct!=null&&<div style={{background:C.bg,borderRadius:8,padding:"8px 14px",fontSize:12}}><span style={{color:C.muted}}>Air </span><span style={{fontWeight:700}}>{test.air_content_pct}%</span></div>}
                            {test.specified_mpa!=null&&<div style={{background:C.bg,borderRadius:8,padding:"8px 14px",fontSize:12}}><span style={{color:C.muted}}>Spec </span><span style={{fontWeight:700}}>{test.specified_mpa} MPa</span></div>}
                            {Number.isFinite(detailStatus.average)&&<div style={{background:C.bg,borderRadius:8,padding:"8px 14px",fontSize:12}}><span style={{color:C.muted}}>{detailStatus.age}-day average </span><span style={{fontWeight:700,color:detailStatus.color}}>{detailStatus.average.toFixed(1)} MPa</span></div>}
                          </div>
                          <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                            {(test.results||[]).map((result,index)=>{ const breakState=concreteBreakDisplayState(test,result,detailStatus); return <div key={index} style={{background:breakState.color+"18",border:`1px solid ${breakState.color+"55"}`,borderRadius:10,padding:"10px 16px",minWidth:90,textAlign:"center"}}><div style={{color:C.muted,fontSize:11,fontWeight:700}}>{result.age_days} DAY</div><div style={{fontWeight:800,fontSize:18,color:breakState.color,margin:"4px 0"}}>{result.strength_mpa!=null?`${result.strength_mpa}`:"—"}<span style={{fontSize:11,fontWeight:400}}> MPa</span></div><div style={{fontSize:11,color:breakState.color,fontWeight:700}}>{breakState.label}</div>{result.break_date&&<div style={{fontSize:10,color:C.muted,marginTop:3}}>{result.break_date}</div>}</div>;})}
                          </div>
                          {test.notes&&<div style={{marginTop:12,color:C.muted,fontSize:12,borderTop:`1px solid ${C.border}`,paddingTop:10}}>📝 {test.notes}</div>}
                          </div>;})}
                        </div>}
                      </div>;
                    })}
                  </div>;
                })()
            }
          </div>
        )}

        {tab==="remaining"&&(()=>{
          const areaRows=AREAS.map(area=>{ const lines=scopeProgress.filter(r=>r.area===area); const scope=lines.reduce((s,r)=>s+r.m3,0); const poured=lines.reduce((s,r)=>s+r.poured,0); const hasScope=scope>0; const rem=Math.max(0,scope-poured); const over=Math.max(0,poured-scope); const p=hasScope?(poured/scope)*100:0; const status=over>0.01?"over":hasScope&&rem<=0.01?"complete":poured>0?"inprogress":"notstarted"; const baseRemaining=lines.reduce((s,line)=>s+line.remaining*(oceanBaseRateForMpa(line.mpa)||0),0); const estCost=rem>0?baseRemaining+rem*remainingAllowanceRate:0; const areaMpas=[...new Set(Object.entries(MPA_SPEC).filter(([key])=>key.startsWith(`${area}|||`)).map(([,mpa])=>mpa))]; return{area,scope,poured,rem,over,p,status,estCost,areaMpas,hasScope}; });
          const STATUS_CONFIG={over:{label:"⚠️ Over Scope",color:C.red},complete:{label:"✅ Complete",color:C.green},inprogress:{label:"🟡 In Progress",color:C.yellow},notstarted:{label:"🔴 Not Started",color:C.red}};
          return(<div>
            <div style={{fontWeight:700,fontSize:18,marginBottom:6}}>Concrete Forecast & Remaining Works</div>
            <div style={{color:C.muted,fontSize:13,marginBottom:22}}>Live scope forecast based on recorded concrete tickets · quantity and progress are shown first so the project status is clear at a glance</div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(190px,1fr))",gap:12,marginBottom:14}}>
              <Stat label="Total Concrete Scope" value={`${fmt(TOTAL_SCOPE_M3,1)} m³`} sub="live scope in tracker" color={C.blue}/>
              <Stat label="Poured to Date" value={`${fmt(codedPoured,1)} m³`} sub={`${fmt(pct,1)}% complete`} color={C.green}/>
              <Stat label="Remaining Forecast" value={`${fmt(remaining,1)} m³`} sub="still to pour" color={remaining>0?C.yellow:C.green}/>
              <Stat label="Scope Overage" value={`${fmt(totalOverage,1)} m³`} sub={overageAreas.length?`${overageAreas.length} area${overageAreas.length===1?"":"s"} over scope`:"none recorded"} color={totalOverage>0?C.red:C.teal}/>
            </div>
            <div style={{background:C.accent+"10",border:`1px solid ${C.accent}44`,borderRadius:12,padding:"13px 16px",marginBottom:20,display:"flex",justifyContent:"space-between",gap:12,alignItems:"center",flexWrap:"wrap"}}>
              <div><div style={{fontWeight:800,color:C.accent}}>Project Quantity Forecast</div><div style={{color:C.muted,fontSize:12,marginTop:3}}>{fmt(pct,1)}% poured · {fmt(remaining,1)} m³ remaining · {areaRows.filter(r=>r.status==="inprogress").length} area{areaRows.filter(r=>r.status==="inprogress").length===1?"":"s"} in progress · {areaRows.filter(r=>r.status==="over").length} over scope</div></div>
              <Badge color={totalOverage>0?C.yellow:C.green}>{totalOverage>0?"Review scope variances":"On scope"}</Badge>
            </div>
            <div style={{display:"flex",gap:12,flexWrap:"wrap",marginBottom:24}}>
              {[{emoji:"⚠️",count:areaRows.filter(r=>r.status==="over").length,label:"Over Scope",color:C.red},{emoji:"✅",count:areaRows.filter(r=>r.status==="complete").length,label:"Complete",color:C.green},{emoji:"🟡",count:areaRows.filter(r=>r.status==="inprogress").length,label:"In Progress",color:C.yellow},{emoji:"🔴",count:areaRows.filter(r=>r.status==="notstarted").length,label:"Not Started",color:C.red},{emoji:"🏗️",count:fmt(remaining,1),label:"m³ left",color:C.accent}].map(({emoji,count,label,color})=>(<div key={label} style={{background:color+"18",border:`1px solid ${color}44`,borderRadius:12,padding:"14px 20px",flex:1,minWidth:110,textAlign:"center"}}><div style={{fontSize:28}}>{emoji}</div><div style={{fontWeight:800,fontSize:22,color}}>{count}</div><div style={{color:C.muted,fontSize:12,marginTop:2}}>{label}</div></div>))}
            </div>
            <details style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:14,marginBottom:24,overflow:"hidden"}}>
              <summary style={{padding:"15px 18px",cursor:"pointer",fontWeight:800,listStyle:"none",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
                <span>Financial Forecast <span style={{color:C.muted,fontSize:11,fontWeight:600}}>— planning reference</span></span>
                <span style={{color:C.muted,fontSize:12}}>View cost details ▾</span>
              </summary>
              <div style={{padding:"0 18px 18px"}}>
                <div style={{background:C.yellow+"10",border:`1px solid ${C.yellow}44`,borderRadius:10,padding:"10px 13px",color:C.muted,fontSize:11,marginBottom:14}}>Planning reference only. Based on Ocean quoted rates and actual uploaded invoices, before HST. This is not a Southwest budget, accounting forecast, or approved cost report.</div>
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(190px,1fr))",gap:12,marginBottom:14}}>
                  <Stat label="Actual Invoiced" value={`$${invoicedBeforeHst.toLocaleString(undefined,{maximumFractionDigits:0})}`} sub={`${activeInvoices.length} active invoice${activeInvoices.length===1?"":"s"}${supersededInvoiceCount?` · ${supersededInvoiceCount} superseded`:""} · before HST`} color={C.green}/>
                  <Stat label="Estimated Remaining Cost" value={`$${estimateToComplete.toLocaleString(undefined,{maximumFractionDigits:0})}`} sub={`${fmt(remaining,1)} m³ remaining`} color={C.accent}/>
                  <Stat label="Projected Concrete Cost" value={`$${forecastAtCompletion.toLocaleString(undefined,{maximumFractionDigits:0})}`} sub="actual to date + planning estimate" color={forecastVariance>0?C.yellow:C.teal}/>
                  <Stat label="Quoted Scope Benchmark" value={`$${originalForecast.toLocaleString(undefined,{maximumFractionDigits:0})}`} sub="Ocean rates + scaled project allowances" color={C.blue}/>
                </div>
                <div style={{background:forecastStatus.color+"12",border:`1px solid ${forecastStatus.color}44`,borderRadius:12,padding:"13px 16px",marginBottom:16,display:"flex",justifyContent:"space-between",gap:12,alignItems:"center",flexWrap:"wrap"}}>
                  <div><div style={{fontWeight:800,color:forecastStatus.color}}>Cost Planning Indicator: {forecastStatus.label}</div><div style={{color:C.muted,fontSize:12,marginTop:3}}>Cost invoiced {fmt(costProgressPct,1)}% · concrete poured {fmt(pct,1)}% · based on {matchedInvoiceCount} matched invoice{matchedInvoiceCount===1?"":"s"}</div></div>
                  <Badge color={forecastStatus.color}>{forecastVariance>=0?"+":"-"}${Math.abs(forecastVariance).toLocaleString(undefined,{maximumFractionDigits:0})} · {Math.abs(forecastVariancePct).toFixed(2)}%</Badge>
                </div>
                <div style={{fontWeight:700,marginBottom:10}}>Forecast basis</div>
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(180px,1fr))",gap:10,fontSize:12}}>
                  {[['20 MPa','$205.90/m³'],['25 MPa','$214.80/m³'],['35 MPa','$247.20/m³'],['40 MPa','$271.50/m³'],['Original allowance basis',`$${OCEAN_ALLOWANCE_PER_M3.toFixed(2)}/m³`]].map(([label,value])=><div key={label} style={{background:C.bg,borderRadius:9,padding:"10px 13px"}}><div style={{color:C.muted}}>{label}</div><div style={{fontWeight:800,marginTop:3}}>{value}</div></div>)}
                </div>
                <div style={{color:C.muted,fontSize:11,marginTop:10}}>Actual invoices replace estimated spending as they are uploaded. Base concrete remaining is priced at Ocean's quoted rates. Actual additives, environmental charges, heating/cooling and pumping draw down the original allowance pool so early high-cost pours are not projected a second time.</div>
              </div>
            </details>
            {areaRows.map(row=>{ const sc=STATUS_CONFIG[row.status]; return(<div key={row.area} style={{background:C.card,border:`1px solid ${row.status==="over"?C.red+"88":row.status==="complete"?C.green+"44":row.status==="inprogress"?C.yellow+"44":C.border}`,borderRadius:13,padding:"15px 20px",marginBottom:10}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8,flexWrap:"wrap",gap:8}}>
                <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}><span style={{fontWeight:800,fontSize:15}}>📍 {row.area}</span><Badge color={sc.color}>{sc.label}</Badge>{row.areaMpas.map(m=><MpaBadge key={m} mpa={m}/>)}</div>
                <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>{row.hasScope?<Badge color={C.accent}>{fmt(row.p,1)}%</Badge>:<Badge color={C.yellow}>Scope Not Set</Badge>}</div>
              </div>
              <Bar pct={row.p} color={row.status==="over"?C.red:row.status==="complete"?C.green:row.status==="inprogress"?C.yellow:C.border}/>
              <div style={{display:"flex",gap:20,marginTop:9,fontSize:13,flexWrap:"wrap"}}>
                <span style={{color:C.muted}}>Poured: <b style={{color:C.text}}>{fmt(row.poured)} m³</b></span>
                <span style={{color:C.muted}}>Scope: <b style={{color:row.hasScope?C.text:C.yellow}}>{row.hasScope?`${fmt(row.scope)} m³`:"Not set"}</b></span>
                {!row.hasScope?null:row.over>0?<span style={{color:C.red,fontWeight:800}}>⚠ {fmt(row.over)} m³ over scope</span>:row.rem>0?<span style={{color:C.muted}}>Still to pour: <b style={{color:C.yellow}}>{fmt(row.rem)} m³</b></span>:<span style={{color:C.green,fontWeight:700}}>✓ All poured</span>}
              </div>
            </div>); })}
          </div>);
        })()}

        {tab==="mpa"&&(()=>{
          // Build MPa summary from scope and tickets
          const mpaSummary = {};
          SCOPE.forEach(r => {
            if (!r.mpa || !r.item) return;
            const num = parseMpaNum(r.mpa);
            if (!num) return;
            const key = `${num} MPa`;
            if (!mpaSummary[key]) mpaSummary[key] = { mpa: key, color: num>=35?C.purple:num>=32?C.blue:C.accent, scopeM3: 0, pouredM3: 0, tickets: [] };
            mpaSummary[key].scopeM3 += r.m3;
          });
          structuralTickets.forEach(t => {
            if (!t.mix_design || !t.volume_m3) return;
            const num = parseMpaNum(t.mix_design);
            if (!num) return;
            const key = `${num} MPa`;
            if (!mpaSummary[key]) mpaSummary[key] = { mpa: key, color: num>=35?C.purple:num>=32?C.blue:C.accent, scopeM3: 0, pouredM3: 0, tickets: [] };
            mpaSummary[key].pouredM3 += parseFloat(t.volume_m3) || 0;
            mpaSummary[key].tickets.push(t);
          });
          const rows = Object.values(mpaSummary).sort((a,b) => parseMpaNum(a.mpa) - parseMpaNum(b.mpa));
          const totalPouredAllMpa = rows.reduce((s,r) => s + r.pouredM3, 0);
          const totalScopeAllMpa  = rows.reduce((s,r) => s + r.scopeM3, 0);

          return (
            <div>
              <div style={{fontWeight:700,fontSize:18,marginBottom:6}}>Summary by MPa</div>
              <div style={{color:C.muted,fontSize:13,marginBottom:24}}>Scope and poured volumes grouped by concrete strength class</div>

              {/* Overall mini stats */}
              <div style={{display:"flex",gap:14,flexWrap:"wrap",marginBottom:28}}>
                {rows.map(r => {
                  const pct = r.scopeM3 > 0 ? (r.pouredM3/r.scopeM3)*100 : 0;
                  return (
                    <div key={r.mpa} style={{background:r.color+"18",border:`1px solid ${r.color}44`,borderRadius:14,padding:"18px 22px",flex:1,minWidth:150,textAlign:"center"}}>
                      <div style={{color:r.color,fontWeight:800,fontSize:22,marginBottom:4}}>{r.mpa}</div>
                      <div style={{color:C.text,fontWeight:800,fontSize:18,fontFamily:"monospace"}}>{r.pouredM3.toFixed(1)} m³</div>
                      <div style={{color:C.muted,fontSize:12,marginTop:2}}>of {r.scopeM3.toFixed(1)} m³ scope</div>
                      <div style={{marginTop:10}}><Bar pct={pct} color={r.color}/></div>
                      <div style={{color:r.color,fontWeight:700,fontSize:13,marginTop:6}}>{pct.toFixed(1)}%</div>
                    </div>
                  );
                })}
              </div>

              {/* Detailed breakdown per MPa */}
              {rows.map(r => {
                const pct = r.scopeM3 > 0 ? (r.pouredM3/r.scopeM3)*100 : 0;
                const remaining = Math.max(0, r.scopeM3 - r.pouredM3);
                // Group scope lines by this MPa
                const scopeLines = SCOPE.filter(s => s.mpa && parseMpaNum(s.mpa) === parseMpaNum(r.mpa) && s.item);
                return (
                  <div key={r.mpa} style={{background:C.card,border:`1px solid ${r.color}44`,borderRadius:14,padding:"20px 24px",marginBottom:20}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14,flexWrap:"wrap",gap:10}}>
                      <div style={{display:"flex",alignItems:"center",gap:12}}>
                        <div style={{width:14,height:14,borderRadius:99,background:r.color}}/>
                        <span style={{fontWeight:800,fontSize:18,color:r.color}}>{r.mpa}</span>
                        <Badge color={r.color}>{r.tickets.length} ticket{r.tickets.length!==1?"s":""}</Badge>
                      </div>
                      <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
                        <Badge color={C.accent}>{r.pouredM3.toFixed(2)} m³ poured</Badge>
                        <Badge color={C.muted}>{r.scopeM3.toFixed(2)} m³ scope</Badge>
                        <Badge color={remaining>0?C.yellow:C.green}>{remaining.toFixed(2)} m³ remaining</Badge>
                      </div>
                    </div>
                    <Bar pct={pct} color={r.color}/>
                    <div style={{color:C.muted,fontSize:12,marginTop:6,marginBottom:16}}>{pct.toFixed(1)}% complete</div>

                    {/* Areas that use this MPa */}
                    <div style={{marginBottom:14}}>
                      <div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:10}}>Scope Elements</div>
                      <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
                        {scopeLines.map((s,i) => {
                          const poured = pouredMap[`${s.area}|||${s.item}`] || 0;
                          const rem = Math.max(0, s.m3 - poured);
                          return (
                            <div key={i} style={{background:C.bg,borderRadius:8,padding:"8px 14px",fontSize:12,border:`1px solid ${C.border}`}}>
                              <span style={{fontWeight:700,color:C.text}}>{s.area} — {s.item}</span>
                              <span style={{color:C.muted,marginLeft:8}}>{s.m3} m³</span>
                              {poured > 0 && <span style={{color:C.green,marginLeft:6}}>✓ {poured.toFixed(1)} poured</span>}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Tickets for this MPa */}
                    {r.tickets.length > 0 && (
                      <div>
                        <div style={{color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:1,marginBottom:10}}>Tickets</div>
                        <div style={{overflowX:"auto"}}>
                          <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                            <thead>
                              <tr style={{color:C.muted}}>
                                {["Ticket #","Date","Area","Element","Volume (m³)","Supplier"].map(h=>(
                                  <th key={h} style={{padding:"6px 12px",borderBottom:`1px solid ${C.border}`,fontWeight:700,textAlign:"left",whiteSpace:"nowrap"}}>{h}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {r.tickets.map(t => (
                                <tr key={t.id} style={{borderBottom:`1px solid ${C.border}22`}}>
                                  <td style={{padding:"7px 12px",fontWeight:700,color:r.color}}>{t.ticket_number||"—"}</td>
                                  <td style={{padding:"7px 12px",color:C.sub}}>{t.date||"—"}</td>
                                  <td style={{padding:"7px 12px"}}>{t.area||"—"}</td>
                                  <td style={{padding:"7px 12px"}}>{t.item||"—"}</td>
                                  <td style={{padding:"7px 12px",fontFamily:"monospace",color:C.accent}}>{t.volume_m3?parseFloat(t.volume_m3).toFixed(2):"—"}</td>
                                  <td style={{padding:"7px 12px",color:C.sub}}>{t.supplier||"—"}</td>
                                </tr>
                              ))}
                              <tr style={{borderTop:`2px solid ${C.border}`,fontWeight:800}}>
                                <td colSpan={4} style={{padding:"8px 12px",color:C.muted}}>TOTAL</td>
                                <td style={{padding:"8px 12px",fontFamily:"monospace",color:C.accent}}>{r.pouredM3.toFixed(2)}</td>
                                <td/>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })()}

        {tab==="scope"&&(<div>
          <div style={{fontWeight:700,fontSize:18,marginBottom:20}}>Full Project Scope</div>
          <div style={{overflowX:"auto"}}>
            <table style={{width:"100%",borderCollapse:"collapse",fontSize:13}}>
              <thead><tr style={{color:C.muted,textAlign:"left"}}>{["Area","Element","Spec MPa","Scope (m³)","Poured (m³)","Remaining (m³)","Overage (m³)","% Done"].map(h=><th key={h} style={{padding:"8px 14px",borderBottom:`1px solid ${C.border}`,fontWeight:700,whiteSpace:"nowrap"}}>{h}</th>)}</tr></thead>
              <tbody>{SCOPE.map((r,i)=>{ const poured=pouredMap[`${r.area}|||${r.item}`]||0; const rem=Math.max(0,r.m3-poured); const over=Math.max(0,poured-r.m3); const p=r.m3>0?(poured/r.m3)*100:0; return(<tr key={i} style={{borderBottom:`1px solid ${C.border}22`,background:over>0.01?C.red+"12":i%2===0?"transparent":C.card+"88"}}>
                <td style={{padding:"9px 14px",color:C.sub}}>{r.area}</td>
                <td style={{padding:"9px 14px"}}>{r.item}</td>
                <td style={{padding:"9px 14px"}}>{r.mpa?<MpaBadge mpa={r.mpa}/>:"—"}</td>
                <td style={{padding:"9px 14px",fontFamily:"monospace"}}>{r.m3.toFixed(1)}</td>
                <td style={{padding:"9px 14px",fontFamily:"monospace",color:poured>0?C.green:C.muted}}>{poured>0?poured.toFixed(2):"—"}</td>
                <td style={{padding:"9px 14px",fontFamily:"monospace",color:rem>0?C.yellow:C.green}}>{rem>0?rem.toFixed(2):"✓"}</td>
                <td style={{padding:"9px 14px",fontFamily:"monospace",color:over>0?C.red:C.muted}}>{over>0?over.toFixed(2):"—"}</td>
                <td style={{padding:"9px 14px"}}>{poured>0?<Badge color={over>0?C.red:p>=100?C.green:C.accent}>{fmt(p,0)}%</Badge>:<span style={{color:C.muted}}>—</span>}</td>
              </tr>); })}</tbody>
              <tfoot><tr style={{borderTop:`2px solid ${C.border}`,fontWeight:800}}>
                <td colSpan={3} style={{padding:"11px 14px"}}>TOTAL</td>
                <td style={{padding:"11px 14px",fontFamily:"monospace"}}>{fmt(TOTAL_SCOPE_M3,1)}</td>
                <td style={{padding:"11px 14px",fontFamily:"monospace",color:C.green}}>{totalPoured>0?fmt(totalPoured):"—"}</td>
                <td style={{padding:"11px 14px",fontFamily:"monospace",color:C.yellow}}>{fmt(remaining)}</td>
                <td style={{padding:"11px 14px",fontFamily:"monospace",color:totalOverage>0?C.red:C.muted}}>{totalOverage>0?fmt(totalOverage):"—"}</td>
                <td style={{padding:"11px 14px"}}><Badge color={totalOverage>0?C.red:pct>=100?C.green:C.accent}>{fmt(pct,1)}%</Badge></td>
              </tr></tfoot>
            </table>
          </div>
        </div>)}
      </div>

      {manualOpen&&(
        <div style={{position:"fixed",inset:0,background:"#000b",zIndex:100,display:"flex",alignItems:"center",justifyContent:"center"}} onClick={e=>e.target===e.currentTarget&&setManualOpen(false)}>
          <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:30,width:"92%",maxWidth:500,maxHeight:"90vh",overflowY:"auto"}}>
            <div style={{fontWeight:800,fontSize:18,marginBottom:20}}>✏️ Add Ticket Manually</div>
            {INPUT("date","Date","date")}{INPUT("ticket_number","Ticket / Docket #")}{INPUT("supplier","Supplier")}
            <div style={{marginBottom:12}}><label style={{display:"block",color:C.muted,fontSize:10,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:4}}>Ticket Use</label><select value={manual.ticket_use||"structural"} onChange={e=>setManual(m=>({...m,ticket_use:e.target.value,...(e.target.value!=="structural"?{area:"",item:""}:{})}))} style={{width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:8,padding:"9px 12px",color:C.text,fontSize:14,boxSizing:"border-box"}}>{TICKET_USES.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}</select></div>
            {INPUT("mix_design","Mix Design / Strength (e.g. 35 MPa)")}{INPUT("volume_m3","Volume (m³)","number")}{INPUT("volume_yd3","Volume (yd³)","number")}
            {isStructuralTicket(manual)&&<>{INPUT("area","Area","text",AREAS)}{INPUT("item","Element Type","text",ITEMS)}</>}{INPUT("invoice_number","Invoice #")}{INPUT("notes","Notes")}
            {!isStructuralTicket(manual)&&<div style={{background:C.teal+"12",border:`1px solid ${C.teal}55`,borderRadius:8,padding:"10px 14px",marginBottom:12,fontSize:13,color:"#99f6e4"}}>This material will stay in the ticket log and invoice reconciliation, but it will not change structural poured or remaining quantities.</div>}
            {manual.area&&manual.item&&manual.mix_design&&(()=>{ const preview=checkMpaMismatch({area:manual.area,item:manual.item,mix_design:manual.mix_design}); const spec=MPA_SPEC[`${manual.area}|||${manual.item}`]; if(preview) return(<div style={{background:"#450a0a",border:`1px solid ${C.red}`,borderRadius:8,padding:"10px 14px",marginBottom:12,fontSize:13,color:"#fca5a5"}}>⚠ MPa mismatch — you entered <b>{preview.ticketMpa}</b> but this element requires <b>{preview.specMpa}</b></div>); if(spec&&parseMpaNum(manual.mix_design)) return(<div style={{background:"#052e16",border:`1px solid ${C.green}44`,borderRadius:8,padding:"10px 14px",marginBottom:12,fontSize:13,color:"#86efac"}}>✓ Ticket strength meets or exceeds spec ({spec}). Verify exposure class against the approved mix.</div>); return null; })()}
            <div style={{display:"flex",gap:10,marginTop:18}}><button onClick={addManual} style={{background:C.accent,color:"#fff",border:"none",borderRadius:9,padding:"11px 0",fontWeight:800,cursor:"pointer",flex:1}}>Add Ticket</button><button onClick={()=>setManualOpen(false)} style={{background:C.bg,color:C.muted,border:`1px solid ${C.border}`,borderRadius:9,padding:"11px 18px",fontWeight:700,cursor:"pointer"}}>Cancel</button></div>
          </div>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// TIME & MATERIALS MODULE
// ═══════════════════════════════════════════════════════════════════════════════
const TM_STAGES = ["Open","Work ongoing","Awaiting signed sheets","Awaiting pricing","Cost support complete","RCO submitted","Included in change order","Billed on progress invoice","Closed"];
const TM_DOC_TYPES = ["Auto-detect","Signed field sheet","Priced daily breakdown","Written direction","Summary of extra work","RCO","Change order","Progress invoice","Receipt / backup","Other"];
const emptyTM = () => ({
  project:"Fortuna", trade:"", title:"", location:"", description:"", stage:"Open",
  direction_ref:"", rco_number:"", change_order_number:"", notes:"", timesheets:[], invoices:[], documents:[]
});
const money = n => `$${(parseFloat(n)||0).toLocaleString("en-CA",{minimumFractionDigits:2,maximumFractionDigits:2})}`;
const tmSupported = item => (item.timesheets||[]).reduce((s,t)=>s+(parseFloat(t.total)||0),0);
const tmInvoiced = item => (item.invoices||[]).reduce((s,t)=>s+(parseFloat(t.amount)||0),0);
function tmFlags(item){
  const flags=[];
  const sheets=item.timesheets||[], docs=item.documents||[], invoices=item.invoices||[];
  const signedSheets=sheets.filter(t=>t.signed);
  sheets.forEach(t=>{
    if(!t.sheet_number) flags.push(`${t.date||"Timesheet"}: sheet number missing`);
    if(t.sheet_number&&t.priced_sheet_number&&String(t.sheet_number).trim()!==String(t.priced_sheet_number).trim()) flags.push(`${t.date||"Timesheet"}: field sheet #${t.sheet_number} does not match priced sheet #${t.priced_sheet_number}`);
    if(!t.description) flags.push(`${t.sheet_number||t.date||"Timesheet"}: work description missing`);
    if(!t.signed) flags.push(`${t.sheet_number||t.date||"Timesheet"}: signed field sheet missing`);
    const calc=(parseFloat(t.labour)||0)+(parseFloat(t.equipment)||0)+(parseFloat(t.material)||0)+(parseFloat(t.subcontractor)||0)+(parseFloat(t.markup)||0);
    if(t.total!==""&&Math.abs(calc-(parseFloat(t.total)||0))>.02) flags.push(`${t.sheet_number||t.date||"Timesheet"}: total differs from entered breakdown by ${money(Math.abs(calc-(parseFloat(t.total)||0)))}`);
  });
  const numbers=sheets.map(t=>String(t.sheet_number||"").trim()).filter(Boolean);
  const duplicates=numbers.filter((n,i)=>numbers.indexOf(n)!==i);
  if(duplicates.length) flags.push(`Duplicate timesheet number: ${[...new Set(duplicates)].join(", ")}`);
  const invoiceNumbers=invoices.map(v=>String(v.invoice_number||"").trim()).filter(Boolean);
  const duplicateInvoices=invoiceNumbers.filter((n,i)=>invoiceNumbers.indexOf(n)!==i);
  if(duplicateInvoices.length) flags.push(`Duplicate progress invoice reference: ${[...new Set(duplicateInvoices)].join(", ")}`);
  const supported=tmSupported(item), invoiced=tmInvoiced(item);
  if(supported>5000&&!item.direction_ref&&!docs.some(d=>d.type==="Written direction")) flags.push("T&M exceeds $5,000 with no written direction attached or referenced");
  if(invoices.length&&Math.abs(invoiced-supported)>.02) flags.push(`Progress billing amount differs from supported T&M by ${money(Math.abs(invoiced-supported))}`);
  if(invoices.length&&!signedSheets.length) flags.push("Progress billing is linked but no signed field sheets are recorded");
  if(item.rco_number&&!docs.some(d=>d.type==="RCO")) flags.push(`RCO ${item.rco_number} referenced but document not attached`);
  if(item.change_order_number&&!docs.some(d=>d.type==="Change order")) flags.push(`CO ${item.change_order_number} referenced but document not attached`);
  if(item.stage==="Included in change order"&&!item.change_order_number&&!docs.some(d=>d.type==="Change order")) flags.push("Stage says Included in change order but no CO number or document is linked");
  if(item.stage==="Billed on progress invoice"&&!invoices.length) flags.push("Stage says Billed on progress invoice but no billing reference is linked");
  return flags;
}

function exportSheet(rows,headers,widths){
  const ws=XLSX.utils.json_to_sheet(rows,{header:headers});
  ws["!autofilter"]={ref:ws["!ref"]||`A1:${XLSX.utils.encode_col(headers.length-1)}1`};
  ws["!cols"]=widths.map(w=>({wch:w}));
  ws["!freeze"]={xSplit:0,ySplit:1,topLeftCell:"A2",activePane:"bottomLeft",state:"frozen"};
  return ws;
}

function TMModule({onBack}){
  const [items,setItems]=useState([]), [labourEntries,setLabourEntries]=useState([]), [submittedWeeks,setSubmittedWeeks]=useState([]);
  const [ready,setReady]=useState(false), [tab,setTab]=useState("dashboard"), [selected,setSelected]=useState(null);
  const [saveState,setSaveState]=useState("loading");
  const tmSaveVersion=useRef(0);
  const [newOpen,setNewOpen]=useState(false), [draft,setDraft]=useState(emptyTM());
  const [sheetDraft,setSheetDraft]=useState({date:"",sheet_number:"",description:"",labour:"",equipment:"",material:"",subcontractor:"",markup:"",total:"",signed:false,labour_entries:[],equipment_entries:[],material_entries:[]});
  const [invoiceDraft,setInvoiceDraft]=useState({invoice_number:"",date:"",amount:"",timesheet_refs:"",notes:""});
  const [docDraft,setDocDraft]=useState({type:"Auto-detect",reference:"",file:null});
  const [labourDraft,setLabourDraft]=useState({week_ending:"",date:"",labourer:"",regular_hours:"",overtime_hours:"",project:"Fortuna",task:"",location:"",tm_id:"",backcharge:false});
  const [toast,setToast]=useState(null), [loading,setLoading]=useState(false), [search,setSearch]=useState(""), [stageFilter,setStageFilter]=useState("All stages"), [labourSearch,setLabourSearch]=useState("");
  const [editingLabour,setEditingLabour]=useState(null);
  const [intakeOpen,setIntakeOpen]=useState(false), [intakeFile,setIntakeFile]=useState(null), [intakeReview,setIntakeReview]=useState(null), [intakeLoading,setIntakeLoading]=useState(false), [intakeNotice,setIntakeNotice]=useState("");
  const showToast=(m,type="ok")=>{setToast({m,type});setTimeout(()=>setToast(null),3200);};

  const cleanMatch=s=>String(s||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
  const sheetNumbers=t=>[t?.sheet_number,t?.priced_sheet_number,t?.field_sheet_number].map(x=>String(x||"").trim()).filter(Boolean);
  const findExistingMatch=(incomingSheets,contractor,description)=>{
    let best=null;
    for(const item of items){
      let score=0,reason="";
      const existingNumbers=(item.timesheets||[]).flatMap(sheetNumbers);
      const incomingNumbers=(incomingSheets||[]).flatMap(sheetNumbers);
      const matchedNumber=incomingNumbers.find(n=>existingNumbers.includes(n));
      if(matchedNumber){score+=100;reason=`sheet #${matchedNumber}`;}
      const tradeA=cleanMatch(item.trade),tradeB=cleanMatch(contractor);
      if(tradeA&&tradeB&&(tradeA.includes(tradeB)||tradeB.includes(tradeA))){score+=20;if(!reason)reason="same trade";}
      const dates=new Set((item.timesheets||[]).map(t=>t.date).filter(Boolean));
      if((incomingSheets||[]).some(t=>t.date&&dates.has(t.date)))score+=20;
      const words=new Set(cleanMatch(`${item.title} ${item.description}`).split(" ").filter(w=>w.length>3));
      const incomingWords=cleanMatch(description).split(" ").filter(w=>w.length>3);
      if(incomingWords.filter(w=>words.has(w)).length>=2)score+=15;
      if(!best||score>best.score)best={item,score,reason};
    }
    return best&&best.score>=70?best:null;
  };

  const mergeFieldRows=(original=[],priced=[],key)=>original.length?original.map(row=>{const match=priced.find(p=>cleanMatch(p[key])===cleanMatch(row[key]));return match?{...match,...row,rate:match.rate??row.rate,amount:match.amount??row.amount}:row}):priced;
  const mergeUploadedItem=(existing,incoming)=>{
    const mergedSheets=[...(existing.timesheets||[])];
    for(const added of incoming.timesheets||[]){
      const nums=sheetNumbers(added);
      const idx=mergedSheets.findIndex(old=>sheetNumbers(old).some(n=>nums.includes(n))||(old.date&&added.date&&old.date===added.date&&cleanMatch(old.description)===cleanMatch(added.description)));
      if(idx<0){mergedSheets.push(added);continue;}
      const old=mergedSheets[idx];
      mergedSheets[idx]={...old,
        date:old.date||added.date, sheet_number:old.sheet_number||added.sheet_number,
        priced_sheet_number:added.priced_sheet_number||old.priced_sheet_number,
        description:old.description||added.description, signed:old.signed||added.signed,
        labour:(+added.labour||0)||(+old.labour||0), equipment:(+added.equipment||0)||(+old.equipment||0),
        material:(+added.material||0)||(+old.material||0), subcontractor:(+added.subcontractor||0)||(+old.subcontractor||0),
        markup:(+added.markup||0)||(+old.markup||0), total:(+added.total||0)||(+old.total||0),
        labour_entries:mergeFieldRows(old.labour_entries,added.labour_entries,"name"),
        equipment_entries:mergeFieldRows(old.equipment_entries,added.equipment_entries,"machine_number"),
        material_entries:(old.material_entries||[]).length?old.material_entries:added.material_entries||[]
      };
    }
    const notes=[existing.notes,incoming.notes].filter(Boolean).filter((x,i,a)=>a.indexOf(x)===i).join("\n\n");
    return {...existing,timesheets:mergedSheets,documents:[...(existing.documents||[]),...(incoming.documents||[])],invoices:[...(existing.invoices||[]),...(incoming.invoices||[])],notes,
      direction_ref:existing.direction_ref||incoming.direction_ref,rco_number:existing.rco_number||incoming.rco_number,change_order_number:existing.change_order_number||incoming.change_order_number};
  };

  useEffect(()=>{let active=true;(async()=>{
    const saved=await storageGet("tm-data");if(!active)return;
    if(!saved || !Array.isArray(saved.items)){
      // A failed read must not initialize an empty register and overwrite existing data.
      setSaveState("load-error");return;
    }
    setItems(saved.items.filter(x=>x.id!=="TM-TEST-DEXTER"));
    setLabourEntries(Array.isArray(saved.labourEntries)?saved.labourEntries:[]);
    setSubmittedWeeks(Array.isArray(saved.submittedWeeks)?saved.submittedWeeks:[]);
    setReady(true);setSaveState("saved");
  })();return()=>{active=false}},[]);
  useEffect(()=>{
    if(!ready)return;
    const version=++tmSaveVersion.current;
    setSaveState("saving");
    // Persist promptly. A queued write also survives navigating away from the module.
    storageSet("tm-data",{items,labourEntries,submittedWeeks}).then(ok=>{
      if(version===tmSaveVersion.current)setSaveState(ok?"saved":"save-error");
    });
  },[items,labourEntries,submittedWeeks,ready]);
  useEffect(()=>{if(selected){const fresh=items.find(x=>x.id===selected.id);if(fresh)setSelected(fresh)}},[items]);

  const saveItem=updated=>setItems(prev=>prev.map(x=>x.id===updated.id?updated:x));
  const deleteItem=item=>{if(!window.confirm(`Delete ${item.id} · ${item.title}? This removes its timesheets, progress-billing references and document links.`))return;setItems(prev=>prev.filter(x=>x.id!==item.id));setLabourEntries(prev=>prev.map(e=>e.tm_id===item.id?{...e,tm_id:""}:e));setSelected(null);showToast(`${item.id} deleted`)};
  const createItem=()=>{if(!draft.trade||!draft.title){showToast("Enter the trade and T&M title.","err");return}const next=Math.max(0,...items.map(x=>parseInt(String(x.id||"").replace(/\D/g,""))||0))+1;const id=`TM-${String(next).padStart(3,"0")}`;setItems([{...draft,id,created_at:new Date().toISOString()},...items]);setDraft(emptyTM());setNewOpen(false);showToast(`${id} created ✓`)};
  const addSheet=()=>{if(!selected||!sheetDraft.date){showToast("Enter the work date.","err");return}const calc=(+sheetDraft.labour||0)+(+sheetDraft.equipment||0)+(+sheetDraft.material||0)+(+sheetDraft.subcontractor||0)+(+sheetDraft.markup||0);const total=sheetDraft.total===""?calc:+sheetDraft.total;saveItem({...selected,timesheets:[...(selected.timesheets||[]),{...sheetDraft,id:Date.now(),total}]});setSheetDraft({date:"",sheet_number:"",description:"",labour:"",equipment:"",material:"",subcontractor:"",markup:"",total:"",signed:false,labour_entries:[],equipment_entries:[],material_entries:[]});showToast("Timesheet added ✓")};
  const addInvoice=()=>{if(!selected||!invoiceDraft.invoice_number){showToast("Enter the progress invoice number.","err");return}saveItem({...selected,invoices:[...(selected.invoices||[]),{...invoiceDraft,id:Date.now()}]});setInvoiceDraft({invoice_number:"",date:"",amount:"",timesheet_refs:"",notes:""});showToast("Progress billing linked ✓")};
  async function extractTMDocument(file){
    const base64=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(",")[1]);r.onerror=reject;r.readAsDataURL(file)});
    const block=file.type==="application/pdf"?{type:"document",source:{type:"base64",media_type:"application/pdf",data:base64}}:{type:"image",source:{type:"base64",media_type:file.type||"image/jpeg",data:base64}};
    const prompt=`You are extracting construction Time & Materials documents for Southwest Construction Management. The upload may contain signed handwritten field slips, contractor-priced daily T&M breakdowns, a summary of extra work, an RCO, a change order, a regular progress invoice, receipts, or several of these in one PDF. Extract facts only; do not decide whether rates are commercially acceptable. Preserve every daily record separately and pair each priced breakdown with its corresponding signed field slip using date, description and sheet number. Read EVERY handwritten labour row and equipment row. Labour hours and equipment hours are operational quantities, not dollar amounts: never put hours into the labour or equipment cost fields. When a form has one Hours column, store it as regular_hours unless the form explicitly identifies overtime. A priced daily breakdown, summary, or RCO is cost support and is NOT an invoice. Populate invoice fields only when the document is clearly an actual progress invoice with an invoice number and billing date. Compare field-slip numbers with priced-sheet numbers when both are visible. Return ONLY one valid JSON object:
{"document_type":"Signed field sheet|Priced daily breakdown|Written direction|Summary of extra work|RCO|Change order|Progress invoice|Receipt / backup|Mixed package|Other","project":"","contractor":"","scope_title":"","location":"","description":"","direction_ref":"","rco_number":"","change_order_number":"","invoice_number":"","invoice_date":"YYYY-MM-DD or empty","invoice_amount_before_tax":number or null,"timesheets":[{"date":"YYYY-MM-DD or empty","field_sheet_number":"","priced_sheet_number":"","description":"","labour":number,"equipment":number,"material":number,"subcontractor":number,"markup":number,"total":number,"signed_by_southwest":true|false,"labour_entries":[{"name":"","classification":"","regular_hours":number,"overtime_hours":number,"rate":number|null,"amount":number|null}],"equipment_entries":[{"type":"","machine_number":"","hours":number,"rate":number|null,"amount":number|null}],"material_entries":[{"supplier":"","type":"","quantity":number,"unit":"","rate":number|null,"amount":number|null}]}],"notes":"brief extraction notes"}`;
    const res=await fetch("/api/claude",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({model:"claude-sonnet-4-6",max_tokens:5000,messages:[{role:"user",content:[block,{type:"text",text:prompt}]}]})});
    const data=await res.json().catch(()=>({}));
    if(!res.ok||data.error) throw new Error(data.error?.message||`Document reader failed (${res.status})`);
    const text=data.content?.map(x=>x.text||"").join("")||"";
    if(!text) throw new Error("The document reader returned no text.");
    return extractJSON(text);
  }
  async function readNewTMForm(){
    if(!intakeFile){showToast("Choose the trade's T&M form first.","err");return}
    setIntakeLoading(true);setIntakeNotice("");
    let extracted=null,url=null;
    try{
      const base64=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(",")[1]);r.onerror=reject;r.readAsDataURL(intakeFile)});
      const [readResult,uploadResult]=await Promise.all([
        extractTMDocument(intakeFile),
        fetch("/api/file-upload",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({base64,fileName:intakeFile.name,mimeType:intakeFile.type,folder:"tm"})}).then(r=>r.ok?r.json():{}).catch(()=>({}))
      ]);
      extracted=readResult;url=uploadResult.url||null;
    }catch(e){console.error(e);setIntakeNotice(`The form was stored, but the document reader could not extract it: ${e.message||"Unknown error"}`)}
    const x=extracted||{};
    const timesheets=(x.timesheets||[]).map((t,i)=>({id:Date.now()+i,date:t.date||"",sheet_number:t.field_sheet_number||"",priced_sheet_number:t.priced_sheet_number||"",description:t.description||x.description||"",labour:+t.labour||0,equipment:+t.equipment||0,material:+t.material||0,subcontractor:+t.subcontractor||0,markup:+t.markup||0,total:+t.total||0,signed:!!t.signed_by_southwest,labour_entries:(t.labour_entries||[]).map((r,j)=>({id:Date.now()+i*100+j,name:r.name||"",classification:r.classification||"",regular_hours:+r.regular_hours||0,overtime_hours:+r.overtime_hours||0,rate:r.rate??"",amount:r.amount??""})),equipment_entries:(t.equipment_entries||[]).map((r,j)=>({id:Date.now()+i*100+j+30,type:r.type||"",machine_number:r.machine_number||"",hours:+r.hours||0,rate:r.rate??"",amount:r.amount??""})),material_entries:(t.material_entries||[]).map((r,j)=>({id:Date.now()+i*100+j+60,supplier:r.supplier||"",type:r.type||"",quantity:+r.quantity||0,unit:r.unit||"",rate:r.rate??"",amount:r.amount??""}))}));
    const match=findExistingMatch(timesheets,x.contractor,x.scope_title||x.description);
    setIntakeReview({project:x.project||"Fortuna",trade:x.contractor||"",title:x.scope_title||x.description||"",location:x.location||"",description:x.description||"",stage:"Open",direction_ref:x.direction_ref||"",rco_number:x.rco_number||"",change_order_number:x.change_order_number||"",notes:x.notes||"",timesheets,invoices:x.invoice_number?[{id:Date.now()+999,invoice_number:x.invoice_number,date:x.invoice_date||"",amount:x.invoice_amount_before_tax||0,timesheet_refs:timesheets.map(t=>t.sheet_number).filter(Boolean).join(", "),notes:"Extracted from uploaded form — confirmed by user"}]:[],documents:[{id:Date.now()+1999,type:x.document_type||"Signed field sheet",reference:x.invoice_number||x.rco_number||x.change_order_number||timesheets[0]?.priced_sheet_number||timesheets[0]?.sheet_number||"",filename:intakeFile.name,file_url:url,added_at:new Date().toISOString(),extraction_notes:x.notes||""}],linked_item_id:match?.item.id||"",match_reason:match?.reason||""});
    setIntakeLoading(false);
  }
  function confirmNewTMForm(){
    if(!intakeReview?.trade||!intakeReview?.title){showToast("Confirm the trade and T&M scope before adding it.","err");return}
    if(intakeReview.linked_item_id){const existing=items.find(i=>i.id===intakeReview.linked_item_id);if(existing){const incoming={...intakeReview};delete incoming.linked_item_id;delete incoming.match_reason;const updated=mergeUploadedItem(existing,incoming);setItems(prev=>prev.map(i=>i.id===existing.id?updated:i));setSelected(updated);setIntakeOpen(false);setIntakeFile(null);setIntakeReview(null);setIntakeNotice("");showToast(`Pricing and document linked to ${existing.id} ✓`);return}}
    const next=Math.max(0,...items.map(x=>parseInt(String(x.id||"").replace(/\D/g,""))||0))+1,id=`TM-${String(next).padStart(3,"0")}`;
    const incoming={...intakeReview};delete incoming.linked_item_id;delete incoming.match_reason;setItems(prev=>[{...incoming,id,created_at:new Date().toISOString()},...prev]);setSelected(null);setIntakeOpen(false);setIntakeFile(null);setIntakeReview(null);setIntakeNotice("");showToast(`${id} added from uploaded form ✓`);
  }
  async function uploadTMDocument(){
    if(!selected||!docDraft.file){showToast("Choose a document to upload.","err");return}
    setLoading(true);let url=null,extracted=null;
    try{const base64=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(",")[1]);r.onerror=reject;r.readAsDataURL(docDraft.file)});const [uploadResult,extractResult]=await Promise.all([fetch("/api/file-upload",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({base64,fileName:docDraft.file.name,mimeType:docDraft.file.type,folder:"tm"})}).then(r=>r.json()).catch(()=>({})),extractTMDocument(docDraft.file).catch(e=>{console.error(e);return null})]);url=uploadResult.url||null;extracted=extractResult}catch(e){console.error(e)}
    const type=docDraft.type==="Auto-detect"?(extracted?.document_type||"Other"):docDraft.type;
    const extractedSheets=(extracted?.timesheets||[]).map((t,i)=>({id:Date.now()+i,source_type:"priced",date:t.date||"",sheet_number:t.field_sheet_number||"",priced_sheet_number:t.priced_sheet_number||t.field_sheet_number||"",description:t.description||"",labour:+t.labour||0,equipment:+t.equipment||0,material:+t.material||0,subcontractor:+t.subcontractor||0,markup:+t.markup||0,total:+t.total||0,signed:false,labour_entries:(t.labour_entries||[]).map((r,j)=>({...r,id:Date.now()+i*100+j})),equipment_entries:(t.equipment_entries||[]).map((r,j)=>({...r,id:Date.now()+i*100+j+30})),material_entries:(t.material_entries||[]).map((r,j)=>({...r,id:Date.now()+i*100+j+60}))}));
    const extractedInvoices=extracted?.invoice_number?[{id:Date.now()+999,invoice_number:extracted.invoice_number,date:extracted.invoice_date||"",amount:extracted.invoice_amount_before_tax||0,timesheet_refs:extractedSheets.map(t=>t.sheet_number).filter(Boolean).join(", "),notes:"AI-extracted; review against source"}]:[];
    const incomingRefs=extractedSheets.flatMap(sheetNumbers),isOldPriced=t=>t.source_type==="priced"||(+t.labour||0)+(+t.equipment||0)+(+t.material||0)+(+t.subcontractor||0)+(+t.markup||0)+(+t.total||0)>0||(!t.signed&&!!t.priced_sheet_number);
    const retained=(selected.timesheets||[]).filter(old=>!isOldPriced(old)||(!sheetNumbers(old).some(n=>incomingRefs.includes(n))&&!extractedSheets.some(s=>s.date&&old.date===s.date)));
    const document={id:Date.now(),type,reference:docDraft.reference||extracted?.invoice_number||extracted?.rco_number||extracted?.change_order_number||extractedSheets[0]?.priced_sheet_number||"",filename:docDraft.file.name,file_url:url,added_at:new Date().toISOString(),extraction_notes:extracted?.notes||""};
    const notes=[selected.notes,extracted?.notes].filter(Boolean).filter((x,i,a)=>a.indexOf(x)===i).join("\n\n");
    const updated={...selected,timesheets:[...retained,...extractedSheets],invoices:[...(selected.invoices||[]),...extractedInvoices],documents:[...(selected.documents||[]),document],notes,direction_ref:selected.direction_ref||extracted?.direction_ref||"",rco_number:selected.rco_number||extracted?.rco_number||"",change_order_number:selected.change_order_number||extracted?.change_order_number||""};
    saveItem(updated);setDocDraft({type:"Auto-detect",reference:"",file:null});setLoading(false);showToast(extracted?`Priced breakdown added to ${selected.id} for comparison ✓`:`Document stored in ${selected.id} — AI extraction needs manual review`,extracted?"ok":"err");
  }
  const addLabour=()=>{if(!labourDraft.labourer||!labourDraft.date){showToast("Enter the labourer and work date.","err");return}setLabourEntries([{...labourDraft,id:Date.now()},...labourEntries]);setLabourDraft({...labourDraft,date:"",labourer:"",regular_hours:"",overtime_hours:"",task:"",location:"",tm_id:"",backcharge:false});showToast("Labour hours added ✓")};
  const exportTM=()=>{const wb=XLSX.utils.book_new();const register=items.map(i=>({"T&M #":i.id,Project:i.project,Trade:i.trade,Scope:i.title,Location:i.location,Stage:i.stage,"Written Direction":i.direction_ref,"RCO #":i.rco_number,"CO #":i.change_order_number,"Supported T&M":tmSupported(i),"Progress Billed":tmInvoiced(i),"Billing Variance":tmInvoiced(i)-tmSupported(i),Flags:tmFlags(i).join(" | ")}));const sheets=items.flatMap(i=>(i.timesheets||[]).map(t=>({"T&M #":i.id,Project:i.project,Trade:i.trade,Date:t.date,"Field Sheet #":t.sheet_number,"Priced Sheet #":t.priced_sheet_number,Description:t.description,"Field Labour Hours":(t.labour_entries||[]).reduce((s,r)=>s+(+r.regular_hours||0)+(+r.overtime_hours||0),0),"Field Equipment Hours":(t.equipment_entries||[]).reduce((s,r)=>s+(+r.hours||0),0),Labour:+t.labour||0,Equipment:+t.equipment||0,Materials:+t.material||0,Subcontractors:+t.subcontractor||0,Markup:+t.markup||0,Total:+t.total||0,"Signed Sheet":t.signed?"Yes":"No"})));const fieldLabour=items.flatMap(i=>(i.timesheets||[]).flatMap(t=>(t.labour_entries||[]).map(r=>({"T&M #":i.id,Project:i.project,Trade:i.trade,Date:t.date,"Field Sheet #":t.sheet_number,Name:r.name,Classification:r.classification,"Regular Hours":+r.regular_hours||0,"Overtime Hours":+r.overtime_hours||0,"Total Hours":(+r.regular_hours||0)+(+r.overtime_hours||0),Rate:r.rate===""?"":+r.rate||0,Amount:r.amount===""?"":+r.amount||0}))));const fieldEquipment=items.flatMap(i=>(i.timesheets||[]).flatMap(t=>(t.equipment_entries||[]).map(r=>({"T&M #":i.id,Project:i.project,Trade:i.trade,Date:t.date,"Field Sheet #":t.sheet_number,Equipment:r.type,"Machine #":r.machine_number,Hours:+r.hours||0,Rate:r.rate===""?"":+r.rate||0,Amount:r.amount===""?"":+r.amount||0}))));const invoices=items.flatMap(i=>(i.invoices||[]).map(v=>({"T&M #":i.id,Trade:i.trade,"Progress Invoice #":v.invoice_number,Date:v.date,"T&M / Sheets Referenced":v.timesheet_refs,Amount:+v.amount||0,"Supported T&M":tmSupported(i),Variance:(+v.amount||0)-tmSupported(i),Notes:v.notes})));XLSX.utils.book_append_sheet(wb,exportSheet(register,["T&M #","Project","Trade","Scope","Location","Stage","Written Direction","RCO #","CO #","Supported T&M","Progress Billed","Billing Variance","Flags"],[12,18,22,32,20,24,24,12,12,16,16,14,48]),"T&M Register");XLSX.utils.book_append_sheet(wb,exportSheet(sheets,["T&M #","Project","Trade","Date","Field Sheet #","Priced Sheet #","Description","Field Labour Hours","Field Equipment Hours","Labour","Equipment","Materials","Subcontractors","Markup","Total","Signed Sheet"],[12,18,22,13,15,16,45,18,20,14,14,14,16,14,14,13]),"Priced T&M");XLSX.utils.book_append_sheet(wb,exportSheet(fieldLabour,["T&M #","Project","Trade","Date","Field Sheet #","Name","Classification","Regular Hours","Overtime Hours","Total Hours","Rate","Amount"],[12,18,22,13,15,22,20,14,15,13,12,14]),"Field Labour");XLSX.utils.book_append_sheet(wb,exportSheet(fieldEquipment,["T&M #","Project","Trade","Date","Field Sheet #","Equipment","Machine #","Hours","Rate","Amount"],[12,18,22,13,15,28,16,12,12,14]),"Field Equipment");XLSX.utils.book_append_sheet(wb,exportSheet(invoices,["T&M #","Trade","Progress Invoice #","Date","T&M / Sheets Referenced","Amount","Supported T&M","Variance","Notes"],[12,22,18,13,30,16,16,14,40]),"Progress Billing");XLSX.writeFile(wb,`Southwest_TM_Register_${new Date().toISOString().slice(0,10)}.xlsx`)};
  const exportLabour=()=>{const rows=visibleLabour.map(e=>({"Week Ending":e.week_ending,Date:e.date,Labourer:e.labourer,"Regular Hours":+e.regular_hours||0,"Overtime Hours":+e.overtime_hours||0,"Total Hours":(+e.regular_hours||0)+(+e.overtime_hours||0),Project:e.project,Task:e.task,Location:e.location,"Related T&M":e.tm_id,"Potential Back-charge":e.backcharge?"Yes":"No"}));const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,exportSheet(rows,["Week Ending","Date","Labourer","Regular Hours","Overtime Hours","Total Hours","Project","Task","Location","Related T&M","Potential Back-charge"],[14,14,22,15,16,14,18,38,22,16,20]),"Labour Hours");XLSX.writeFile(wb,`Southwest_Labour_Hours_${currentWeek||"All"}.xlsx`)};

  const allFlags=items.flatMap(i=>tmFlags(i).map(f=>({id:i.id,trade:i.trade,title:i.title,flag:f})));
  const invoiceOwners={};items.forEach(i=>(i.invoices||[]).forEach(v=>{const n=String(v.invoice_number||"").trim();if(n)(invoiceOwners[n]??=[]).push(i.id)}));Object.entries(invoiceOwners).filter(([,owners])=>new Set(owners).size>1).forEach(([n,owners])=>allFlags.push({id:[...new Set(owners)].join(" / "),trade:"Multiple T&M items",title:"Possible duplicate billing",flag:`Progress invoice ${n} is linked to more than one T&M item`}));
  const openItems=items.filter(i=>i.stage!=="Closed");
  const supported=items.reduce((s,i)=>s+tmSupported(i),0), invoiced=items.reduce((s,i)=>s+tmInvoiced(i),0);
  const weekOptions=[...new Set(labourEntries.map(e=>e.week_ending).filter(Boolean))].sort().reverse();
  const currentWeek=labourDraft.week_ending||weekOptions[0]||"";
  const weekly=labourEntries.filter(e=>!currentWeek||e.week_ending===currentWeek);
  const visibleLabour=weekly.filter(e=>[e.week_ending,e.date,e.labourer,e.project,e.task,e.location,e.tm_id,e.backcharge?"back-charge":""].join(" ").toLowerCase().includes(labourSearch.toLowerCase()));
  const labourSummary=Object.values(visibleLabour.reduce((a,e)=>{a[e.labourer]??={name:e.labourer,regular:0,ot:0};a[e.labourer].regular+=+e.regular_hours||0;a[e.labourer].ot+=+e.overtime_hours||0;return a},{}));
  const filtered=items.filter(i=>(stageFilter==="All stages"||i.stage===stageFilter)&&[i.id,i.trade,i.title,i.project,i.location,i.stage,i.direction_ref,i.rco_number,i.change_order_number,...(i.timesheets||[]).flatMap(t=>[t.sheet_number,t.priced_sheet_number,t.date,t.description]),...(i.invoices||[]).flatMap(v=>[v.invoice_number,v.date,v.timesheet_refs,v.notes])].join(" ").toLowerCase().includes(search.toLowerCase()));
  const field=(label,key,type="text",options=null)=><label style={{display:"block",marginBottom:12}}><span style={{display:"block",color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:.8,marginBottom:5}}>{label}</span>{options?<select value={draft[key]||""} onChange={e=>setDraft({...draft,[key]:e.target.value})} style={inputStyle}>{options.map(o=><option key={o}>{o}</option>)}</select>:<input type={type} value={draft[key]||""} onChange={e=>setDraft({...draft,[key]:e.target.value})} style={inputStyle}/>}</label>;

  return <div style={{minHeight:"100vh",background:C.bg,color:C.text,fontFamily:"'DM Sans','Segoe UI',sans-serif"}}>
    {toast&&<div style={{position:"fixed",top:20,right:20,zIndex:500,background:toast.type==="err"?"#450a0a":"#052e16",border:`1px solid ${toast.type==="err"?C.red:C.green}`,borderRadius:10,padding:"12px 18px",fontWeight:700}}>{toast.m}</div>}
    <header style={{height:64,borderBottom:`1px solid ${C.border}`,display:"flex",alignItems:"center",padding:"0 24px",gap:15,background:C.card}}><button onClick={onBack} style={ghostBtn}>← Modules</button><div style={{width:38,height:38,borderRadius:10,background:C.yellow+"22",display:"grid",placeItems:"center",fontSize:21}}>⏱️</div><div><div style={{fontWeight:800,fontSize:18}}>Time & Materials <span style={{fontSize:10,color:C.muted}}>v{APP_VERSION}</span></div><div style={{fontSize:11,color:C.muted}}>Tracking, document relationships and reconciliation</div></div><div role="status" style={{marginLeft:"auto",fontSize:12,fontWeight:700,color:saveState==="saved"?C.green:saveState==="saving"?C.yellow:C.red}}>{saveState==="saved"?"✓ Saved to database":saveState==="saving"?"Saving T&M…":saveState==="loading"?"Loading T&M…":"⚠ T&M database unavailable — changes cannot be saved"}</div></header>
    {saveState==="load-error"&&<div style={{padding:"14px 25px",background:"#450a0a",color:"#fecaca",fontWeight:700}}>T&M records could not be loaded. Check the Supabase tm_data table and API configuration. Do not upload or enter new T&M until this is fixed. <button onClick={()=>window.location.reload()} style={ghostBtn}>Retry</button></div>}
    {saveState==="save-error"&&<div style={{padding:"14px 25px",background:"#450a0a",color:"#fecaca",fontWeight:700}}>T&M changes were not saved to the database. Do not leave this page until the connection is fixed and the records are saved.</div>}
    <div style={{display:"flex",minHeight:"calc(100vh - 65px)"}}>
      <nav style={{width:210,borderRight:`1px solid ${C.border}`,padding:16,background:C.card}}>{[["dashboard","Dashboard"],["items","Trade T&M"],["labour","SW Labour Hours"]].map(([id,label])=><button key={id} onClick={()=>setTab(id)} style={{...navBtn,background:tab===id?C.yellow+"22":"transparent",color:tab===id?C.yellow:C.sub}}>{label}</button>)}</nav>
      <main style={{flex:1,padding:"28px 30px",minWidth:0}}>
        {tab==="dashboard"&&<><div style={{display:"flex",justifyContent:"space-between",gap:15,alignItems:"center",marginBottom:18,flexWrap:"wrap"}}><div><h1 style={{margin:0,fontSize:25}}>T&M overview</h1><div style={{color:C.muted,fontSize:13,marginTop:5}}>Upload the trade's form, review what was read, then confirm it into the register.</div></div><div style={{display:"flex",gap:9,flexWrap:"wrap"}}><button onClick={exportTM} style={ghostBtn}>⬇ Export Register</button><button disabled={!ready} onClick={()=>setNewOpen(true)} style={ghostBtn}>Manual Entry</button><button disabled={!ready} onClick={()=>setIntakeOpen(true)} style={primaryBtn}>⬆ Upload T&M Form</button></div></div>
          <div style={{display:"flex",gap:10,marginBottom:22,flexWrap:"wrap"}}><input aria-label="Search T&M records" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search trade, scope, sheet, progress invoice, RCO, CO…" style={{...inputStyle,maxWidth:480}}/><select aria-label="Filter by T&M stage" value={stageFilter} onChange={e=>setStageFilter(e.target.value)} style={{...inputStyle,width:210}}><option>All stages</option>{TM_STAGES.map(s=><option key={s}>{s}</option>)}</select>{(search||stageFilter!=="All stages")&&<button onClick={()=>{setSearch("");setStageFilter("All stages")}} style={ghostBtn}>Clear</button>}</div>
          <div style={{display:"flex",gap:12,flexWrap:"wrap",marginBottom:25}}><Stat label="Open items" value={openItems.length} color={C.yellow}/><Stat label="Supported T&M" value={money(supported)} color={C.blue}/><Stat label="Progress billed" value={money(invoiced)} color={C.teal}/><Stat label="Open flags" value={allFlags.length} color={allFlags.length?C.red:C.green}/></div>
          <div style={{display:"grid",gridTemplateColumns:"minmax(0,1.4fr) minmax(280px,.8fr)",gap:18}}><section style={panel}><div style={panelTitle}>Current T&M items <span style={{color:C.muted,fontSize:11,fontWeight:600}}>({filtered.length})</span></div>{filtered.length?filtered.slice(0,20).map(i=><TMRow key={i.id} item={i} onOpen={()=>setSelected(i)}/>):<Empty text={items.length?"No T&M items match your search or stage filter.":"No T&M items yet. Create your first item when testing begins."}/>}</section><section style={panel}><div style={panelTitle}>Items needing attention</div>{allFlags.filter(f=>!search||[f.id,f.trade,f.title,f.flag].join(" ").toLowerCase().includes(search.toLowerCase())).length?allFlags.filter(f=>!search||[f.id,f.trade,f.title,f.flag].join(" ").toLowerCase().includes(search.toLowerCase())).slice(0,12).map((f,i)=><div key={i} style={{padding:"10px 0",borderBottom:`1px solid ${C.border}`,fontSize:12}}><div style={{color:C.red,fontWeight:700}}>{f.id} · {f.trade}</div><div style={{color:C.sub,marginTop:3}}>{f.flag}</div></div>):<div style={{color:C.green,padding:"18px 0"}}>✓ No matching reconciliation flags</div>}</section></div>
        </>}
        {tab==="items"&&<><div style={{display:"flex",justifyContent:"space-between",gap:12,flexWrap:"wrap",marginBottom:20}}><div><h1 style={{margin:0,fontSize:24}}>Trade T&M register</h1><div style={{color:C.muted,fontSize:12,marginTop:4}}>Priced T&M support, signed slips, RCOs and change orders organized by scope. Progress billing is optional and linked later.</div></div><div style={{display:"flex",gap:8}}><button disabled={!ready} onClick={()=>setNewOpen(true)} style={ghostBtn}>Manual Entry</button><button disabled={!ready} onClick={()=>setIntakeOpen(true)} style={primaryBtn}>⬆ Upload T&M Form</button></div></div><div style={{display:"flex",gap:10,marginBottom:15,flexWrap:"wrap"}}><input aria-label="Search Trade T&M" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search trade, scope, sheet, progress invoice, RCO, CO…" style={{...inputStyle,maxWidth:480}}/><select aria-label="Filter Trade T&M by stage" value={stageFilter} onChange={e=>setStageFilter(e.target.value)} style={{...inputStyle,width:210}}><option>All stages</option>{TM_STAGES.map(s=><option key={s}>{s}</option>)}</select>{(search||stageFilter!=="All stages")&&<button onClick={()=>{setSearch("");setStageFilter("All stages")}} style={ghostBtn}>Clear</button>}</div><section style={panel}><div style={{color:C.muted,fontSize:11,marginBottom:7}}>{filtered.length} item{filtered.length===1?"":"s"}</div>{filtered.length?filtered.map(i=><TMRow key={i.id} item={i} onOpen={()=>setSelected(i)}/>):<Empty text={(search||stageFilter!=="All stages")?"No matching T&M items.":"No T&M items yet. Upload a trade form to begin."}/>}</section></>}
        {tab==="labour"&&<><div style={{display:"flex",justifyContent:"space-between",gap:12,alignItems:"center",flexWrap:"wrap"}}><div><h1 style={{margin:0,fontSize:24}}>Southwest labour hours</h1><div style={{color:C.muted,fontSize:12,marginTop:4}}>Weekly union labourer hours only — no payroll calculations.</div></div><button onClick={exportLabour} style={ghostBtn}>⬇ Export Labour Hours</button></div><div style={{display:"grid",gridTemplateColumns:"minmax(320px,.8fr) minmax(0,1.3fr)",gap:18,marginTop:20}}><section style={panel}><div style={panelTitle}>Add hours</div><LabourForm draft={labourDraft} setDraft={setLabourDraft} items={items} onAdd={addLabour}/></section><section style={panel}><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,flexWrap:"wrap"}}><div style={panelTitle}>Weekly summary</div><div style={{display:"flex",gap:8,flexWrap:"wrap"}}><input aria-label="Search labour hours" value={labourSearch} onChange={e=>setLabourSearch(e.target.value)} placeholder="Search labourer, task, location, T&M…" style={{...inputStyle,width:300}}/><select aria-label="Filter labour hours by week" value={currentWeek} onChange={e=>setLabourDraft({...labourDraft,week_ending:e.target.value})} style={{...inputStyle,width:170}}><option value="">All entries</option>{weekOptions.map(w=><option key={w}>{w}</option>)}</select>{labourSearch&&<button onClick={()=>setLabourSearch("")} style={ghostBtn}>Clear</button>}</div></div><table style={tableStyle}><thead><tr>{["Labourer","Regular","Overtime","Total"].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{labourSummary.map(r=><tr key={r.name}><td style={tdStyle}>{r.name}</td><td style={tdNum}>{r.regular}</td><td style={tdNum}>{r.ot}</td><td style={{...tdNum,fontWeight:800,color:C.yellow}}>{r.regular+r.ot}</td></tr>)}</tbody></table>{!labourSummary.length&&<div style={{color:C.muted,padding:"25px 0"}}>{labourSearch?"No labour hours match your search.":"No labour hours entered for this week."}</div>}</section></div><section style={{...panel,marginTop:18}}><div style={panelTitle}>Hour entries <span style={{color:C.muted,fontSize:11,fontWeight:600}}>({visibleLabour.length})</span></div>{visibleLabour.length?visibleLabour.map(e=><div key={e.id} style={{display:"grid",gridTemplateColumns:"110px 1fr 90px 90px 1.4fr 145px",gap:10,padding:"9px 0",borderBottom:`1px solid ${C.border}`,fontSize:12}}><span>{e.date}</span><b>{e.labourer}</b><span>{e.regular_hours||0} reg</span><span>{e.overtime_hours||0} OT</span><span style={{color:C.sub}}>{e.task||"—"}{e.tm_id?` · ${e.tm_id}`:""}</span><span style={{display:"flex",gap:5}}><button onClick={()=>setEditingLabour({...e})} style={miniEdit}>Edit</button><button onClick={()=>{if(window.confirm(`Delete hours for ${e.labourer} on ${e.date}?`))setLabourEntries(labourEntries.filter(x=>x.id!==e.id))}} style={miniDanger}>Delete</button></span></div>):<div style={{color:C.muted,padding:"24px 0"}}>{labourSearch?"No hour entries match your search.":"No hour entries yet."}</div>}</section></>}
      </main>
    </div>
    {intakeOpen&&<Modal title={intakeReview?"Review Uploaded T&M":"Upload Trade T&M Form"} onClose={()=>{setIntakeOpen(false);setIntakeReview(null);setIntakeFile(null);setIntakeNotice("")}} wide={!!intakeReview}>{!intakeReview?<><div style={{background:C.yellow+"12",border:`1px solid ${C.yellow}44`,borderRadius:12,padding:"16px 18px",marginBottom:18,color:C.sub,fontSize:13,lineHeight:1.6}}><b style={{color:C.yellow}}>How it works:</b> upload a PDF, scan or photo from the trade. The app reads the details and automatically links priced backup to an existing signed field sheet when the numbers match.</div><label style={{...formLabel,border:`2px dashed ${C.border}`,borderRadius:12,padding:"30px 20px",textAlign:"center",cursor:"pointer",color:C.sub}}><div style={{fontSize:30,marginBottom:9}}>📄</div><div style={{fontSize:14,color:C.text,textTransform:"none",letterSpacing:0}}>{intakeFile?intakeFile.name:"Choose a PDF or image"}</div><input type="file" accept="image/*,application/pdf" onChange={e=>setIntakeFile(e.target.files?.[0]||null)} style={{marginTop:14,color:C.sub}}/></label><div style={modalActions}><button onClick={readNewTMForm} disabled={!intakeFile||intakeLoading} style={{...primaryBtn,opacity:!intakeFile||intakeLoading?.6:1}}>{intakeLoading?"Reading Form…":"Read Form & Review"}</button><button onClick={()=>setIntakeOpen(false)} style={ghostBtn}>Cancel</button></div></>:<TMIntakeReview draft={intakeReview} setDraft={setIntakeReview} items={items} notice={intakeNotice} onBack={()=>setIntakeReview(null)} onConfirm={confirmNewTMForm}/>}</Modal>}
    {newOpen&&<Modal title="Manual T&M Entry" onClose={()=>setNewOpen(false)}><div style={{color:C.muted,fontSize:12,marginBottom:16}}>Use this only when there is no form to upload or the form cannot be read.</div>{field("Project","project")}{field("Trade / contractor","trade")}{field("T&M title / scope","title")}{field("Location","location")}{field("Stage","stage","text",TM_STAGES)}{field("Written direction reference","direction_ref")}{field("RCO number","rco_number")}{field("Change order number","change_order_number")}<label style={formLabel}>Description<textarea value={draft.description} onChange={e=>setDraft({...draft,description:e.target.value})} style={{...inputStyle,minHeight:80,resize:"vertical"}}/></label><div style={modalActions}><button onClick={createItem} style={primaryBtn}>Create T&M Item</button><button onClick={()=>setNewOpen(false)} style={ghostBtn}>Cancel</button></div></Modal>}
    {editingLabour&&<Modal title="Edit Labour Hours" onClose={()=>setEditingLabour(null)}><LabourForm draft={editingLabour} setDraft={setEditingLabour} items={items} submitLabel="Save Changes" onAdd={()=>{setLabourEntries(prev=>prev.map(e=>e.id===editingLabour.id?editingLabour:e));setEditingLabour(null);showToast("Labour entry updated ✓")}}/></Modal>}
    {selected&&<TMDetail item={selected} onClose={()=>setSelected(null)} onSave={saveItem} onDelete={deleteItem} sheetDraft={sheetDraft} setSheetDraft={setSheetDraft} onAddSheet={addSheet} invoiceDraft={invoiceDraft} setInvoiceDraft={setInvoiceDraft} onAddInvoice={addInvoice} docDraft={docDraft} setDocDraft={setDocDraft} onUpload={uploadTMDocument} loading={loading}/>} 
  </div>
}

const inputStyle={width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:8,padding:"9px 11px",color:C.text,fontSize:13,boxSizing:"border-box"};
const primaryBtn={background:C.yellow,color:"#1c1600",border:"none",borderRadius:8,padding:"10px 16px",fontWeight:800,cursor:"pointer"};
const ghostBtn={background:"transparent",color:C.sub,border:`1px solid ${C.border}`,borderRadius:8,padding:"8px 12px",fontWeight:700,cursor:"pointer"};
const navBtn={display:"block",width:"100%",border:"none",borderRadius:8,padding:"11px 12px",textAlign:"left",fontWeight:750,cursor:"pointer",marginBottom:6};
const panel={background:C.card,border:`1px solid ${C.border}`,borderRadius:14,padding:"18px 20px"};
const panelTitle={fontWeight:800,fontSize:15,marginBottom:12};
const tableStyle={width:"100%",borderCollapse:"collapse",fontSize:12};
const thStyle={textAlign:"left",color:C.muted,padding:"8px 7px",borderBottom:`1px solid ${C.border}`,fontSize:10,textTransform:"uppercase"};
const tdStyle={padding:"9px 7px",borderBottom:`1px solid ${C.border}88`};
const tdNum={...tdStyle,textAlign:"right",fontFamily:"monospace"};
const formLabel={display:"block",color:C.muted,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:.7,marginBottom:12};
const modalActions={display:"flex",gap:10,justifyContent:"flex-end",marginTop:18};
const miniDanger={background:C.red+"18",color:C.red,border:`1px solid ${C.red}44`,borderRadius:6,padding:"4px 8px",cursor:"pointer",fontSize:10,fontWeight:700};
const miniEdit={background:C.blue+"18",color:C.blue,border:`1px solid ${C.blue}44`,borderRadius:6,padding:"4px 8px",cursor:"pointer",fontSize:10,fontWeight:700};

function FieldRecords({sheet,onChange,editable=false}){
  const labour=sheet.labour_entries||[], equipment=sheet.equipment_entries||[];
  const update=(group,id,key,value)=>onChange?.({...sheet,[group]:(sheet[group]||[]).map(r=>r.id===id?{...r,[key]:value}:r)});
  const remove=(group,id)=>onChange?.({...sheet,[group]:(sheet[group]||[]).filter(r=>r.id!==id)});
  const addLabour=()=>onChange?.({...sheet,labour_entries:[...labour,{id:Date.now()+Math.random(),name:"",classification:"",regular_hours:"",overtime_hours:"",rate:"",amount:""}]});
  const addEquipment=()=>onChange?.({...sheet,equipment_entries:[...equipment,{id:Date.now()+Math.random(),type:"",machine_number:"",hours:"",rate:"",amount:""}]});
  const cell=(group,row,key,type="text",width=110)=>editable?<input type={type} value={row[key]??""} onChange={e=>update(group,row.id,key,e.target.value)} style={{...inputStyle,minWidth:width,padding:"7px 8px"}}/>:(row[key]!==""&&row[key]!=null?row[key]:"—");
  if(!editable&&!labour.length&&!equipment.length)return <div style={{color:C.muted,fontSize:11}}>No field labour or equipment hours recorded.</div>;
  return <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(360px,1fr))",gap:12}}>
    <div><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}><b style={{fontSize:12}}>Field labour hours</b>{editable&&<button onClick={addLabour} style={miniEdit}>+ Labour Row</button>}</div><div style={{overflowX:"auto"}}><table style={tableStyle}><thead><tr>{["Name","Classification","Regular","OT",...(editable?[""]:[])].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{labour.map(r=><tr key={r.id}><td style={tdStyle}>{cell("labour_entries",r,"name","text",135)}</td><td style={tdStyle}>{cell("labour_entries",r,"classification","text",120)}</td><td style={tdStyle}>{cell("labour_entries",r,"regular_hours","number",75)}</td><td style={tdStyle}>{cell("labour_entries",r,"overtime_hours","number",65)}</td>{editable&&<td style={tdStyle}><button onClick={()=>remove("labour_entries",r.id)} style={miniDanger}>×</button></td>}</tr>)}</tbody></table></div>{!labour.length&&<div style={{color:C.muted,fontSize:11,padding:"8px 0"}}>No labour rows found.</div>}</div>
    <div><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}><b style={{fontSize:12}}>Field equipment hours</b>{editable&&<button onClick={addEquipment} style={miniEdit}>+ Equipment Row</button>}</div><div style={{overflowX:"auto"}}><table style={tableStyle}><thead><tr>{["Equipment","Machine #","Hours",...(editable?[""]:[])].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{equipment.map(r=><tr key={r.id}><td style={tdStyle}>{cell("equipment_entries",r,"type","text",150)}</td><td style={tdStyle}>{cell("equipment_entries",r,"machine_number","text",100)}</td><td style={tdStyle}>{cell("equipment_entries",r,"hours","number",75)}</td>{editable&&<td style={tdStyle}><button onClick={()=>remove("equipment_entries",r.id)} style={miniDanger}>×</button></td>}</tr>)}</tbody></table></div>{!equipment.length&&<div style={{color:C.muted,fontSize:11,padding:"8px 0"}}>No equipment rows found.</div>}</div>
  </div>;
}

function Empty({text,action,onAction}){return <div style={{padding:"34px 10px",textAlign:"center",color:C.muted}}><div>{text}</div>{action&&<button onClick={onAction} style={{...ghostBtn,marginTop:12,color:C.yellow}}>{action}</button>}</div>}
function TMRow({item,onOpen}){const flags=tmFlags(item);return <button onClick={onOpen} style={{width:"100%",display:"grid",gridTemplateColumns:"90px minmax(180px,1.4fr) minmax(130px,.8fr) 130px 120px 95px",gap:10,alignItems:"center",textAlign:"left",background:"transparent",color:C.text,border:"none",borderBottom:`1px solid ${C.border}`,padding:"13px 5px",cursor:"pointer"}}><b style={{color:C.yellow}}>{item.id}</b><span><b>{item.title}</b><small style={{display:"block",color:C.muted,marginTop:3}}>{item.project} · {item.location||"No location"}</small></span><span>{item.trade}</span><span>{money(tmSupported(item))}</span><Badge color={item.stage==="Closed"?C.green:C.blue}>{item.stage}</Badge><span style={{color:flags.length?C.red:C.green,fontWeight:700,fontSize:12}}>{flags.length?`⚠ ${flags.length} flag${flags.length>1?"s":""}`:"✓ Matched"}</span></button>}
function Modal({title,onClose,children,wide=false}){return <div style={{position:"fixed",inset:0,background:"#000b",zIndex:400,display:"flex",alignItems:"center",justifyContent:"center",padding:20}} onClick={e=>e.target===e.currentTarget&&onClose()}><div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,width:"100%",maxWidth:wide?1100:560,maxHeight:"92vh",overflowY:"auto",padding:24}}><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18}}><div style={{fontWeight:850,fontSize:19}}>{title}</div><button onClick={onClose} style={ghostBtn}>×</button></div>{children}</div></div>}
function LabourForm({draft,setDraft,items,onAdd,submitLabel="Add Hours"}){const f=(label,key,type="text")=><label style={formLabel}>{label}<input type={type} value={draft[key]||""} onChange={e=>setDraft({...draft,[key]:e.target.value})} style={inputStyle}/></label>;return <>{f("Week ending","week_ending","date")}{f("Work date","date","date")}{f("Labourer","labourer")}<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>{f("Regular hours","regular_hours","number")}{f("Overtime hours","overtime_hours","number")}</div>{f("Project","project")}{f("Task / description","task")}{f("Location","location")}<label style={formLabel}>Related T&M item<select value={draft.tm_id||""} onChange={e=>setDraft({...draft,tm_id:e.target.value})} style={inputStyle}><option value="">Not related to T&M</option>{items.map(i=><option key={i.id} value={i.id}>{i.id} · {i.title}</option>)}</select></label><label style={{display:"flex",gap:8,color:C.sub,fontSize:12,marginBottom:14}}><input type="checkbox" checked={draft.backcharge} onChange={e=>setDraft({...draft,backcharge:e.target.checked})}/>Potential back-charge</label><button onClick={onAdd} style={{...primaryBtn,width:"100%"}}>{submitLabel}</button></>}

function TMDetail({item,onClose,onSave,onDelete,sheetDraft,setSheetDraft,onAddSheet,invoiceDraft,setInvoiceDraft,onAddInvoice,docDraft,setDocDraft,onUpload,loading}){
  const [view,setView]=useState("summary"), [editingItem,setEditingItem]=useState(false), [itemDraft,setItemDraft]=useState({...item});
  const [editingSheet,setEditingSheet]=useState(null), [editingInvoice,setEditingInvoice]=useState(null), [editingDoc,setEditingDoc]=useState(null);
  const flags=tmFlags(item), supported=tmSupported(item), invoiced=tmInvoiced(item);
  const sf=(label,key,type="number")=><label style={formLabel}>{label}<input type={type} value={sheetDraft[key]||""} onChange={e=>setSheetDraft({...sheetDraft,[key]:e.target.value})} style={inputStyle}/></label>;
  const inf=(label,key,type="text")=><label style={formLabel}>{label}<input type={type} value={invoiceDraft[key]||""} onChange={e=>setInvoiceDraft({...invoiceDraft,[key]:e.target.value})} style={inputStyle}/></label>;
  return <Modal title={`${item.id} · ${item.title}`} onClose={onClose} wide><div style={{display:"flex",gap:7,flexWrap:"wrap",marginBottom:18}}>{[["summary","Summary"],["field","Field Sheet"],["priced","Priced Breakdown"],["compare","Hours Comparison"],["documents","Upload Pricing & Documents"],["invoices","Progress Billing"]].map(([v,label])=><button key={v} onClick={()=>{setView(v);if(v==="documents")setDocDraft({...docDraft,type:"Priced daily breakdown"})}} style={{...ghostBtn,color:view===v?C.yellow:C.sub,borderColor:view===v?C.yellow:C.border}}>{label}</button>)}</div>{view==="field"&&<TMFieldSheetView item={item}/>} {view==="priced"&&<TMPricedSheetView item={item}/>} {view==="compare"&&<TMHoursComparison item={item}/>} 
    {view==="summary"&&<><div style={{display:"flex",justifyContent:"flex-end",gap:8,marginBottom:10}}><button onClick={()=>{setItemDraft({...item});setEditingItem(!editingItem)}} style={miniEdit}>{editingItem?"Cancel Edit":"Edit T&M Item"}</button><button onClick={()=>onDelete(item)} style={miniDanger}>Delete T&M Item</button></div><div style={{display:"grid",gridTemplateColumns:"minmax(0,1.3fr) minmax(300px,.7fr)",gap:18}}><section style={panel}>{editingItem?<TMItemEditor draft={itemDraft} setDraft={setItemDraft} onSave={()=>{onSave(itemDraft);setEditingItem(false)}}/>:<><div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12}}>{[["Project",item.project],["Trade",item.trade],["Location",item.location||"—"],["Stage",item.stage],["Written direction",item.direction_ref||"—"],["RCO / CO",[item.rco_number&&`RCO ${item.rco_number}`,item.change_order_number&&`CO ${item.change_order_number}`].filter(Boolean).join(" · ")||"—"],["Description",item.description||"—"],["Notes",item.notes||"—"]].map(([a,b])=><div key={a}><small style={{color:C.muted,textTransform:"uppercase",fontWeight:700}}>{a}</small><div style={{marginTop:4}}>{b}</div></div>)}</div><div style={{marginTop:18}}><label style={formLabel}>Update stage<select value={item.stage} onChange={e=>onSave({...item,stage:e.target.value})} style={inputStyle}>{TM_STAGES.map(s=><option key={s}>{s}</option>)}</select></label></div></>}</section><section style={panel}><div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12}}><Stat label="Supported T&M" value={money(supported)} color={C.blue}/><Stat label="Progress billed" value={money(invoiced)} color={C.teal}/></div><div style={{color:C.muted,fontSize:11,marginTop:9}}>A progress invoice is optional and may be linked after the T&M is included in a change order.</div><div style={{marginTop:15,fontWeight:800}}>Reconciliation</div>{flags.length?flags.map((f,i)=><div key={i} style={{color:"#fca5a5",fontSize:12,padding:"8px 0",borderBottom:`1px solid ${C.border}`}}>⚠ {f}</div>):<div style={{color:C.green,marginTop:10}}>✓ No discrepancies found</div>}</section></div></>}
    {view==="timesheets"&&<><table style={tableStyle}><thead><tr>{["Date","Field sheet #","Priced sheet #","Labour cost","Equipment cost","Total","Signed",""].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{(item.timesheets||[]).map(t=><><tr key={`${t.id}-main`}><td style={tdStyle}>{t.date}</td><td style={{...tdStyle,color:t.priced_sheet_number&&t.priced_sheet_number!==t.sheet_number?C.red:C.text}}>{t.sheet_number||"—"}</td><td style={{...tdStyle,color:t.priced_sheet_number&&t.priced_sheet_number!==t.sheet_number?C.red:C.text}}>{t.priced_sheet_number||"—"}</td><td style={tdNum}>{money(t.labour)}</td><td style={tdNum}>{money(t.equipment)}</td><td style={{...tdNum,fontWeight:800}}>{money(t.total)}</td><td style={tdStyle}>{t.signed?"✓":"⚠"}</td><td style={tdStyle}><span style={{display:"flex",gap:4}}><button onClick={()=>setEditingSheet({...t})} style={miniEdit}>Edit</button><button onClick={()=>{if(window.confirm(`Delete timesheet ${t.sheet_number||t.date}?`))onSave({...item,timesheets:item.timesheets.filter(x=>x.id!==t.id)})}} style={miniDanger}>Delete</button></span></td></tr><tr key={`${t.id}-field`}><td colSpan={8} style={{padding:"10px 12px 18px",background:C.bg+"88",borderBottom:`1px solid ${C.border}`}}><FieldRecords sheet={t}/></td></tr></>)}</tbody></table><section style={{...panel,marginTop:18}}><div style={panelTitle}>Add field sheet / priced breakdown</div><div style={{display:"grid",gridTemplateColumns:"repeat(4,minmax(120px,1fr))",gap:10}}>{sf("Work date","date","date")}{sf("Field sheet #","sheet_number","text")}{sf("Priced sheet #","priced_sheet_number","text")}{sf("Labour cost","labour")}{sf("Equipment cost","equipment")}{sf("Materials cost","material")}{sf("Subcontractors","subcontractor")}{sf("Markup","markup")}{sf("Entered total (optional)","total")}</div>{sf("Work description","description","text")}<FieldRecords sheet={sheetDraft} editable onChange={setSheetDraft}/><label style={{display:"flex",gap:8,color:C.sub,fontSize:12,margin:"14px 0"}}><input type="checkbox" checked={sheetDraft.signed} onChange={e=>setSheetDraft({...sheetDraft,signed:e.target.checked})}/>Signed field sheet is present</label><button onClick={onAddSheet} style={primaryBtn}>Add Timesheet</button></section></>}
    {view==="documents"&&<><div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(250px,1fr))",gap:10}}>{(item.documents||[]).map(d=><div key={d.id} style={panel}><Badge color={C.yellow}>{d.type}</Badge><div style={{fontWeight:750,marginTop:9}}>{d.filename}</div><div style={{color:C.muted,fontSize:11,marginTop:4}}>{d.reference||"No reference"}</div>{d.file_url&&<a href={d.file_url} target="_blank" rel="noreferrer" style={{color:C.blue,fontSize:12,display:"inline-block",marginTop:9}}>Open document ↗</a>}<div style={{display:"flex",gap:5,justifyContent:"flex-end",marginTop:8}}><button onClick={()=>setEditingDoc({...d})} style={miniEdit}>Edit</button><button onClick={()=>{if(window.confirm(`Delete ${d.filename}?`))onSave({...item,documents:item.documents.filter(x=>x.id!==d.id)})}} style={miniDanger}>Delete</button></div></div>)}</div><section style={{...panel,marginTop:18}}><div style={panelTitle}>Attach document</div><div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}><label style={formLabel}>Document type<select value={docDraft.type} onChange={e=>setDocDraft({...docDraft,type:e.target.value})} style={inputStyle}>{TM_DOC_TYPES.map(d=><option key={d}>{d}</option>)}</select></label><label style={formLabel}>Reference / number<input value={docDraft.reference} onChange={e=>setDocDraft({...docDraft,reference:e.target.value})} style={inputStyle}/></label></div><input type="file" accept="image/*,application/pdf" onChange={e=>setDocDraft({...docDraft,file:e.target.files?.[0]||null})} style={{color:C.sub,marginBottom:14}}/><br/><button onClick={onUpload} disabled={loading} style={primaryBtn}>{loading?"Uploading…":"Upload Document"}</button></section></>}
    {view==="invoices"&&<><div style={{background:C.blue+"12",border:`1px solid ${C.blue}44`,borderRadius:9,padding:"11px 14px",marginBottom:14,color:C.sub,fontSize:12}}>Optional: use this only when the approved change-order amount appears on a trade's regular progress invoice.</div><table style={tableStyle}><thead><tr>{["Progress invoice #","Date","T&M / sheets referenced","Amount billed","Variance","Notes",""].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{(item.invoices||[]).map(v=><tr key={v.id}><td style={tdStyle}>{v.invoice_number}</td><td style={tdStyle}>{v.date||"—"}</td><td style={tdStyle}>{v.timesheet_refs||"—"}</td><td style={tdNum}>{money(v.amount)}</td><td style={{...tdNum,color:Math.abs((+v.amount||0)-supported)>.02?C.red:C.green}}>{money((+v.amount||0)-supported)}</td><td style={tdStyle}>{v.notes||"—"}</td><td style={tdStyle}><span style={{display:"flex",gap:4}}><button onClick={()=>setEditingInvoice({...v})} style={miniEdit}>Edit</button><button onClick={()=>{if(window.confirm(`Delete progress billing reference ${v.invoice_number}?`))onSave({...item,invoices:item.invoices.filter(x=>x.id!==v.id)})}} style={miniDanger}>Delete</button></span></td></tr>)}</tbody></table><section style={{...panel,marginTop:18}}><div style={panelTitle}>Link progress billing</div><div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:10}}>{inf("Progress invoice number","invoice_number")}{inf("Invoice date","date","date")}{inf("T&M amount billed before HST","amount","number")}</div>{inf("T&M item / sheet references","timesheet_refs")}{inf("Notes","notes")}<button onClick={onAddInvoice} style={primaryBtn}>Link Progress Billing</button></section></>}
    {editingSheet&&<TimesheetEditor draft={editingSheet} setDraft={setEditingSheet} onClose={()=>setEditingSheet(null)} onSave={()=>{onSave({...item,timesheets:item.timesheets.map(x=>x.id===editingSheet.id?editingSheet:x)});setEditingSheet(null)}}/>}
    {editingInvoice&&<RecordEditor title="Edit Progress Billing" draft={editingInvoice} setDraft={setEditingInvoice} fields={[["Progress invoice number","invoice_number"],["Invoice date","date","date"],["T&M amount billed before HST","amount","number"],["T&M / sheets referenced","timesheet_refs"],["Notes","notes"]]} onClose={()=>setEditingInvoice(null)} onSave={()=>{onSave({...item,invoices:item.invoices.map(x=>x.id===editingInvoice.id?editingInvoice:x)});setEditingInvoice(null)}}/>}
    {editingDoc&&<RecordEditor title="Edit Document Details" draft={editingDoc} setDraft={setEditingDoc} fields={[["File name","filename"],["Reference / number","reference"]]} select={["Document type","type",TM_DOC_TYPES.filter(x=>x!=="Auto-detect")]} onClose={()=>setEditingDoc(null)} onSave={()=>{onSave({...item,documents:item.documents.map(x=>x.id===editingDoc.id?editingDoc:x)});setEditingDoc(null)}}/>}
  </Modal>
}

const tmMoneyValue=t=>(+t.labour||0)+(+t.equipment||0)+(+t.material||0)+(+t.subcontractor||0)+(+t.markup||0)+(+t.total||0);
const tmIsPriced=t=>t?.source_type==="priced"||tmMoneyValue(t)>0||(!t?.signed&&!!t?.priced_sheet_number);
const tmIsField=t=>t?.source_type==="field"||!!t?.signed||!tmIsPriced(t);
const tmHours=r=>(+r?.regular_hours||0)+(+r?.overtime_hours||0);
const tmPairFor=(field,priced)=>{const refs=sheetNumbersForDisplay(field);return priced.find(p=>sheetNumbersForDisplay(p).some(n=>refs.includes(n)))||priced.find(p=>field.date&&p.date===field.date)||null};
const sheetNumbersForDisplay=t=>[t?.sheet_number,t?.priced_sheet_number].map(x=>String(x||"").trim()).filter(Boolean);
const matchRows=(fieldRows,pricedRows,key)=>fieldRows.map((f,i)=>({field:f,priced:pricedRows.find(p=>cleanTM(p[key])===cleanTM(f[key]))||pricedRows[i]||null}));
const cleanTM=s=>String(s||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();

function TMFieldSheetView({item}){
  const sheets=(item.timesheets||[]).filter(tmIsField);
  if(!sheets.length)return <Empty text="No signed field sheet has been uploaded for this T&M."/>;
  return <>{sheets.map(s=><section key={s.id} style={{...panel,marginBottom:14}}><div style={{display:"flex",justifyContent:"space-between",gap:10,marginBottom:14}}><div><div style={panelTitle}>Field sheet #{s.sheet_number||"—"}</div><div style={{color:C.muted,fontSize:12}}>{s.date||"No date"} · {s.description||item.description||"No description"}</div></div><Badge color={s.signed?C.green:C.yellow}>{s.signed?"Signed":"Signature not recorded"}</Badge></div><div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:18}}><div><div style={panelTitle}>Labour hours</div><table style={tableStyle}><thead><tr>{["Name","Classification","Regular","OT","Total"].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{(s.labour_entries||[]).map(r=><tr key={r.id}><td style={tdStyle}>{r.name||"—"}</td><td style={tdStyle}>{r.classification||"—"}</td><td style={tdNum}>{+r.regular_hours||0}</td><td style={tdNum}>{+r.overtime_hours||0}</td><td style={tdNum}>{tmHours(r)}</td></tr>)}</tbody></table></div><div><div style={panelTitle}>Equipment hours</div><table style={tableStyle}><thead><tr>{["Equipment","Machine #","Hours"].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{(s.equipment_entries||[]).map(r=><tr key={r.id}><td style={tdStyle}>{r.type||"—"}</td><td style={tdStyle}>{r.machine_number||"—"}</td><td style={tdNum}>{+r.hours||0}</td></tr>)}</tbody></table></div></div></section>)}</>;
}

function TMPricedSheetView({item}){
  const sheets=(item.timesheets||[]).filter(tmIsPriced);
  if(!sheets.length)return <Empty text="No priced breakdown has been uploaded yet. Use Upload Pricing & Documents to add it."/>;
  return <>{sheets.map(s=><section key={s.id} style={{...panel,marginBottom:14}}><div style={{display:"flex",justifyContent:"space-between",gap:10,marginBottom:14}}><div><div style={panelTitle}>Priced breakdown #{s.priced_sheet_number||s.sheet_number||"—"}</div><div style={{color:C.muted,fontSize:12}}>{s.date||"No date"} · {s.description||item.description||"No description"}</div></div><b style={{color:C.green,fontSize:18}}>{money(s.total||tmMoneyValue(s))}</b></div><div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:18}}><div><div style={panelTitle}>Priced labour</div><table style={tableStyle}><thead><tr>{["Name","Class","Hours","Rate","Amount"].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{(s.labour_entries||[]).map(r=><tr key={r.id}><td style={tdStyle}>{r.name||"—"}</td><td style={tdStyle}>{r.classification||"—"}</td><td style={tdNum}>{tmHours(r)}</td><td style={tdNum}>{r.rate===""||r.rate==null?"—":money(r.rate)}</td><td style={tdNum}>{r.amount===""||r.amount==null?"—":money(r.amount)}</td></tr>)}</tbody></table></div><div><div style={panelTitle}>Priced equipment</div><table style={tableStyle}><thead><tr>{["Equipment","Machine #","Hours","Rate","Amount"].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{(s.equipment_entries||[]).map(r=><tr key={r.id}><td style={tdStyle}>{r.type||"—"}</td><td style={tdStyle}>{r.machine_number||"—"}</td><td style={tdNum}>{+r.hours||0}</td><td style={tdNum}>{r.rate===""||r.rate==null?"—":money(r.rate)}</td><td style={tdNum}>{r.amount===""||r.amount==null?"—":money(r.amount)}</td></tr>)}</tbody></table></div></div><div style={{display:"grid",gridTemplateColumns:"repeat(6,1fr)",gap:8,marginTop:16}}>{[["Labour",s.labour],["Equipment",s.equipment],["Materials",s.material],["Subtrades",s.subcontractor],["Markup",s.markup],["Total",s.total]].map(([a,b])=><div key={a} style={{background:C.bg,borderRadius:8,padding:10}}><small style={{color:C.muted}}>{a}</small><div style={{fontWeight:800,marginTop:4}}>{money(b)}</div></div>)}</div></section>)}</>;
}

function TMHoursComparison({item}){
  const fields=(item.timesheets||[]).filter(tmIsField),priced=(item.timesheets||[]).filter(tmIsPriced);
  if(!fields.length)return <Empty text="Upload the signed field sheet before comparing hours."/>;
  return <>{fields.map(f=>{const p=tmPairFor(f,priced);if(!p)return <section key={f.id} style={panel}><div style={{color:C.yellow}}>⚠ No priced breakdown is paired with field sheet #{f.sheet_number||"—"} yet.</div></section>;const labour=matchRows(f.labour_entries||[],p.labour_entries||[],"name"),equipment=matchRows(f.equipment_entries||[],p.equipment_entries||[],"machine_number"),fieldLabour=(f.labour_entries||[]).reduce((s,r)=>s+tmHours(r),0),pricedLabour=(p.labour_entries||[]).reduce((s,r)=>s+tmHours(r),0),fieldEquip=(f.equipment_entries||[]).reduce((s,r)=>s+(+r.hours||0),0),pricedEquip=(p.equipment_entries||[]).reduce((s,r)=>s+(+r.hours||0),0);return <section key={f.id} style={{...panel,marginBottom:14}}><div style={{display:"flex",justifyContent:"space-between",gap:10,marginBottom:14}}><div><div style={panelTitle}>Field #{f.sheet_number||"—"} versus priced #{p.priced_sheet_number||p.sheet_number||"—"}</div><div style={{color:C.muted,fontSize:12}}>{f.date||p.date||"No date"}</div></div><Badge color={fieldLabour===pricedLabour&&fieldEquip===pricedEquip?C.green:C.red}>{fieldLabour===pricedLabour&&fieldEquip===pricedEquip?"Hours match":"Hours differ"}</Badge></div><div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:18}}><div><div style={panelTitle}>Labour comparison</div><table style={tableStyle}><thead><tr>{["Worker","Field","Priced","Difference"].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{labour.map(({field:r,priced:q},i)=>{const a=tmHours(r),b=q?tmHours(q):0,d=b-a;return <tr key={r.id||i}><td style={tdStyle}>{r.name||q?.name||"—"}</td><td style={tdNum}>{a}</td><td style={tdNum}>{q?b:"Missing"}</td><td style={{...tdNum,color:d===0?C.green:C.red}}>{d===0?"✓ 0":d>0?`+${d}`:d}</td></tr>})}<tr><td style={{...tdStyle,fontWeight:800}}>Total</td><td style={tdNum}>{fieldLabour}</td><td style={tdNum}>{pricedLabour}</td><td style={{...tdNum,color:pricedLabour-fieldLabour===0?C.green:C.red}}>{pricedLabour-fieldLabour}</td></tr></tbody></table></div><div><div style={panelTitle}>Equipment comparison</div><table style={tableStyle}><thead><tr>{["Equipment","Field","Priced","Difference"].map(h=><th key={h} style={thStyle}>{h}</th>)}</tr></thead><tbody>{equipment.map(({field:r,priced:q},i)=>{const a=+r.hours||0,b=q?(+q.hours||0):0,d=b-a;return <tr key={r.id||i}><td style={tdStyle}>{r.type||q?.type||"—"}</td><td style={tdNum}>{a}</td><td style={tdNum}>{q?b:"Missing"}</td><td style={{...tdNum,color:d===0?C.green:C.red}}>{d===0?"✓ 0":d>0?`+${d}`:d}</td></tr>})}<tr><td style={{...tdStyle,fontWeight:800}}>Total</td><td style={tdNum}>{fieldEquip}</td><td style={tdNum}>{pricedEquip}</td><td style={{...tdNum,color:pricedEquip-fieldEquip===0?C.green:C.red}}>{pricedEquip-fieldEquip}</td></tr></tbody></table></div></div></section>})}</>;
}

function TMMatchBanner({draft,setDraft,items}){
  if(!draft.linked_item_id)return null;
  return <div style={{background:C.green+"14",border:`1px solid ${C.green}66`,borderRadius:10,padding:"12px 14px",marginBottom:14,display:"flex",justifyContent:"space-between",alignItems:"center",gap:12,flexWrap:"wrap"}}><div><b style={{color:C.green}}>✓ Matched to {draft.linked_item_id}</b><div style={{color:C.sub,fontSize:11,marginTop:3}}>Matched by {draft.match_reason}. Confirming will update the existing T&M and preserve its signed field hours.</div></div><select value={draft.linked_item_id} onChange={e=>setDraft({...draft,linked_item_id:e.target.value,match_reason:e.target.value?"manual selection":""})} style={{...inputStyle,width:280}}><option value="">Create a new T&M instead</option>{items.map(i=><option key={i.id} value={i.id}>{i.id} · {i.title}</option>)}</select></div>;
}

function TMIntakeReview({draft,setDraft,items,notice,onBack,onConfirm}){
  const f=(label,key,type="text")=><label style={formLabel}>{label}<input type={type} value={draft[key]||""} onChange={e=>setDraft({...draft,[key]:e.target.value})} style={inputStyle}/></label>;
  const updateSheet=(id,key,value)=>setDraft({...draft,timesheets:draft.timesheets.map(t=>t.id===id?{...t,[key]:value}:t)});
  const removeSheet=id=>setDraft({...draft,timesheets:draft.timesheets.filter(t=>t.id!==id)});
  const addBlankSheet=()=>setDraft({...draft,timesheets:[...draft.timesheets,{id:Date.now(),date:"",sheet_number:"",priced_sheet_number:"",description:"",labour:0,equipment:0,material:0,subcontractor:0,markup:0,total:0,signed:false,labour_entries:[],equipment_entries:[],material_entries:[]}]});
  return <><TMMatchBanner draft={draft} setDraft={setDraft} items={items}/>{notice&&<div style={{background:"#451a03",border:`1px solid ${C.yellow}`,color:"#fde68a",borderRadius:9,padding:"10px 13px",marginBottom:15,fontSize:12}}>⚠ {notice}</div>}<div style={{display:"grid",gridTemplateColumns:"repeat(4,minmax(150px,1fr))",gap:10}}>{f("Project","project")}{f("Trade / contractor","trade")}{f("T&M scope / title","title")}{f("Location","location")}{f("Written direction","direction_ref")}{f("RCO number","rco_number")}{f("Change order number","change_order_number")}<label style={formLabel}>Stage<select value={draft.stage} onChange={e=>setDraft({...draft,stage:e.target.value})} style={inputStyle}>{TM_STAGES.map(s=><option key={s}>{s}</option>)}</select></label></div><label style={formLabel}>Work description<textarea value={draft.description||""} onChange={e=>setDraft({...draft,description:e.target.value})} style={{...inputStyle,minHeight:65,resize:"vertical"}}/></label><section style={{...panel,marginTop:12,padding:14}}><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,marginBottom:10}}><div><div style={panelTitle}>Field sheets and pricing read from form</div><div style={{color:C.muted,fontSize:11}}>Check worker hours, equipment hours, sheet numbers and priced amounts against the original.</div></div><button onClick={addBlankSheet} style={ghostBtn}>+ Add Missing Sheet</button></div>{draft.timesheets.length?draft.timesheets.map(t=><div key={t.id} style={{border:`1px solid ${C.border}`,borderRadius:10,padding:12,marginBottom:12}}><div style={{display:"grid",gridTemplateColumns:"repeat(4,minmax(130px,1fr))",gap:8}}>{[["Date","date","date"],["Field sheet #","sheet_number","text"],["Priced sheet #","priced_sheet_number","text"],["Description","description","text"],["Labour cost","labour","number"],["Equipment cost","equipment","number"],["Materials cost","material","number"],["Subtrades","subcontractor","number"],["Markup","markup","number"],["Total","total","number"]].map(([label,key,type])=><label key={key} style={formLabel}>{label}<input type={type} value={t[key]??""} onChange={e=>updateSheet(t.id,key,e.target.value)} style={inputStyle}/></label>)}</div><FieldRecords sheet={t} editable onChange={updated=>setDraft({...draft,timesheets:draft.timesheets.map(x=>x.id===t.id?updated:x)})}/><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginTop:10}}><label style={{display:"flex",gap:8,color:C.sub,fontSize:12}}><input type="checkbox" checked={!!t.signed} onChange={e=>updateSheet(t.id,"signed",e.target.checked)}/>Signed field sheet is present</label><button onClick={()=>removeSheet(t.id)} style={miniDanger}>Remove Sheet</button></div></div>):<div style={{color:C.muted,padding:"20px 0",textAlign:"center"}}>No daily rows were found. Add a missing sheet or confirm the header details and add it later.</div>}</section>{draft.invoices?.length>0&&<section style={{...panel,marginTop:12,padding:14}}><div style={panelTitle}>Progress invoice found</div>{draft.invoices.map(v=><div key={v.id} style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 2fr",gap:10}}><label style={formLabel}>Invoice #<input value={v.invoice_number||""} onChange={e=>setDraft({...draft,invoices:draft.invoices.map(x=>x.id===v.id?{...x,invoice_number:e.target.value}:x)})} style={inputStyle}/></label><label style={formLabel}>Date<input type="date" value={v.date||""} onChange={e=>setDraft({...draft,invoices:draft.invoices.map(x=>x.id===v.id?{...x,date:e.target.value}:x)})} style={inputStyle}/></label><label style={formLabel}>Amount before HST<input type="number" value={v.amount??""} onChange={e=>setDraft({...draft,invoices:draft.invoices.map(x=>x.id===v.id?{...x,amount:e.target.value}:x)})} style={inputStyle}/></label><label style={formLabel}>Timesheets covered<input value={v.timesheet_refs||""} onChange={e=>setDraft({...draft,invoices:draft.invoices.map(x=>x.id===v.id?{...x,timesheet_refs:e.target.value}:x)})} style={inputStyle}/></label></div>)}</section>}<div style={{background:C.blue+"12",border:`1px solid ${C.blue}44`,borderRadius:9,padding:"10px 13px",marginTop:14,color:C.sub,fontSize:12}}>Source file: <b style={{color:C.text}}>{draft.documents?.[0]?.filename||"Uploaded form"}</b>. The original stays attached to this T&M item for later checking.</div><div style={modalActions}><button onClick={onConfirm} style={primaryBtn}>{draft.linked_item_id ? `Confirm & Update ${draft.linked_item_id}` : "Confirm & Add New T&M"}</button><button onClick={onBack} style={ghostBtn}>Choose Different Form</button></div></>
}

function TimesheetEditor({draft,setDraft,onClose,onSave}){const f=(label,key,type="text")=><label style={formLabel}>{label}<input type={type} value={draft[key]??""} onChange={e=>setDraft({...draft,[key]:e.target.value})} style={inputStyle}/></label>;return <div style={{position:"fixed",inset:0,zIndex:700,background:"#000c",display:"grid",placeItems:"center",padding:20}}><div style={{...panel,width:"100%",maxWidth:900,maxHeight:"90vh",overflowY:"auto"}}><div style={{fontWeight:850,fontSize:18,marginBottom:16}}>Edit Field Sheet / Priced T&M</div><div style={{display:"grid",gridTemplateColumns:"repeat(3,minmax(0,1fr))",gap:10}}>{f("Work date","date","date")}{f("Field sheet #","sheet_number")}{f("Priced sheet #","priced_sheet_number")}{f("Description","description")}{f("Labour cost","labour","number")}{f("Equipment cost","equipment","number")}{f("Materials cost","material","number")}{f("Subcontractors","subcontractor","number")}{f("Markup","markup","number")}{f("Total","total","number")}</div><FieldRecords sheet={draft} editable onChange={setDraft}/><label style={{display:"flex",gap:8,color:C.sub,fontSize:12,marginTop:14}}><input type="checkbox" checked={!!draft.signed} onChange={e=>setDraft({...draft,signed:e.target.checked})}/>Signed field sheet is present</label><div style={modalActions}><button onClick={onSave} style={primaryBtn}>Save Changes</button><button onClick={onClose} style={ghostBtn}>Cancel</button></div></div></div>}

function TMItemEditor({draft,setDraft,onSave}){const f=(label,key,options)=><label style={formLabel}>{label}{options?<select value={draft[key]||""} onChange={e=>setDraft({...draft,[key]:e.target.value})} style={inputStyle}>{options.map(x=><option key={x}>{x}</option>)}</select>:<input value={draft[key]||""} onChange={e=>setDraft({...draft,[key]:e.target.value})} style={inputStyle}/>}</label>;return <>{f("Project","project")}{f("Trade / contractor","trade")}{f("T&M title / scope","title")}{f("Location","location")}{f("Stage","stage",TM_STAGES)}{f("Written direction reference","direction_ref")}{f("RCO number","rco_number")}{f("Change order number","change_order_number")}<label style={formLabel}>Description<textarea value={draft.description||""} onChange={e=>setDraft({...draft,description:e.target.value})} style={{...inputStyle,minHeight:70}}/></label><label style={formLabel}>Notes<textarea value={draft.notes||""} onChange={e=>setDraft({...draft,notes:e.target.value})} style={{...inputStyle,minHeight:60}}/></label><button onClick={onSave} style={primaryBtn}>Save Changes</button></>}

function RecordEditor({title,draft,setDraft,fields,checkbox,select,onClose,onSave}){return <div style={{position:"fixed",inset:0,zIndex:700,background:"#000c",display:"grid",placeItems:"center",padding:20}}><div style={{...panel,width:"100%",maxWidth:600,maxHeight:"88vh",overflowY:"auto"}}><div style={{fontWeight:850,fontSize:18,marginBottom:16}}>{title}</div>{select&&<label style={formLabel}>{select[0]}<select value={draft[select[1]]||""} onChange={e=>setDraft({...draft,[select[1]]:e.target.value})} style={inputStyle}>{select[2].map(x=><option key={x}>{x}</option>)}</select></label>}<div style={{display:"grid",gridTemplateColumns:"repeat(2,minmax(0,1fr))",gap:10}}>{fields.map(([label,key,type="text"])=><label key={key} style={formLabel}>{label}<input type={type} value={draft[key]??""} onChange={e=>setDraft({...draft,[key]:e.target.value})} style={inputStyle}/></label>)}</div>{checkbox&&<label style={{display:"flex",gap:8,color:C.sub,fontSize:12,marginBottom:14}}><input type="checkbox" checked={!!draft[checkbox[1]]} onChange={e=>setDraft({...draft,[checkbox[1]]:e.target.checked})}/>{checkbox[0]}</label>}<div style={modalActions}><button onClick={onSave} style={primaryBtn}>Save Changes</button><button onClick={onClose} style={ghostBtn}>Cancel</button></div></div></div>}

// ═══════════════════════════════════════════════════════════════════════════════
// ROOT — ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export default function App() {
  if (window.location.pathname === "/worker") return <WorkerPortal />;
  const [module, setModule] = useState(null);
  if (module === "concrete")  return <ConcreteModule  onBack={() => setModule(null)} />;
  if (module === "certs")     return <SafetyModule onBack={() => setModule(null)} onLegacy={() => setModule("legacy-certs")} />;
  if (module === "legacy-certs") return <CertsModule onBack={() => setModule("certs")} />;
  if (module === "tradedocs") return <TradeDocsModule onBack={() => setModule(null)} />;
  if (module === "tm")        return <TMModule        onBack={() => setModule(null)} />;
  return <LandingScreen onSelect={setModule} />;
}
