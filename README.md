# Jaji's backend (Supabase)

Backend for www.jajisinnovation.com. It replaced the old Django backend that ran on Railway.

| Part | Where it runs |
|---|---|
| API (`supabase/functions/api`) | Supabase Edge Function `api` in project **JAJIS CARE** (`rbsuzvgvkprmfxagykhv`), schema `website` |
| Database | Supabase Postgres (same tables as the old Django app) |
| Admin panel (`admin/`) | Vercel project `jajis-admin` → https://jajis-admin.vercel.app |
| Images | Cloudinary |
| Payments / email | Razorpay / Brevo |

API base URL: `https://rbsuzvgvkprmfxagykhv.supabase.co/functions/v1/api/`

## Deploying the API

```bash
npm i -g supabase
supabase login
supabase link --project-ref rbsuzvgvkprmfxagykhv
```

Since the Supabase merge (Dec 2026) the API lives in **JAJIS CARE** next to other apps, so its tables are in the
`website` schema, not `public`. The `api` and `feeds` functions there are deployed as a small wrapper
(`patch.ts` + `index.ts`) that:

- points `SUPABASE_DB_URL` at the same database with `search_path=website,public,extensions`, and
- reads this app's settings (Razorpay, Brevo, Cloudinary, CORS…) from the locked table `website_private.config`,

then imports this repo's code from GitHub at a pinned commit. To ship a change: push it here, then redeploy the
wrapper with the new commit SHA in its `import(...)` line. Do **not** run `supabase functions deploy api` from this
folder against JAJIS CARE: that would replace the wrapper and the API would look for its tables in `public`.

`--no-verify-jwt` is required: the website and admin send their own `Authorization: Token …` header.

## Secrets (set in Supabase → Edge Functions → Secrets, never in this repo)

`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (optional), `BREVO_API_KEY`,
`DEFAULT_FROM_EMAIL`, `ADMIN_NOTIFY_EMAIL`, `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`,
`CLOUDINARY_API_SECRET`, `CORS_ALLOWED_ORIGINS` (optional). `SUPABASE_DB_URL` is provided by Supabase.

## Files

- `index.ts` – router and public routes (pages, forms, accounts, shop, payments, orders)
- `shop.ts` – cart, wishlist, orders, Razorpay
- `admin.ts` – staff-only admin API
- `email.ts` – email templates (Brevo)
- `util.ts`, `db.ts`, `validate.ts` – helpers, CORS, token auth, Django-compatible password hashing
- `supabase/migrations/` – extra table for OTP brute-force protection

## WhatsApp order alerts (Meta WhatsApp Cloud API)
Off until these Supabase secrets exist: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ADMIN_NUMBERS` (comma-separated).
Optional: `WHATSAPP_ORDER_TEMPLATE` (order_confirmation), `WHATSAPP_ADMIN_TEMPLATE` (new_order_alert), `WHATSAPP_SHIPPED_TEMPLATE` (order_shipped), `WHATSAPP_TEMPLATE_LANG` (en).
Sent when an order becomes paid (customer + staff) and when staff mark it shipped. Test from Admin → Email & WhatsApp.

Deploy note: the live `api` function is a one-line entry that imports `supabase/functions/api/index.ts` from a pinned commit on GitHub; to ship a change, push and redeploy with the new commit hash.

## Express (guest) checkout
Shoppers without an account keep their cart in the browser (`/variants/lookup` refreshes prices), then `POST /guest/checkout`
with name, email, mobile, address and items. The server creates a private `guest_…` user (unusable password), its address and
cart, and returns the Razorpay payload plus a guest token; the normal `/payment/verify`, emails, WhatsApp and admin flows then apply.
Guest records don't block sign-up or password reset for the same email. Admin shows them as "guest".

## Order desk (staff link)
`admin/staff.html` → https://jajis-admin.vercel.app/staff.html. Order-desk logins (table `api_order_staff`, created in
Admin → Staff logins) can only list paid orders, open one, and move it New → Packing → Shipped → Delivered (`/staff/*` routes in
`staff.ts`). Every change is logged in `api_order_status_log` with who did it and an optional note (courier / tracking no.).
Shipped sends the customer the `order_shipped` WhatsApp. Admin accounts can use the desk too.
