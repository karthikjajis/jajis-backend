// Salon appointment booking on the website, through Zenoti.
// The website never sees the Zenoti key: it talks to these routes, which call https://api.zenoti.com.
//
// Flow (all public, no website login needed):
//   GET  /booking/status                       -> { configured }
//   GET  /booking/centers                      -> salons that take online bookings
//   GET  /booking/centers/:id/services         -> services, grouped by category
//   POST /booking/code    {phone, first_name}   -> sends a 6-digit code to that number on WhatsApp
//   GET  /booking/centers/:id/services/:sid/stylists -> stylists who do that service (online booking enabled)
//   POST /booking/start   {center_id, service_id, date, first_name, last_name, phone, email, therapist_gender | therapist_id, code}
//                                              -> checks the WhatsApp code, finds/creates the guest in Zenoti,
//                                                 opens a Zenoti booking, returns our ref + free slots for that date
//   POST /booking/:ref/date {date}             -> slots for another date (same guest/service)
//   POST /booking/:ref/confirm {slot_time, notes} -> reserves + confirms the slot; returns the appointment
//
// Each booking attempt is kept in api_zenoti_booking so admins can see what came in from the website.
//
// Spam protection (added Dec 2026 after an automated "pentest" filled RP Mall with fake appointments):
//   - the mobile number must be proven with a WhatsApp code before anything is created in Zenoti
//   - obviously fake numbers (9999999999, 1234567890 …) are refused
//   - limits: codes per number / per device per hour, and at most 2 confirmed bookings per number per day
//   - an existing Zenoti guest is only reused when the saved number matches exactly
//   - every confirmed booking sends a WhatsApp alert to the numbers in api_booking_alert_number
import { sql, iso } from "./db.ts";
import { bad, EMAIL_RE, HttpError, json, notFound, type User } from "./util.ts";
import { adminNumbers, normalisePhone, sendAuthCode, sendTemplate, WA } from "./whatsapp.ts";

type Ctx = { req: Request; user: User | null; params: Record<string, string>; body: () => Promise<Record<string, any>> };
type RouteFn = (path: string, methods: Record<string, (c: Ctx) => Promise<Response> | Response>, opts?: { noAuth?: boolean }) => void;

const BASE = (Deno.env.get("ZENOTI_API_URL") ?? "https://api.zenoti.com").replace(/\/$/, "");
const KEY = () => Deno.env.get("ZENOTI_API_KEY") ?? "";
// Optional: limit the website to some centers (comma-separated Zenoti center ids).
const ONLY_CENTERS = () => (Deno.env.get("ZENOTI_CENTER_IDS") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
export const zenotiConfigured = () => Boolean(KEY());

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SLOT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

class ZenotiError extends Error {
  constructor(public status: number, public detail: string, public raw: unknown) { super(detail); }
}

async function z(method: string, path: string, body?: unknown): Promise<any> {
  if (!zenotiConfigured()) throw new HttpError(503, { detail: "Online booking is not switched on yet. Please call the salon to book." });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `apikey ${KEY()}`, "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
    });
  } catch (e) {
    console.error("zenoti network", method, path, String(e));
    throw new HttpError(502, { detail: "The booking system is not responding. Please try again in a minute." });
  } finally { clearTimeout(timer); }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || data.Message || data.error?.message || data.error_description || data.Error)) || `HTTP ${res.status}`;
    console.error("zenoti error", method, path, res.status, typeof data === "string" ? data.slice(0, 500) : JSON.stringify(data).slice(0, 500));
    throw new ZenotiError(res.status, String(msg), data);
  }
  return data;
}

/** Turn a Zenoti failure into something a customer can read. Never leak the raw message for auth problems. */
function friendly(e: unknown, fallback: string): never {
  if (e instanceof HttpError) throw e;
  if (e instanceof ZenotiError) {
    if (e.status === 401 || e.status === 403) throw new HttpError(503, { detail: "Online booking is temporarily unavailable. Please call the salon to book." });
    throw new HttpError(400, { detail: `${fallback} ${e.detail}`.trim() });
  }
  console.error(e);
  throw new HttpError(500, { detail: fallback });
}

// ---------------------------------------------------------------- small cache (per warm instance)
const cache = new Map<string, { at: number; v: any }>();
async function cached<T>(key: string, ms: number, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v;
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  return v;
}

// ---------------------------------------------------------------- catalogue
// Zenoti names are typed in by staff ("JAJIS INNOVATION PVT LTD PARAVUR", "HAIR CUT(gents)"): make them readable.
const SMALL = new Set(["and", "or", "of", "for", "with", "the", "in", "on", "to", "a"]);
const KEEP = new Set(["DIY", "UV", "SPF", "BB", "CC", "TVM", "RP", "O3+", "VLCC", "PRP", "HD", "3D", "K18", "KSRTC", "MG", "NH"]);
export function prettyName(raw: string): string {
  let s = String(raw ?? "").replace(/\s+/g, " ").replace(/\s*\(\s*/g, " (").replace(/\s*\)/g, ")").replace(/\s*,\s*/g, ", ").trim();
  const letters = s.replace(/[^A-Za-z]/g, "");
  const shouty = letters.length > 0 && letters.replace(/[^A-Z]/g, "").length / letters.length > 0.6;
  if (!shouty) return s.charAt(0).toUpperCase() + s.slice(1);
  return s.toLowerCase().split(" ").map((w, i) => {
    const up = w.toUpperCase();
    if (KEEP.has(up.replace(/[(),]/g, ""))) return up;
    if (i > 0 && SMALL.has(w)) return w;
    return w.replace(/^([(]?)([a-z])/, (_, p, c) => p + c.toUpperCase());
  }).join(" ");
}

const CATEGORY_RULES: [RegExp, string][] = [
  [/bridal|bride|wedding|engagement|reception|saree draping|party make ?up|make ?up/i, "Bridal & makeup"],
  [/hair ?cut|haircut|trim|fringe|styling|blow ?dry|iron|curl|crimp|updo|bun|braid/i, "Haircuts & styling"],
  [/colou?r|highlight|balayage|ombre|global|root touch|henna|mehendi|grey/i, "Hair colour"],
  [/keratin|smooth|straighten|rebond|botox|nanoplast|cysteine|perm|treatment|spa|scalp|dandruff|hair fall|olaplex|k18/i, "Hair treatments & spa"],
  [/facial|clean ?up|peel|glow|skin|detan|de-tan|bleach|hydra|acne|pigment|wrinkle|charcoal|derma/i, "Facials & skin"],
  [/wax|thread|eyebrow|upper lip|chin|forehead|full face|under ?arm|epil/i, "Waxing & threading"],
  [/mani|pedi|nail|gel polish|extension/i, "Hands, feet & nails"],
  [/massage|body|polish|scrub|head massage|back|foot reflex|potli/i, "Massage & body"],
  [/shave|beard|moustache|men|gents/i, "Men's grooming"],
];
function guessCategory(name: string) {
  for (const [re, cat] of CATEGORY_RULES) if (re.test(name)) return cat;
  return "Other services";
}
const ORDER = CATEGORY_RULES.map(([, c]) => c);
const catOrder = (c: string) => { const i = ORDER.indexOf(c); return i < 0 ? 99 : i; };

// Friendly salon names. Matches the place words in Zenoti's center name / code / city.
const PLACES: [RegExp, string][] = [
  [/\brp\b|rp ?mall|jirp/i, "RP Mall, Kollam"],
  [/knply|karunagap|jikp/i, "Karunagappally"],
  [/pltd|polayath/i, "Polayathodu, Kollam"],
  [/sasthamcott|sasthamkott/i, "Sasthamcotta"],
  [/paravur|paravoor/i, "Paravur"],
  [/\btvm\b|thiruvanan|trivandrum|vazhuthac/i, "Vazhuthacaud, Thiruvananthapuram"],
  [/tripuni|thripuni/i, "Tripunithura"],
];
function centerName(c: any, city: string | null) {
  const hay = `${c.display_name ?? ""} ${c.name ?? ""} ${c.code ?? ""} ${city ?? ""}`;
  for (const [re, place] of PLACES) if (re.test(hay)) return `Jaji's ${place}`;
  const rest = String(pick(c.display_name, c.name) ?? "").replace(/jaji'?s?\s*(inno\w*)?\s*(pvt\.?\s*ltd\.?)?/i, "").trim();
  return `Jaji's ${prettyName(rest || city || "salon")}`;
}
const HIDDEN_CENTER = /warehouse|store ?room|head ?office|\btest\b|training/i;
const pick = (...vals: any[]) => vals.find((v) => v !== undefined && v !== null && v !== "");

const CENTER_ORDER = [
  "2aafbfba-1e55-42bd-8c9b-4407b2b2595c", // RP Mall
  "d7373576-5519-4cb4-a344-8616e6dcbae2", // Polayathodu
  "b91d5d8c-8353-4c83-b024-dc26a7e26249", // Karunagappally
  "4733307c-c100-4923-8034-4b4cacef1249", // Trivandrum
];
// Addresses, phones and map links as on our Google listings (Zenoti's own address fields are incomplete).
const CENTER_INFO: Record<string, { address: string; phone?: string; map: string }> = {
  "2aafbfba-1e55-42bd-8c9b-4407b2b2595c": { address: "4th Floor, RP Mall, Near KSRTC Bus Stand, Kollam", phone: "+91 79029 06906", map: "https://maps.google.com/maps?cid=13380967138692215987" },
  "d7373576-5519-4cb4-a344-8616e6dcbae2": { address: "Near KFC, Polayathodu, Kollam", phone: "+91 97440 12345", map: "https://maps.google.com/maps?cid=13618422525367905929" },
  "b91d5d8c-8353-4c83-b024-dc26a7e26249": { address: "2nd Floor, KC Center, Opp. Boys Higher Secondary School, Near KSRTC Bus Stand, Karunagappally, Kollam", phone: "+91 70346 24625", map: "https://maps.google.com/maps?cid=2184301017717122366" },
  "4733307c-c100-4923-8034-4b4cacef1249": { address: "Ground Floor, KEK Towers, Opp. Trivandrum Club, C.V. Raman Pillai Road, Vazhuthacaud, Thiruvananthapuram", phone: "+91 92072 09207", map: "https://maps.google.com/maps?cid=7370745469295828213" },
  "2e221306-7850-4b36-8f13-575b31440568": { address: "Kottuvankonam, Paravur, Kollam", phone: "+91 96332 10449", map: "https://maps.google.com/maps?cid=13921986578401643686" },
  "544211c4-9bf4-45d7-92ab-7524740bcd9f": { address: "Vijaya Tower, Adikkadu Jn, Chavara–Sasthamcotta Road, Kollam", phone: "+91 94477 19988", map: "https://maps.google.com/maps?cid=17245987303104497223" },
};
const centerRank = (id: string) => { const i = CENTER_ORDER.indexOf(id); return i < 0 ? 99 : i; };
async function centers() {
  return cached("centers", 10 * 60_000, async () => {
    const d = await z("GET", "/v1/centers?expand=working_hours");
    const list: any[] = d?.centers ?? d?.Centers ?? [];
    const only = ONLY_CENTERS();
    return list
      .filter((c) => !only.length || only.includes(c.id))
      .filter((c) => c.online_booking_enabled !== false && c.is_active !== false)
      .filter((c) => !HIDDEN_CENTER.test(`${c.name ?? ""} ${c.display_name ?? ""}`))
      .map((c) => {
        const a = c.address_info ?? c.address ?? {};
        const city = pick(a.city, c.city) ?? null;
        return {
          id: c.id,
          name: centerName(c, city),
          city: city ? prettyName(city) : null,
          address: CENTER_INFO[c.id]?.address ?? (prettyName([a.address_1, a.address_2].filter(Boolean).join(", ")) || null),
          phone: CENTER_INFO[c.id]?.phone ?? pick(c.contact_info?.phone_1?.number, c.contact_info?.phone?.number, c.phone) ?? null,
          map_url: CENTER_INFO[c.id]?.map ?? null,
          country_id: pick(a.country_id, c.country?.id, c.country_id) ?? null,
        };
      })
      // own Kollam branches first (RP Mall, Polayathodu), then Karunagappally, Trivandrum, then franchises
      .sort((x, y) => centerRank(x.id) - centerRank(y.id) || x.name.localeCompare(y.name));
  });
}

// Raw Zenoti catalogue of one center (cached 10 min per warm instance).
async function rawServices(centerId: string): Promise<any[]> {
  return cached(`services:${centerId}`, 10 * 60_000, async () => {
    const out: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const d = await z("GET", `/v1/Centers/${centerId}/services?page=${page}&size=100&expand=additional_info&expand=catalog_info`);
      const list: any[] = d?.services ?? [];
      out.push(...list);
      const total = d?.page_info?.total ?? 0;
      if (!list.length || out.length >= total) break;
    }
    return out.filter((s) => s.allow_direct_booking !== false && s.catalog_info?.show_in_catalog !== false && s.is_addon !== true && s.is_active !== false);
  });
}
const zPrice = (s: any) => Number(pick(s.price_info?.final_price, s.price_info?.sale_price, s.price_info?.price, s.price) ?? 0) || null;
const zDuration = (s: any) => Number(pick(s.duration, s.time_info?.duration) ?? 0) || null;

// ---------------------------------------------------------------- website service menu (Admin → Salon services)
// api_salon_service holds our own name, category, description and duration for each Zenoti service, and an on/off
// switch for the website. Only services switched on are offered online. Prices always come live from Zenoti.
// If the table is empty, the website falls back to showing every bookable Zenoti service (old behaviour).
export const MENU_CATEGORIES = ["Women's Hair", "Men's Hair", "Kids' Hair", "Men's Grooming", "Hair Colour", "Hair Treatments & Spa",
  "Smoothening & Keratin", "Styling & Blow-Dry", "Facials", "Clean-ups & De-Tan", "Threading", "Waxing", "Hands & Feet", "Nails",
  "Massage", "Body Care", "Piercing & Tattoo", "Makeup", "Other services"];
const menuOrder = (c: string) => { const i = MENU_CATEGORIES.indexOf(c); return i < 0 ? 99 : i; };
async function menuRows(): Promise<any[]> {
  return cached("menu", 30_000, async () => [...await sql`select * from api_salon_service`]);
}
// Per-branch changes (api_salon_service_center): hide a service at one branch, or give it that branch's own website price.
async function branchRows(): Promise<Map<string, any>> {
  return cached("menu-branch", 30_000, async () => new Map(
    (await sql`select * from api_salon_service_center`).map((r: any) => [`${r.center_id}:${r.service_id}`, r])));
}

async function services(centerId: string) {
  const raw = await rawServices(centerId);
  const rows = await menuRows();
  if (!rows.length) {
    return raw.map((s) => {
      const name = prettyName(s.name);
      const cat = pick(s.category_name, s.category?.name, s.additional_info?.category?.name, s.additional_info?.sub_category?.name);
      return { id: s.id, name, description: s.description || null, category: cat ? prettyName(cat) : guessCategory(name),
        duration: zDuration(s), price: zPrice(s), price_from: false };
    }).sort((a, b) => catOrder(a.category) - catOrder(b.category) || a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  }
  const byId = new Map(rows.filter((r) => r.zenoti_service_id).map((r) => [r.zenoti_service_id, r]));
  const branch = await branchRows();
  const out: any[] = [];
  for (const s of raw) {
    const m = byId.get(s.id);
    if (!m || !m.show_online) continue;
    const b = branch.get(`${centerId}:${m.id}`);
    if (b?.hidden) continue;
    const price = b?.price_online != null ? Number(b.price_online) : m.price_online != null ? Number(m.price_online) : zPrice(s);
    const priceFrom = b?.price_from != null ? !!b.price_from : !!m.price_from;
    out.push({ id: s.id, name: m.name, description: m.description || s.description || null, category: m.category,
      for_whom: m.for_whom || null, duration: m.duration_min || zDuration(s), price, price_from: priceFrom, _sort: m.sort ?? 0 });
  }
  // Best-selling first: categories by total sales of their services, then services by their own sales.
  const sold = new Map<string, number>(), catSold = new Map<string, number>();
  for (const r of rows) if (r.zenoti_service_id) sold.set(r.zenoti_service_id, Number(r.units_12m ?? 0));
  for (const s of out) catSold.set(s.category, (catSold.get(s.category) ?? 0) + (sold.get(s.id) ?? 0));
  return out
    .sort((a, b) => (catSold.get(b.category) ?? 0) - (catSold.get(a.category) ?? 0) || menuOrder(a.category) - menuOrder(b.category)
      || (sold.get(b.id) ?? 0) - (sold.get(a.id) ?? 0) || a._sort - b._sort || a.name.localeCompare(b.name))
    .map(({ _sort, ...s }) => s);
}

// Stylists who do a service at a center and are switched on for online booking in Zenoti (cached 10 min).
const NOT_A_PERSON = /manager|bridal|admin|reception|front ?office|test|trainee|warehouse|jajis|jaji's/i;
async function stylists(centerId: string, serviceId: string): Promise<{ id: string; name: string; full: string; gender: string | null }[]> {
  return cached(`stylists:${centerId}:${serviceId}`, 10 * 60_000, async () => {
    const d = await z("GET", `/v1/centers/${centerId}/services/${serviceId}/therapists`);
    const list: any[] = Array.isArray(d?.therapists) ? d.therapists : d?.therapists ? [d.therapists] : [];
    const seen = new Set<string>();
    return list
      .filter((t) => t?.id && t.is_catalog_enabled !== false)
      .map((t) => {
        const name = String(pick(t.nick_name, t.display_name, [t.FirstName ?? t.first_name, t.last_name].filter((x: string) => x && x !== ".").join(" ")) ?? "")
          .replace(/[\s.,]+$/, "").replace(/\s+/g, " ").trim();
        const g = String(t.gender ?? "").toLowerCase();
        const full = [t.FirstName ?? t.first_name, t.last_name ?? t.LastName].filter((x: string) => x && x !== ".").join(" ");
        return { id: String(t.id), name: prettyName(name), full, gender: g.startsWith("f") || g === "2" ? "female" : g.startsWith("m") || g === "1" ? "male" : null };
      })
      .filter((t) => t.name && !NOT_A_PERSON.test(t.name) && !seen.has(t.name.toLowerCase()) && seen.add(t.name.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
  });
}

// ---------------------------------------------------------------- automatic stylist choice ("Any stylist")
// Customers can book up to BOOK_DAYS_AHEAD days ahead (today included).
export const BOOK_DAYS_AHEAD = 7;
// Roles come from api_stylist_role, refreshed every night from the last 6 months of billing.
// Gents hair services: the branch's gents stylists first; only if none is free at that time, a unisex stylist.
// Ladies hair services: ladies stylists first, then unisex. Other services: Zenoti picks any free stylist.
const HAIR_CATS = new Set(["Men's Hair", "Men's Grooming", "Kids' Hair", "Women's Hair", "Styling & Blow-Dry", "Hair Colour", "Hair Treatments & Spa", "Smoothening & Keratin"]);
function serviceTiers(svc: { name: string; category?: string; for_whom?: string | null }): string[] | null {
  const cat = svc.category ?? "";
  if (!HAIR_CATS.has(cat)) return null;
  const men = cat === "Men's Hair" || cat === "Men's Grooming" || svc.for_whom === "Men" || (cat === "Kids' Hair" && /boy/i.test(svc.name));
  const women = cat === "Women's Hair" || cat === "Styling & Blow-Dry" || svc.for_whom === "Women" || (cat === "Kids' Hair" && /girl/i.test(svc.name));
  if (men && !women) return ["gents", "unisex"];
  if (women && !men) return ["ladies", "unisex"];
  return null;
}
const normName = (x: string) => String(x ?? "").toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
// Who may take a service (rebuilt every night from the last 6 months of bills):
//  1. Gents hair stylists never get women's hair services, ladies stylists never get men's hair services.
//  2. The stylist must have actually done THIS service (its skill group) at least MIN_DONE times in 6 months.
//     Only if nobody at the branch qualifies (a new or rare service) do we fall back to people who did
//     at least CAT_MIN_DONE services of the same category.
const MIN_DONE = 5, CAT_MIN_DONE = 20;
async function skillRows(): Promise<any[]> {
  return cached("skills", 10 * 60_000, async () =>
    [...await sql`select staff_name, center_id, skill_group, category, done from api_stylist_skill`]);
}
async function qualifiedStylists(centerId: string, svc: any) {
  const [online, roles, skills, menu] = await Promise.all([
    stylists(centerId, svc.id),
    // every branch: staff move between branches, and being on today's Zenoti list is what makes them current
    sql`select staff_name, role, cats, total from api_stylist_role
        order by (center_id = ${centerId}) desc, role_locked desc, last_billed desc nulls last`,
    skillRows(), menuRows(),
  ]);
  const m = menu.find((r) => r.zenoti_service_id === svc.id);
  const group = m?.skill_group ?? m?.name ?? svc.name;
  const category = m?.category ?? svc.category;
  // match Zenoti display names ("Ashik") to billing names ("MUHAMMAD ASHIK") by full name or any distinctive word
  const full = new Map<string, any>(), index = new Map<string, any>(), clash = new Set<string>();
  for (const r of roles as any[]) {
    const n = normName(r.staff_name);
    if (!full.has(n)) full.set(n, r); // this branch's row first
    for (const k of n.split(" ").filter((w) => w.length >= 3)) {
      const had = index.get(k);
      if (!had) index.set(k, r);
      else if (normName(had.staff_name) !== n) clash.add(k); // two different people share this word
    }
  }
  const match = (name: string) => {
    const n = normName(name);
    if (!n) return null;
    if (full.has(n)) return full.get(n);
    for (const w of n.split(" ")) if (w.length >= 3 && index.has(w) && !clash.has(w)) return index.get(w);
    return null;
  };
  // a person's skill counts wherever they billed it (staff move between branches)
  const doneOf = (billing: string, pred: (k: any) => boolean) => {
    const n = normName(billing);
    return skills.filter((k) => normName(k.staff_name) === n && pred(k)).reduce((a, k) => a + Number(k.done), 0);
  };
  const tiers = serviceTiers({ name: svc.name, category, for_whom: m?.for_whom ?? svc.for_whom });
  const forMen = tiers?.[0] === "gents", forWomen = tiers?.[0] === "ladies";
  const people = online
    .map((t) => {
      const r = full.get(normName(t.full)) ?? full.get(normName(t.name)) ?? match(t.name) ?? match(t.full);
      return { ...t, role: r?.role as string | undefined, billing: r?.staff_name as string | undefined,
        done: r ? doneOf(r.staff_name, (k) => k.skill_group === group) : 0,
        catDone: r ? doneOf(r.staff_name, (k) => k.category === category) : 0 };
    })
    .filter((t) => t.role && !(forMen && t.role === "ladies") && !(forWomen && t.role === "gents"));
  const exact = people.filter((t) => t.done >= MIN_DONE);
  if (exact.length) return exact;
  return people.filter((t) => t.catDone >= CAT_MIN_DONE).map((t) => ({ ...t, done: t.catDone }));
}
async function allocationTiers(centerId: string, svc: any, date: string) {
  const q = await qualifiedStylists(centerId, svc);
  if (!q.length) return [];
  const day = Number(date.replace(/-/g, "")) || 0;
  const rotate = <T,>(l: T[]) => { const k = l.length ? day % l.length : 0; return [...l.slice(k), ...l.slice(0, k)]; };
  const tiers = serviceTiers(svc);
  // hair: the gents (or ladies) specialists first, then unisex, then anyone else who has done it. Rotated daily.
  if (tiers) {
    const order = [...tiers, "__rest"];
    return order.map((role) => rotate(q.filter((t) => role === "__rest" ? !tiers.includes(t.role!) : t.role === role)
      .sort((a, b) => b.done - a.done))).filter((l) => l.length);
  }
  return [rotate([...q].sort((a, b) => b.done - a.done))];
}
/** Open one Zenoti booking per candidate stylist and give each time to the first stylist (in tier order) who is free then. */
async function autoSlots(row: { center_id: string; guest_id: string; service_id: string; date: string }, tiers: { id: string; name: string }[][]) {
  const flat = tiers.flat().slice(0, 10);
  const res = await Promise.allSettled(flat.map(async (t) => {
    const b = await openBooking({ ...row, therapist_gender: 0, therapist_id: t.id });
    return { t, b, s: await slotsFor(b) };
  }));
  const alloc: Record<string, { b: string; t: string; n: string }> = {};
  let next: string | null = null;
  for (const r of res) {
    if (r.status !== "fulfilled") { console.error("auto slot", String((r as any).reason)); continue; }
    const { t, b, s } = r.value;
    for (const time of s.slots) if (!alloc[time]) alloc[time] = { b, t: t.id, n: t.name };
    if (s.next_available_day && (!next || s.next_available_day < next)) next = s.next_available_day;
  }
  const ok = res.some((r) => r.status === "fulfilled");
  return ok ? { alloc, slots: Object.keys(alloc).sort(), next_available_day: Object.keys(alloc).length ? row.date : next } : null;
}

// ---------------------------------------------------------------- guests
// Zenoti stores phone country as its own country id. India's id is looked up once from the centers' country,
// else from ZENOTI_INDIA_COUNTRY_ID, else Zenoti's usual id for India (95).
function indiaCountryId(center: any): number {
  const env = Number(Deno.env.get("ZENOTI_INDIA_COUNTRY_ID") ?? "");
  if (env) return env;
  const c = Number(center?.country_id ?? "");
  return c || 95;
}

async function findOrCreateGuest(center: any, p: { first_name: string; last_name: string; phone: string; email: string; gender?: number }) {
  const local = p.phone.slice(-10);
  // 1) search by phone, then by email
  for (const q of [`phone=${encodeURIComponent(local)}`, p.email ? `email=${encodeURIComponent(p.email)}` : ""]) {
    if (!q) continue;
    try {
      const d = await z("GET", `/v1/guests/search?center_id=${center.id}&${q}`);
      // Zenoti's phone search is fuzzy (9999999999 also finds 99999999997), so only reuse an exact match.
      const g = (d?.guests ?? []).find((x: any) => {
        if (q.startsWith("email=")) return String(x?.personal_info?.email ?? "").toLowerCase() === p.email.toLowerCase();
        const n = String(x?.personal_info?.mobile_phone?.number ?? "").replace(/\D/g, "");
        return n.length >= 10 && n.slice(-10) === local && (n.length === 10 || n === "91" + local || n === "0" + local);
      });
      if (g?.id) return g.id as string;
    } catch (e) { if (!(e instanceof ZenotiError && e.status === 404)) throw e; }
  }
  // 2) create
  const d = await z("POST", "/v1/guests", {
    center_id: center.id,
    personal_info: {
      first_name: p.first_name,
      last_name: p.last_name || ".",
      email: p.email || null,
      mobile_phone: { country_code: indiaCountryId(center), number: local },
      gender: p.gender ?? 0, // Zenoti requires it for new guests: 1 = male, 0 = female
    },
  });
  const id = d?.id ?? d?.guest?.id;
  if (!id) throw new ZenotiError(500, "Could not create the guest.", d);
  return id as string;
}

// ---------------------------------------------------------------- bookings
async function openBooking(row: { center_id: string; guest_id: string; service_id: string; date: string; therapist_gender: number; therapist_id?: string | null }, onlyCatalog = true) {
  const item: any = { item: { id: row.service_id } };
  // Zenoti rejects a therapist without a gender ("gender is mandatory"); 0 = any
  if (row.therapist_id) item.therapist = { id: row.therapist_id, Gender: row.therapist_gender || 0 };
  else if (row.therapist_gender) item.therapist = { Gender: row.therapist_gender };
  const d = await z("POST", "/v1/bookings?is_double_booking_enabled=false", {
    center_id: row.center_id,
    date: row.date,
    is_only_catalog_employees: onlyCatalog,
    guests: [{ id: row.guest_id, items: [item] }],
  });
  const id = d?.id ?? d?.booking_id;
  if (!id) throw new ZenotiError(500, "Could not open a booking.", d);
  return id as string;
}

async function slotsFor(bookingId: string) {
  const d = await z("GET", `/v1/bookings/${bookingId}/slots?check_future_day_availability=true`);
  const raw: any[] = d?.slots ?? d?.Slots ?? [];
  const slots = raw
    .filter((s) => (s.Available ?? s.available) !== false)
    .map((s) => String(s.Time ?? s.time))
    .filter((t) => SLOT_RE.test(t.slice(0, 19)))
    .map((t) => t.slice(0, 19));
  const next = d?.next_available_day ?? d?.NextAvailableDay ?? null;
  return { slots, next_available_day: next ? String(next).slice(0, 10) : null };
}

const refRow = async (ref: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(ref)) throw notFound();
  const [r] = await sql`select * from api_zenoti_booking where ref = ${ref}`;
  if (!r) throw notFound("This booking has expired. Please start again.");
  if (Date.now() - new Date(r.created_at).getTime() > 2 * 3600_000) throw bad({ detail: "This booking has expired. Please start again." });
  return r;
};


// ---------------------------------------------------------------- spam protection
const CODE_TTL_MIN = 10;          // a code works for 10 minutes
const VERIFIED_FOR_MIN = 45;      // after a correct code, the number may book for 45 minutes without a new code
const MAX_CODES_PER_PHONE_HOUR = 3;
const MAX_CODES_PER_IP_HOUR = 8;
const MAX_WRONG_TRIES = 5;
const MAX_CONFIRMED_PER_PHONE_DAY = 2;

/** Numbers that are clearly made up: one digit repeated, long runs, or counting sequences. */
export function fakeNumber(d: string): boolean {
  if (new Set(d).size <= 2) return true;                 // 9999999999, 9898989898
  if (/(\d)\1{7,}/.test(d)) return true;                // eight or more of the same digit in a row (real "fancy" numbers like 9387333333 still pass)
  const up = "01234567890123456789", down = "98765432109876543210";
  if (up.includes(d) || down.includes(d)) return true;   // 6789012345, 9876543210
  if (up.includes(d.slice(1)) || down.includes(d.slice(1))) return true; // 7123456789
  return false;
}

const sha = async (s: string) => {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
};
const clientIp = (req: Request) =>
  (req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for")?.split(",")[0] || "unknown").trim();
const ipHash = async (req: Request) => (await sha(`${clientIp(req)}|jajis-booking`)).slice(0, 32);
const codeHash = (phone: string, code: string) => sha(`${phone}:${code}:jajis-booking-code`);

function phoneFrom(d: Record<string, any>) {
  const digits = String(d.phone ?? "").replace(/\D/g, "").replace(/^(91|0)(?=[6-9]\d{9}$)/, "");
  if (!/^[6-9]\d{9}$/.test(digits)) throw bad({ phone: "Please enter a valid 10-digit mobile number." });
  if (fakeNumber(digits)) throw bad({ phone: "Please enter your real mobile number. We send a code to it on WhatsApp." });
  return digits;
}

/** True when this number entered a correct code within the last VERIFIED_FOR_MIN minutes. */
async function phoneVerified(phone: string) {
  const [r] = await sql`select 1 from api_booking_code where phone = ${phone} and verified_at > now() - make_interval(mins => ${VERIFIED_FOR_MIN}) limit 1`;
  return Boolean(r);
}

async function checkCode(phone: string, code: string) {
  if (await phoneVerified(phone)) return;
  const c = String(code ?? "").replace(/\D/g, "");
  if (!/^\d{6}$/.test(c)) throw bad({ code: "Please enter the 6-digit code we sent you on WhatsApp." });
  const [row] = await sql`select id, code_hash, tries, expires_at < now() as expired from api_booking_code
                          where phone = ${phone} and verified_at is null order by id desc limit 1`;
  if (!row) throw bad({ code: "Please ask for a code first." });
  if (row.expired) throw bad({ code: "That code has expired. Please ask for a new one." });
  if (row.tries >= MAX_WRONG_TRIES) throw bad({ code: "Too many wrong tries. Please ask for a new code." });
  if (row.code_hash !== await codeHash(phone, c)) {
    await sql`update api_booking_code set tries = tries + 1 where id = ${row.id}`;
    throw bad({ code: "That code is not right. Please check WhatsApp and try again." });
  }
  await sql`update api_booking_code set verified_at = now() where id = ${row.id}`;
}

// Phone shown to the client in the confirmation ("to change or cancel, call ...").
const SALON_PHONE: Record<string, string> = {
  "2aafbfba-1e55-42bd-8c9b-4407b2b2595c": "+91 79029 06906", // RP Mall
  "d7373576-5519-4cb4-a344-8616e6dcbae2": "+91 97440 12345", // Polayathodu
  "b91d5d8c-8353-4c83-b024-dc26a7e26249": "+91 70346 24625", // Karunagappally
  "4733307c-c100-4923-8034-4b4cacef1249": "+91 92072 09207", // Trivandrum
};
async function alertBooking(r: any) {
  const at = r.slot_time ? new Date(`${String(r.slot_time).slice(0, 19)}+05:30`) : null;
  const fmt = (o: Intl.DateTimeFormatOptions) => at ? at.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", ...o }) : String(r.date).slice(0, 10);
  const when = fmt({ weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const name = [r.first_name, r.last_name].filter(Boolean).join(" ");
  const service = r.duration ? `${r.service_name} (${r.duration} min)` : r.service_name;
  const price = r.price === null || r.price === undefined ? "Ask at the salon" : `From ₹${Number(r.price).toLocaleString("en-IN")}`;
  const stylist = r.therapist_name || "Any available stylist";
  // 1) the client
  try {
    const res = await sendTemplate(r.phone, WA.bookingConfirmed, [
      r.first_name || "there", r.center_name, service, stylist,
      fmt({ weekday: "long", day: "numeric", month: "long", year: "numeric" }),
      at ? fmt({ hour: "numeric", minute: "2-digit" }).toUpperCase() : "-",
      `${price} (pay at the salon)`, SALON_PHONE[r.center_id] ?? "+91 79029 06906",
    ]);
    if (!res.ok) console.error("client booking confirmation failed", res.error);
  } catch (e) { console.error("client booking confirmation failed", String(e)); }
  // 2) owners / branch alert numbers: a full copy
  try {
    const rows = await sql`select phone from api_booking_alert_number where active and (center_id is null or center_id = ${r.center_id})`;
    const nums = [...new Set([...rows.map((x: any) => String(x.phone)), ...adminNumbers()])];
    for (const n of nums) {
      const res = await sendTemplate(n, WA.bookingCopy, [name, `+91 ${r.phone}`, r.center_name, service, stylist, when, price]);
      if (!res.ok) await sendTemplate(n, WA.bookingAlert, [r.center_name, r.therapist_name ? `${r.service_name} · with ${r.therapist_name}` : r.service_name, name, `+91 ${r.phone}`, when]);
    }
  } catch (e) { console.error("booking alert failed", String(e)); }
}

function checkDate(d: unknown) {
  const s = String(d ?? "");
  if (!DATE_RE.test(s) || isNaN(Date.parse(s))) throw bad({ detail: "Please choose a valid date." });
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  if (s < today) throw bad({ detail: "Please choose today or a later date." });
  const max = new Date(Date.now() + 5.5 * 3600_000 + (BOOK_DAYS_AHEAD - 1) * 86400_000).toISOString().slice(0, 10);
  if (s > max) throw bad({ detail: `Online bookings are open for the next ${BOOK_DAYS_AHEAD} days. For later dates, please call the salon.` });
  return s;
}

// ---------------------------------------------------------------- routes
export function zenotiRoutes(route: RouteFn) {
  route("/booking/status", { GET: () => json({ configured: zenotiConfigured() }) }, { noAuth: true });

  route("/booking/centers", { GET: async () => {
    try { return json({ centers: (await centers()).map(({ country_id: _c, ...c }) => c) }); }
    catch (e) { friendly(e, "Could not load the salons."); }
  } }, { noAuth: true });

  route("/booking/centers/:id/services", { GET: async ({ params }) => {
    if (!ID_RE.test(params.id)) throw notFound();
    const c = (await centers().catch((e) => friendly(e, "Could not load the salons."))).find((x) => x.id === params.id);
    if (!c) throw notFound("Salon not found.");
    try { return json({ services: await services(c.id) }); }
    catch (e) { friendly(e, "Could not load the services."); }
  } }, { noAuth: true });

  route("/booking/centers/:id/services/:sid/stylists", { GET: async ({ params }) => {
    if (!ID_RE.test(params.id) || !ID_RE.test(params.sid)) throw notFound();
    try {
      const svc = (await services(params.id)).find((s) => s.id === params.sid);
      if (!svc) throw notFound("Service not found.");
      return json({ stylists: (await qualifiedStylists(params.id, svc)).map(({ id, name, gender }) => ({ id, name, gender })) });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      console.error("stylists", String(e));
      return json({ stylists: [] }); // the customer can still book "any stylist"
    }
  } }, { noAuth: true });

  // Step 1 of the customer details: prove the mobile number with a WhatsApp code.
  route("/booking/code", { POST: async ({ req, body }) => {
    const d = await body();
    const phone = phoneFrom(d);
    if (await phoneVerified(phone)) return json({ verified: true });
    const ip = await ipHash(req);
    const [{ byPhone, byIp, last }] = await sql`select
        count(*) filter (where phone = ${phone})::int as "byPhone",
        count(*) filter (where ip_hash = ${ip})::int as "byIp",
        max(created_at) filter (where phone = ${phone}) as last
      from api_booking_code where created_at > now() - interval '1 hour' and (phone = ${phone} or ip_hash = ${ip})`;
    if (last && Date.now() - new Date(last).getTime() < 45_000) throw new HttpError(429, { detail: "We just sent a code. Please wait a moment before asking again." });
    if (byPhone >= MAX_CODES_PER_PHONE_HOUR || byIp >= MAX_CODES_PER_IP_HOUR) throw new HttpError(429, { detail: "Too many code requests. Please try again later or call the salon." });
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
    const sent = await sendAuthCode(phone, WA.bookingCode, code);
    if (!sent.ok) {
      console.error("booking code not sent", sent.error);
      throw new HttpError(502, { detail: "We couldn't send a WhatsApp code to that number. Please check it's on WhatsApp, or call the salon to book." });
    }
    await sql`insert into api_booking_code (phone, code_hash, ip_hash, expires_at)
              values (${phone}, ${await codeHash(phone, code)}, ${ip}, now() + make_interval(mins => ${CODE_TTL_MIN}))`;
    return json({ sent: true, expires_in: CODE_TTL_MIN * 60 });
  } }, { noAuth: true });

  route("/booking/start", { POST: async ({ body }) => {
    const d = await body();
    const errors: Record<string, string> = {};
    const first = String(d.first_name ?? "").trim().slice(0, 60);
    const last = String(d.last_name ?? "").trim().slice(0, 60);
    const email = String(d.email ?? "").trim().toLowerCase().slice(0, 254);
    let phoneDigits = "";
    try { phoneDigits = phoneFrom(d); } catch (e) { Object.assign(errors, (e as HttpError).body as object); }
    if (!first) errors.first_name = "Please enter your name.";
    if (email && !EMAIL_RE.test(email)) errors.email = "Please enter a valid email.";
    if (Object.keys(errors).length) throw bad(errors);
    await checkCode(phoneDigits, d.code);
    const date = checkDate(d.date);
    const gender = [0, 1, 2].includes(Number(d.therapist_gender)) ? Number(d.therapist_gender) : 0;
    const therapistId = d.therapist_id ? String(d.therapist_id) : "";
    if (therapistId && !ID_RE.test(therapistId)) throw bad({ detail: "Please choose a stylist again." });
    const centerId = String(d.center_id ?? ""), serviceId = String(d.service_id ?? "");
    if (!ID_RE.test(centerId) || !ID_RE.test(serviceId)) throw bad({ detail: "Please choose a salon and a service." });

    // abuse guards: starts per number per hour, confirmed bookings per number per day
    const [{ n, booked }] = await sql`select count(*)::int n, count(*) filter (where status = 'confirmed')::int booked
      from api_zenoti_booking where phone = ${phoneDigits} and created_at > now() - interval '24 hours'
        and (status = 'confirmed' or created_at > now() - interval '1 hour')`;
    if (booked >= MAX_CONFIRMED_PER_PHONE_DAY) throw new HttpError(429, { detail: "You already have 2 appointments booked today from this number. To book more, please call the salon." });
    if (n >= 10) throw new HttpError(429, { detail: "Too many attempts. Please try again later or call the salon." });

    try {
      const center = (await centers()).find((x) => x.id === centerId);
      if (!center) throw bad({ detail: "Salon not found." });
      const svc = (await services(center.id)).find((s) => s.id === serviceId);
      if (!svc) throw bad({ detail: "That service is not available at this salon." });
      // guest gender (needed by Zenoti for new guests): what the customer chose, else guessed from the service
      const gg = String(d.guest_gender ?? "").toLowerCase();
      const svcMale = /men|gents|beard|shave|boys/i.test(`${svc.category} ${svc.name} ${svc.for_whom ?? ""}`) && !/women|ladies|girls/i.test(`${svc.category} ${svc.name}`);
      const guestGender = gg === "male" ? 1 : gg === "female" ? 0 : svcMale ? 1 : 0;
      const guestId = await findOrCreateGuest(center, { first_name: first, last_name: last, phone: normalisePhone(phoneDigits) ?? `91${phoneDigits}`, email, gender: guestGender });
      let stylist: { id: string; name: string } | undefined;
      if (therapistId) {
        stylist = (await stylists(center.id, svc.id)).find((t) => t.id === therapistId);
        if (!stylist) throw bad({ detail: "That stylist is not available for this service. Please choose another or 'Any stylist'." });
      }
      let bookingId: string, s: { slots: string[]; next_available_day: string | null }, alloc: any = null;
      const tiers = !stylist && !gender ? await allocationTiers(center.id, svc, date).catch(() => []) : [];
      const auto = tiers.length ? await autoSlots({ center_id: center.id, guest_id: guestId, service_id: svc.id, date }, tiers) : null;
      if (auto) { alloc = auto.alloc; s = auto; bookingId = Object.values(auto.alloc)[0]?.b ?? ""; }
      else { bookingId = await openBooking({ center_id: center.id, guest_id: guestId, service_id: svc.id, date, therapist_gender: gender, therapist_id: stylist?.id ?? null }); s = await slotsFor(bookingId); }
      const [row] = await sql`insert into api_zenoti_booking
        (center_id, center_name, service_id, service_name, price, duration, guest_id, booking_id, first_name, last_name, phone, email, date, therapist_gender, therapist_id, therapist_name, status)
        values (${center.id}, ${center.name}, ${svc.id}, ${svc.name}, ${svc.price}, ${svc.duration}, ${guestId}, ${bookingId},
                ${first}, ${last}, ${phoneDigits}, ${email || null}, ${date}, ${gender}, ${stylist?.id ?? null}, ${stylist?.name ?? null}, 'started')
        returning ref`;
      if (alloc) await sql`update api_zenoti_booking set alloc = ${sql.json({ auto: true, slots: alloc })} where ref = ${row.ref}`;
      return json({ ref: row.ref, date, slots: s.slots, next_available_day: s.next_available_day });
    } catch (e) { friendly(e, "Could not check availability."); }
  } }, { noAuth: true });

  route("/booking/:ref/date", { POST: async ({ params, body }) => {
    const r = await refRow(params.ref);
    if (r.status === "confirmed") throw bad({ detail: "This appointment is already booked." });
    const date = checkDate((await body()).date);
    try {
      if (r.alloc?.auto) {
        const svc = (await services(r.center_id)).find((x) => x.id === r.service_id) ?? { id: r.service_id, name: r.service_name };
        const tiers = await allocationTiers(r.center_id, svc, date).catch(() => []);
        const auto = tiers.length ? await autoSlots({ center_id: r.center_id, guest_id: r.guest_id, service_id: r.service_id, date }, tiers) : null;
        if (auto) {
          await sql`update api_zenoti_booking set alloc = ${sql.json({ auto: true, slots: auto.alloc })}, date = ${date}, updated_at = now() where ref = ${r.ref}`;
          return json({ ref: r.ref, date, slots: auto.slots, next_available_day: auto.next_available_day });
        }
      }
      const bookingId = await openBooking({ center_id: r.center_id, guest_id: r.guest_id, service_id: r.service_id, date, therapist_gender: r.therapist_gender, therapist_id: r.therapist_id });
      const s = await slotsFor(bookingId);
      await sql`update api_zenoti_booking set booking_id = ${bookingId}, date = ${date}, alloc = null, updated_at = now() where ref = ${r.ref}`;
      return json({ ref: r.ref, date, ...s });
    } catch (e) { friendly(e, "Could not check availability."); }
  } }, { noAuth: true });

  route("/booking/:ref/confirm", { POST: async ({ params, body }) => {
    const r = await refRow(params.ref);
    if (r.status === "confirmed") return json(confirmedJson(r));
    const [{ booked }] = await sql`select count(*)::int booked from api_zenoti_booking
      where phone = ${r.phone} and status = 'confirmed' and created_at > now() - interval '24 hours'`;
    if (booked >= MAX_CONFIRMED_PER_PHONE_DAY) throw new HttpError(429, { detail: "You already have 2 appointments booked today from this number. To book more, please call the salon." });
    const d = await body();
    const slot = String(d.slot_time ?? "").slice(0, 19);
    if (!SLOT_RE.test(slot) || !slot.startsWith(String(r.date).slice(0, 10))) throw bad({ detail: "Please choose a time." });
    const notes = String(d.notes ?? "").trim().slice(0, 500);
    const pickd = r.alloc?.auto ? r.alloc.slots?.[slot] : null;
    if (r.alloc?.auto && !pickd) throw bad({ detail: "Sorry, that time is no longer free. Please choose another time." });
    if (pickd) {
      await sql`update api_zenoti_booking set booking_id = ${pickd.b}, therapist_id = ${pickd.t}, therapist_name = ${pickd.n} where ref = ${r.ref}`;
      r.booking_id = pickd.b; r.therapist_id = pickd.t; r.therapist_name = pickd.n;
    }
    try {
      const res = await z("POST", `/v1/bookings/${r.booking_id}/slots/reserve`, { slot_time: slot });
      if (res?.is_reserved === false) throw bad({ detail: "Sorry, that time was just taken. Please choose another time." });
      const conf = await z("POST", `/v1/bookings/${r.booking_id}/slots/confirm`, {
        notes: ["Booked on jajisinnovation.com", notes].filter(Boolean).join(" — "),
      });
      if (conf?.is_confirmed === false) throw bad({ detail: "Sorry, we couldn't confirm that time. Please choose another time." });
      const inv = conf?.invoice ?? {};
      const appt = inv?.items?.[0]?.appointment_id ?? inv?.appointment_id ?? conf?.appointment_id ?? null;
      const [row] = await sql`update api_zenoti_booking set status = 'confirmed', slot_time = ${slot}, notes = ${notes || null},
          invoice_id = ${inv?.invoice_id ?? inv?.id ?? null}, appointment_id = ${appt}, updated_at = now()
        where ref = ${r.ref} returning *`;
      await alertBooking(row);
      return json(confirmedJson(row));
    } catch (e) {
      await sql`update api_zenoti_booking set status = 'failed', error = ${String((e as any)?.detail ?? (e as any)?.message ?? e).slice(0, 500)}, updated_at = now() where ref = ${r.ref}`.catch(() => {});
      if (e instanceof ZenotiError && /slot|available|reserv/i.test(e.detail)) throw bad({ detail: "Sorry, that time is no longer free. Please choose another time." });
      friendly(e, "Could not confirm the appointment.");
    }
  } }, { noAuth: true });

  // admin: see website bookings
  route("/admin/website-bookings", { GET: async ({ user }) => {
    if (!user?.is_staff) throw new HttpError(user ? 403 : 401, { detail: "Admins only." });
    const rows = await sql`select * from api_zenoti_booking order by created_at desc limit 200`;
    return json({ configured: zenotiConfigured(), bookings: rows.map((r) => ({ ...confirmedJson(r), status: r.status, error: r.error, created_at: iso(r.created_at) })) });
  } });

  // admin: website service menu. Listing also adds any Zenoti service that is not in the list yet (switched off).
  const staffOnly = (user: User | null) => { if (!user?.is_staff) throw new HttpError(user ? 403 : 401, { detail: "Admins only." }); };
  route("/admin/salon-services", { GET: async ({ user }) => {
    staffOnly(user);
    const prices = new Map<string, { price: number | null; centers: string[] }>();
    let zenotiError: string | null = null;
    try {
      const names = new Map<string, string>();
      for (const c of await centers()) {
        for (const s of await rawServices(c.id)) {
          const p = prices.get(s.id) ?? { price: zPrice(s), centers: [] };
          p.centers.push(c.name.replace(/^Jaji's /, "").replace(/, .*$/, ""));
          prices.set(s.id, p);
          names.set(s.id, s.name);
        }
      }
      const known = new Set((await sql`select zenoti_service_id from api_salon_service where zenoti_service_id is not null`).map((r) => r.zenoti_service_id));
      for (const [sid, zname] of names) {
        if (known.has(sid)) continue;
        await sql`insert into api_salon_service (zenoti_name, zenoti_service_id, name, category, show_online, sort, note)
          values (${zname}, ${sid}, ${prettyName(zname)}, 'Other services', false, 999999, 'New in Zenoti')
          on conflict do nothing`;
      }
    } catch (e) { zenotiError = e instanceof ZenotiError || e instanceof HttpError ? "Zenoti is not responding, so prices and branches are not shown." : String(e); }
    cache.delete("menu");
    const rows = await sql`select * from api_salon_service order by sort, name`;
    return json({
      categories: MENU_CATEGORIES, zenoti_error: zenotiError,
      services: rows.map((r) => ({
        id: r.id, zenoti_name: r.zenoti_name, name: r.name, category: r.category, for_whom: r.for_whom, description: r.description,
        duration_min: r.duration_min, show_online: r.show_online, price_from: r.price_from, units_12m: r.units_12m, note: r.note,
        price: prices.get(r.zenoti_service_id)?.price ?? null, price_online: r.price_online == null ? null : Number(r.price_online), centers: prices.get(r.zenoti_service_id)?.centers ?? [],
        in_zenoti: zenotiError ? null : prices.has(r.zenoti_service_id), updated_at: iso(r.updated_at), updated_by: r.updated_by,
      })),
    });
  } });

  route("/admin/salon-services/:id", { PATCH: async ({ user, params, body }) => {
    staffOnly(user);
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw notFound();
    const d = await body();
    const [cur] = await sql`select * from api_salon_service where id = ${id}`;
    if (!cur) throw notFound("Service not found.");
    const txt = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
    const next = {
      show_online: "show_online" in d ? Boolean(d.show_online) : cur.show_online,
      price_from: "price_from" in d ? Boolean(d.price_from) : cur.price_from,
      name: "name" in d ? txt(d.name, 120) : cur.name,
      category: "category" in d ? txt(d.category, 60) : cur.category,
      for_whom: "for_whom" in d ? (txt(d.for_whom, 40) || null) : cur.for_whom,
      description: "description" in d ? (txt(d.description, 600) || null) : cur.description,
      price_online: "price_online" in d ? (d.price_online === null || d.price_online === "" ? null : Number(d.price_online)) : cur.price_online,
      duration_min: "duration_min" in d ? (d.duration_min === null || d.duration_min === "" ? null : Number(d.duration_min)) : cur.duration_min,
    };
    if (!next.name) throw bad({ name: "Please enter a name." });
    if (next.price_online !== null && (!Number.isFinite(next.price_online) || next.price_online <= 0 || next.price_online > 500000)) throw bad({ price_online: "Please enter a valid price." });
    if (!MENU_CATEGORIES.includes(next.category)) throw bad({ category: "Please choose a category from the list." });
    if (next.duration_min !== null && (!Number.isInteger(next.duration_min) || next.duration_min < 5 || next.duration_min > 600)) throw bad({ duration_min: "Duration must be 5–600 minutes." });
    const [row] = await sql`update api_salon_service set show_online = ${next.show_online}, price_from = ${next.price_from}, name = ${next.name},
        category = ${next.category}, for_whom = ${next.for_whom}, description = ${next.description}, duration_min = ${next.duration_min}, price_online = ${next.price_online},
        updated_at = now(), updated_by = ${user!.username}
      where id = ${id} returning id, show_online`;
    cache.delete("menu");
    return json(row);
  } });

  // admin: stylist roles used for "Any stylist" bookings, and whether each one can be booked online in Zenoti
  route("/admin/stylists", { GET: async ({ user }) => {
    staffOnly(user);
    const cs = await centers().catch(() => [] as any[]);
    const online = new Map<string, Set<string>>(); // center -> normalised names switched on in Zenoti
    let zenotiError: string | null = null;
    const probe = await sql`select zenoti_service_id from api_salon_service where show_online and zenoti_service_id is not null
      and category in ('Men''s Hair','Women''s Hair','Threading','Facials','Hair Colour','Hands & Feet') order by units_12m desc nulls last limit 8`;
    for (const c of cs) {
      const set = new Set<string>();
      for (const p of probe as any[]) {
        try { for (const t of await stylists(c.id, p.zenoti_service_id)) { const n = normName(t.name); set.add(n); for (const w of n.split(" ")) if (w.length >= 3) set.add(w); } }
        catch { zenotiError = "Some Zenoti checks failed, so 'online' may be incomplete."; }
      }
      online.set(c.id, set);
    }
    const rows = await sql`select * from api_stylist_role where center_id = any(${cs.map((c) => c.id)}) order by center_id, active desc, total desc`;
    return json({
      zenoti_error: zenotiError, days_ahead: BOOK_DAYS_AHEAD,
      centers: cs.map((c) => ({ id: c.id, name: c.name })),
      stylists: rows.map((r: any) => {
        const n = normName(r.staff_name), set = online.get(r.center_id);
        return { center_id: r.center_id, staff_name: r.staff_name, role: r.role, role_locked: r.role_locked, active: r.active,
          gents_hair: r.gents_hair, ladies_hair: r.ladies_hair, total: r.total, last_billed: r.last_billed ? String(r.last_billed).slice(0, 10) : null,
          online: set ? (set.has(n) || n.split(" ").some((w) => w.length >= 3 && set.has(w))) : null };
      }),
    });
  } });
  route("/admin/stylists/role", { POST: async ({ user, body }) => {
    staffOnly(user);
    const d = await body();
    if (!["gents", "ladies", "unisex", "beauty", "skin"].includes(d.role)) throw bad({ role: "Choose a role." });
    const rows = await sql`update api_stylist_role set role = ${d.role}, role_locked = true, updated_at = now()
      where center_id = ${String(d.center_id ?? "")} and staff_name = ${String(d.staff_name ?? "")} returning staff_name`;
    if (!rows.length) throw notFound("Stylist not found.");
    return json({ ok: true });
  } });

  route("/admin/salon-services-bulk", { POST: async ({ user, body }) => {
    staffOnly(user);
    const d = await body();
    const ids = (Array.isArray(d.ids) ? d.ids : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 500);
    if (!ids.length) throw bad({ detail: "No services chosen." });
    const rows = await sql`update api_salon_service set show_online = ${Boolean(d.show_online)}, updated_at = now(), updated_by = ${user!.username}
      where id = any(${ids}) returning id`;
    cache.delete("menu");
    return json({ updated: rows.length });
  } });
}

function confirmedJson(r: any) {
  return {
    ref: r.ref, status: r.status,
    center: r.center_name, service: r.service_name, price: r.price === null ? null : Number(r.price), duration: r.duration,
    stylist: r.therapist_name ?? null,
    date: String(r.date).slice(0, 10), slot_time: r.slot_time,
    name: `${r.first_name} ${r.last_name ?? ""}`.trim(), phone: r.phone, email: r.email,
    appointment_id: r.appointment_id, invoice_id: r.invoice_id,
  };
}
