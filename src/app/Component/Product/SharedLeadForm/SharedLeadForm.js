"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { gtag_report_conversion } from "../../../GoogleTracking";
import { checkLead } from "../../../../lib/leadQuality";
import { normalizeIndianMobile } from "../../../../lib/phone";
import { LEAD_WEBHOOK_URL } from "../../../../lib/leadWebhook";
import { getLeadContext } from "../../../../lib/leadAttribution";

// ── Blocklists (also enforced server-side in Make.com scenario) ──────────────
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "mailinator.com","tempmail.com","10minutemail.com","guerrillamail.com",
  "yopmail.com","trashmail.com","fakeinbox.com","throwawaymail.com",
  "getnada.com","maildrop.cc","sharklasers.com","discard.email",
  "tempinbox.com","mintemail.com","spam4.me","mohmal.com","dispostable.com",
  "tempmailo.com","emailondeck.com","mailnesia.com","tempr.email",
]);
const ROLE_EMAIL_PREFIXES = new Set([
  "admin","administrator","test","noreply","no-reply","webmaster",
  "postmaster","root","abuse","spam","demo",
  // NOTE: "info", "support", "help", "user" removed — common in Indian B2B
]);
const FAKE_NAME_BLOCKLIST = new Set([
  "test","asdf","abc","abcd","qwerty","admin","user","name","demo",
  "xxx","aaa","anonymous","noname","fake","null","undefined",
]);
const FAKE_PHONE_BLOCKLIST = new Set([
  "9999999999","8888888888","7777777777","6666666666","1234567890",
  "9876543210","0000000000","1111111111","9090909090","9123456789",
]);
const NAME_RE   = /^[A-Za-z][A-Za-z .'-]{1,59}$/;
const EMAIL_RE  = /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/;
const MOBILE_RE = /^[6-9]\d{9}$/;

// ── TESTING FLAG ──────────────────────────────────────────────
// true  → only TeleCRM fires; Make.com/Web3Forms/gtag are SKIPPED
// false → all 5 triggers fire normally (production behavior)
const TELECRM_ONLY_TEST = false;
// ── SMS_ONLY_TEST FLAG ────────────────────────────────────────
// true  → ONLY Ojiva SMS fires; TeleCRM / Make.com /
//         Web3Forms / GA & Meta & OAI pixels are ALL skipped.
//         The success screen still shows and the form still resets.
// false → normal production behaviour (all sends fire).
const SMS_ONLY_TEST = false;
const OJIVA_SMS_ENDPOINT = '/api/send-sms.php';
// ──────────────────────────────────────────────────────────────

// ── All constants BEFORE any function that references them ────────────────────
const MAKE_URL      = LEAD_WEBHOOK_URL; // n8n (was Make.com)
const W3F_KEY       = "f51b2c3b-8f16-4d07-b40d-ec3d342fa530";
const FETCH_TIMEOUT = 7000;            // 7s per endpoint attempt

// ── Fetch with timeout to avoid hanging submissions ───────────────────────────
const fetchWithTimeout = (url, options, ms = FETCH_TIMEOUT) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(timer));
};

const TELECRM_TOKEN = '9a518e10-1d74-485d-ac8e-479f37d5c4bf1782817303004:3abb1a1f-2527-49e0-a4a9-ec7361c2b4a6';
const TELECRM_API   = 'https://next-api.telecrm.in/enterprise/6a3cfd845aaa3fd96c26da19/autoupdatelead';
// OpenAI Ads Measurement — browser-only conversion event.
// Fires 'lead_created' (type: customer_action) when a validated lead is captured. Pixel is initialized
// in src/app/layout.js. Silent no-op if the SDK failed to load.
function fireOaiConversion() {
  try {
    if (typeof window !== "undefined" && window.oaiq) {
      window.oaiq("measure", "lead_created", { type: "customer_action" }, {
        event_id: `lead_${Date.now()}_${Math.random().toString(36).slice(2,8)}`,
      });
    }
  } catch (_) {}
}

// Reads first-touch attribution captured on landing (see src/app/layout.js).
// Returns {utm_source, utm_medium, utm_campaign, source} or {} if unavailable.
function getAttribution() {
  try {
    if (typeof window === 'undefined') return {};
    var raw = sessionStorage.getItem('a2z_attribution');
    if (!raw) return {};
    var a = JSON.parse(raw);
    var parts = [];
    if (a.ai_source) parts.push('AI:' + a.ai_source);
    else if (a.utm_source) parts.push(a.utm_source);
    else if (a.referrer) parts.push('ref:' + a.referrer);
    if (a.utm_medium)   parts.push(a.utm_medium);
    if (a.utm_campaign) parts.push(a.utm_campaign);
    if (a.gclid)   parts.push('gclid');
    if (a.fbclid)  parts.push('fbclid');
    if (a.msclkid) parts.push('msclkid');
    if (a.oai_click_id) parts.push('oai');
    if (a.landing) parts.push('landing:' + a.landing);
    return {
      utm_source:   String(a.utm_source   || '').slice(0, 100),
      utm_medium:   String(a.utm_medium   || '').slice(0, 100),
      utm_campaign: String(a.utm_campaign || '').slice(0, 100),
      source:       parts.filter(Boolean).join(' | ').slice(0, 250),
    };
  } catch (_) { return {}; }
}

// Ojiva Nexus SMS — POSTs {name, phone} to /send-sms.php on the same origin.
// The PHP proxy hides the X-API-Key from the browser and forwards the
// DLT-approved template SMS (with {#alp#} replaced by the lead's first name)
// to Ojiva Nexus. Fire-and-forget with keepalive; silent on network errors.
function fireOjivaSMS(name, phone) {
  const p = String(phone || '').replace(/\D/g, '');
  if (!p) return;
  fetch(OJIVA_SMS_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name || '', phone: p }),
    keepalive: true,
  }).then(r => r.text()).then(t => console.log('[Ojiva SMS]', t))
    .catch(e => console.error('[Ojiva SMS] error:', e));
}

function fireTeleCRM(name, phone, email, company, service, message, extras) {
  let p = String(phone || '').replace(/\D/g, '');
  if (p.length === 13 && p.startsWith('091')) p = p.slice(3);
  if (p.length === 12 && p.startsWith('91'))  p = p.slice(2);
  if (p.length === 11 && p.startsWith('0'))   p = p.slice(1);
  if (p.length !== 10 || !/^[6-9]/.test(p)) return;
  const cleanEmail = String(email || '').trim().toLowerCase() || `${p}@lead.a2zsms.in`;
  const fields = {
    name: String(name || '').trim() || 'Unknown',
    phone: p,
    email: cleanEmail,
  };
  const c = String(company || '').trim();
  const s = String(service || '').trim();
  const m = String(message || '').trim();
  if (c) fields.company_name       = c;
  if (s) fields.service_interested = s;
  if (m) fields.remark             = m;
  // Quality-signal fields (populated by leadQuality checkLead).
  // NOTE: TeleCRM's "Tags" Tag-type field silently rejects a lead when sent
  // as an array of arbitrary strings — do NOT add fields.tags without figuring
  // out the correct format (likely tag IDs from a predefined list).
  if (extras && typeof extras.priority === 'number') fields.priority = extras.priority;
  if (extras && extras.subject) fields.subject = String(extras.subject).slice(0, 250);
  // Industry dropdown — accepts any string, but sending exact TeleCRM options
  // (E-commerce & Retail, Banking & Finance, Healthcare, Education & EdTech,
  // Travel & Hospitality, Real Estate, Logistics & Delivery, SaaS & Technology,
  // Other) makes CRM filters/segmentation work. Only FormComponent populates it.
  if (extras && extras.industry) fields.industry = String(extras.industry).slice(0, 100);
  // Attribution — first-touch UTM + AI referrer captured on landing (src/app/layout.js).
  const attr = getAttribution();
  if (attr.utm_source)   fields.utm_source   = attr.utm_source;
  if (attr.utm_medium)   fields.utm_medium   = attr.utm_medium;
  if (attr.utm_campaign) fields.utm_campaign = attr.utm_campaign;
  if (attr.source)       fields.source       = attr.source;
  const opts = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${TELECRM_TOKEN}` },
    body: JSON.stringify({ fields }),
    keepalive: true,
  };
  (async () => {
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetch(TELECRM_API, opts);
        const t = await r.text();
        console.log('[TeleCRM] response:', r.status, t);
        if (r.ok) return;
      } catch (e) {
        console.error('[TeleCRM] error:', e);
      }
      if (i === 0) await new Promise(res => setTimeout(res, 1000));
    }
  })();
}

// ── Tiny countdown timer (1-per-form, isolated state) ────────────────────────
const CountdownTimer = ({ styles }) => {
  const [time, setTime] = useState({ h: 23, m: 47, s: 12 });
  useEffect(() => {
    const t = setInterval(() => {
      setTime((p) => {
        let { h, m, s } = p;
        s--;
        if (s < 0) { s = 59; m--; }
        if (m < 0) { m = 59; h--; }
        if (h < 0) { h = 23; m = 59; s = 59; }
        return { h, m, s };
      });
    }, 1000);
    return () => clearInterval(t);
  }, []);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    <div className={styles.countdown}>
      <i className="bi bi-clock-fill"></i>
      <span>Offer expires in</span>
      <span className={styles.countdownTime}>
        {pad(time.h)}:{pad(time.m)}:{pad(time.s)}
      </span>
    </div>
  );
};

/**
 * SharedLeadForm
 *
 * Props:
 *   styles         {object}   CSS module from the parent landing page
 *   thankYouUrl    {string}   Redirect after successful submit
 *   serviceOptions {string[]} Values shown in the service <select>
 *   pageId         {string}   Identifier sent to Make.com (e.g. "rcs-landing")
 *   formId         {string}   id attr on the card wrapper (default: "get-started")
 *   urgencyText    {string}   Optional urgency strip text
 *   submitLabel    {string}   Submit button label
 *   trustItems     {object[]} Array of { icon, label } for the trust strip
 *
 * Optional (defaults keep the original behaviour on every other page):
 *   showCountdown  {boolean}  Render the countdown timer        (default true)
 *   showUrgency    {boolean}  Render the urgency + response strip (default true)
 *   showMessage    {boolean}  Render the "Your Requirement" box  (default true)
 *   formTitle      {string}   Heading above the fields
 *   formSubtitle   {string}   Line under the heading
 *   errorContact   {string}   Fallback contact shown if every send fails
 *   privacyFooter  {string}   Optional display-only text below the privacy note
 *   requireEmail   {boolean}  Email is required; when false it is optional  (default true)
 *   showCompany    {boolean}  Render the Company Name field                 (default true)
 */
const SharedLeadForm = ({
  styles,
  thankYouUrl,
  serviceOptions = [],
  pageId = "landing",
  formId = "get-started",
  urgencyText = "Only 4 free setup spots left this month",
  submitLabel = "Get My Free Demo & Pricing",
  trustItems = [
    { icon: "bi-shield-lock-fill", label: "256-bit SSL" },
    { icon: "bi-patch-check-fill", label: "Google Partner" },
    { icon: "bi-clock-fill",       label: "Reply in 2 hrs" },
  ],
  showCountdown = true,
  showUrgency = true,
  showMessage = true,
  formTitle = "Claim Your Free Demo & Pricing",
  formSubtitle = "Takes 30 seconds · No credit card · Our expert calls you back",
  privacyFooter = "",
  errorContact = "Please WhatsApp us directly at +91 84310 86185 or try again.",
  requireEmail = true,
  showCompany = true,
}) => {
  const [form, setForm] = useState({
    name: "", email: "", phone: "", company: "",
    service: "", message: "",
    website_url: "", // honeypot — never shown to users
  });
  const [errors,      setErrors]      = useState({});
  const [loading,     setLoading]     = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [agreed,      setAgreed]      = useState(false);
  const [agreeError,  setAgreeError]  = useState("");
  const [botDropped,  setBotDropped]  = useState(false); // fake success for silent drops

  const router        = useRouter();
  const mountTime     = useRef(Date.now());
  const utmRef        = useRef({});
  const isSubmitting  = useRef(false); // mutex — blocks double-clicks at ref level

  // Capture UTM / gclid / referrer once on mount
  useEffect(() => {
    if (typeof window === "undefined") return;
    // URL first, then the first-touch attribution saved in layout.js
    utmRef.current = getLeadContext(pageId);
  }, []);

  // ── Validation ──────────────────────────────────────────────────────────────
  const validate = () => {
    const errs = {};

    const name = form.name.trim();
    if (!name)                              errs.name = "Name is required";
    else if (name.length < 3)              errs.name = "At least 3 characters";
    else if (!NAME_RE.test(name))          errs.name = "Letters and spaces only";
    else if (FAKE_NAME_BLOCKLIST.has(name.toLowerCase())) errs.name = "Enter your real name";
    else if (/(.)\1{4,}/.test(name))       errs.name = "Enter your real name";

    const email = form.email.trim().toLowerCase();
    if (!email) {
      if (requireEmail)                    errs.email = "Email is required";
    }
    else if (!EMAIL_RE.test(email))        errs.email = "Enter a valid email";
    else {
      const [prefix, domain] = email.split("@");
      if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) errs.email = "Disposable emails not allowed";
      else if (ROLE_EMAIL_PREFIXES.has(prefix)) errs.email = "Use a personal or business email";
      else if (prefix.length < 2)               errs.email = "Enter a valid email";
    }

    const phone = form.phone.trim();
    if (!phone)                            errs.phone = "Phone number is required";
    else if (!MOBILE_RE.test(phone))       errs.phone = "Enter a valid 10-digit Indian mobile";
    else if (FAKE_PHONE_BLOCKLIST.has(phone)) errs.phone = "Enter a real mobile number";
    else if (/(.)\1{6,}/.test(phone))      errs.phone = "Enter a real mobile number";

    const company = form.company.trim();
    if (showCompany) {
      if (!company)                        errs.company = "Company name is required";
      else if (company.length < 2)         errs.company = "At least 2 characters";
    }

    if (!form.service)                     errs.service = "Please select a service";

    return errs;
  };


  // ── Handlers ────────────────────────────────────────────────────────────────
  const handleChange = (e) => {
    const { name, value } = e.target;
    setForm((p) => ({
      ...p,
      [name]: name === "phone" ? normalizeIndianMobile(value) : value,
    }));
    if (errors[name])  setErrors((p) => ({ ...p, [name]: "" }));
    if (submitError)   setSubmitError("");
  };

  const handleSubmit = async (e) => {
    e.preventDefault();

    // ── Block double-clicks immediately at ref level (before any state update) ──
    if (isSubmitting.current) return;
    isSubmitting.current = true;
    setLoading(true); // disable button UI instantly on every click attempt

    setSubmitError("");
    setAgreeError("");

    // Honeypot — silent drop, reset lock
    if (form.website_url) {
      isSubmitting.current = false;
      setLoading(false);
      return;
    }

    const formMs = Date.now() - mountTime.current;

    // Privacy checkbox
    if (!agreed) {
      setAgreeError("Please accept the privacy policy and terms to continue.");
      isSubmitting.current = false;
      setLoading(false);
      return;
    }

    const errs = validate();
    if (Object.keys(errs).length > 0) {
      setErrors(errs);
      isSubmitting.current = false;
      setLoading(false);
      return;
    }

    // Lead quality filter — junk/bot detection + scoring (see src/lib/leadQuality.js)
    const quality = checkLead({
      name:       form.name,
      email:      form.email,
      phone:      form.phone,
      company:    form.company,
      message:    form.message,
      formFillMs: formMs,
      honeypot:   form.website_url,
    });
    if (quality.silent) {
      console.log('[SharedLeadForm] SILENT DROP:', quality.flagReason, '— honeypot or form-filled-too-fast (< 800ms). Fake success shown, NO backend calls fired.');
      // Silent drop for honeypot / bot-fast fill — fake success shown in place.
      // No redirect: the thank-you page view is the Google Ads lead conversion,
      // so sending bots there made Google count (and bid for) bot traffic.
      isSubmitting.current = false;
      setLoading(false);
      setBotDropped(true);
      return;
    }
    if (quality.block) {
      console.log('[SharedLeadForm] BLOCKED by quality filter. Score:', quality.score, 'Reasons:', quality.reasons);
      const merged = { ...errs, ...quality.errors };
      if (!Object.keys(quality.errors).length) merged.name = "Please provide accurate details so we can help you.";
      setErrors(merged);
      isSubmitting.current = false;
      setLoading(false);
      return;
    }

    const cleanEmail = form.email.trim().toLowerCase();
    const cleanPhone = form.phone.trim();

    const payload = {
      name:             form.name.trim(),
      email:            cleanEmail,
      phone:            cleanPhone,
      company:          form.company.trim().slice(0, 100),
      service:          form.service,
      message:          form.message.trim().slice(0, 1000),
      page:             pageId,
      formFillSeconds:  Math.round(formMs / 1000),
      userAgent:        typeof navigator !== "undefined" ? navigator.userAgent : "",
      language:         typeof navigator !== "undefined" ? navigator.language  : "",
      screen:           typeof window !== "undefined"
                          ? `${window.screen.width}x${window.screen.height}` : "",
      timezone:         typeof Intl !== "undefined"
                          ? Intl.DateTimeFormat().resolvedOptions().timeZone : "",
      timestamp:        new Date().toISOString(),
      privacyAccepted:  true,
      ...utmRef.current,
    };

    // ── Send to Make.com (with 1 auto-retry) ────────────────────────────────
    const tryMake = async () => {
      const opts = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      };
      try {
        const res = await fetchWithTimeout(MAKE_URL, opts, 7000);
        if (res.ok) return true;
      } catch (_) {}
      // Retry once after 1s pause
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const res = await fetchWithTimeout(MAKE_URL, opts, 7000);
        if (res.ok) return true;
      } catch (_) {}
      return false;
    };

    // ── Send to Web3Forms (with 1 auto-retry) ────────────────────────────────
    const tryW3F = async () => {
      const opts = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...payload,
          access_key: W3F_KEY,
          subject: `New Lead — ${payload.name} [${pageId}]`,
        }),
      };
      try {
        const res = await fetchWithTimeout("https://api.web3forms.com/submit", opts);
        if (res.ok) return true;
      } catch (_) {}
      // Retry once after 1s pause
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const res = await fetchWithTimeout("https://api.web3forms.com/submit", opts);
        if (res.ok) return true;
      } catch (_) {}
      return false;
    };

    try {
      const extras = {
        priority: quality.score,
        subject: quality.score < 60 ? `Auto-review: ${quality.flagReason}` : undefined,
      };
      fireOjivaSMS(form.name, form.phone);
      if (!SMS_ONLY_TEST) fireTeleCRM(form.name, form.phone, form.email, form.company, form.service, form.message, extras);

      if (!TELECRM_ONLY_TEST && !SMS_ONLY_TEST) {
        const [makeOk, w3fOk] = await Promise.all([tryMake(), tryW3F()]);
        console.info(`[Form] Make.com=${makeOk} | Web3Forms=${w3fOk} | pageId=${pageId}`);
        if (!makeOk && !w3fOk) {
          setSubmitError(`Submission failed. ${errorContact}`);
          setLoading(false);
          isSubmitting.current = false;
          return;
        }

        try { gtag_report_conversion(); } catch (_) {}
      try { fireOaiConversion(); } catch (_) {}
      }
      router.push(thankYouUrl);
    } catch (err) {
      console.error("[Form] Unexpected error:", err);
      setSubmitError("Network error — please check your connection and retry.");
      setLoading(false);
      isSubmitting.current = false; // unlock so user can retry
    }
  };

  // ── Render ──────────────────────────────────────────────────────────────────
  if (botDropped) {
    return (
      <div className={styles.formCard} id={formId}>
        <h4 className={styles.formTitle}>Thank you!</h4>
        <p className={styles.formSub}>We have received your details. Our team will contact you shortly.</p>
      </div>
    );
  }

  return (
    <div className={styles.formCard} id={formId}>
      {showCountdown && <CountdownTimer styles={styles} />}

      {showUrgency && (
        <>
          {/* Urgency strip */}
          <div className={styles.formUrgencyStrip}>
            <span className={styles.formUrgencyDot}></span>
            <span>
              <strong>{urgencyText}</strong> — grab yours before they&apos;re gone
            </span>
            <span style={{ marginLeft: 6 }}>🔥</span>
          </div>

          <div className={styles.formResponseTime}>
            <span className={styles.formResponseDot}></span>
            Average response time: <strong>under 2 hours</strong>
          </div>
        </>
      )}

      <h4 className={styles.formTitle}>{formTitle}</h4>
      <p className={styles.formSub}>{formSubtitle}</p>

      <form onSubmit={handleSubmit} noValidate>
        {/* Honeypot — hidden from real users */}
        <div
          aria-hidden="true"
          style={{
            position: "absolute", left: "-9999px",
            top: "auto", width: 1, height: 1, overflow: "hidden",
          }}
        >
          <label htmlFor={`hp_${formId}`}>Website</label>
          <input
            type="text"
            id={`hp_${formId}`}
            name="website_url"
            tabIndex={-1}
            autoComplete="new-password"
            value={form.website_url}
            onChange={handleChange}
            readOnly
            onFocus={(e) => e.target.removeAttribute("readOnly")}
          />
        </div>

        {/* Error banner */}
        {submitError && (
          <div
            role="alert"
            style={{
              background: "#fee2e2", color: "#991b1b",
              border: "1px solid #fecaca", padding: "10px 14px",
              borderRadius: 8, marginBottom: 14,
              fontSize: 14, fontWeight: 600,
            }}
          >
            <i className="bi bi-exclamation-triangle-fill me-2"></i>
            {submitError}
          </div>
        )}

        <div className="row g-3">
          {/* Full Name */}
          <div className="col-12">
            <label className={styles.formLabel} htmlFor={`name_${formId}`}>
              Full Name <span className={styles.formRequired}>*</span>
            </label>
            <div className={styles.formInputWrap}>
              <i className={`bi bi-person ${styles.formInputIcon}`}></i>
              <input
                type="text"
                id={`name_${formId}`}
                name="name"
                placeholder="Your Full Name"
                className={`${styles.formInput} ${errors.name ? styles.formInputError : ""}`}
                value={form.name}
                onChange={handleChange}
                autoComplete="name"
                maxLength={60}
              />
            </div>
            {errors.name && <p className={styles.formError}>{errors.name}</p>}
          </div>

          {/* Email */}
          <div className="col-md-6">
            <label className={styles.formLabel} htmlFor={`email_${formId}`}>
              Email{" "}
              {requireEmail
                ? <span className={styles.formRequired}>*</span>
                : <span style={{ fontWeight: 400, color: "#888" }}>(optional)</span>}
            </label>
            <div className={styles.formInputWrap}>
              <i className={`bi bi-envelope ${styles.formInputIcon}`}></i>
              <input
                type="email"
                id={`email_${formId}`}
                name="email"
                placeholder="you@company.com"
                className={`${styles.formInput} ${errors.email ? styles.formInputError : ""}`}
                value={form.email}
                onChange={handleChange}
                autoComplete="email"
                inputMode="email"
                maxLength={120}
              />
            </div>
            {errors.email && <p className={styles.formError}>{errors.email}</p>}
          </div>

          {/* Phone */}
          <div className="col-md-6">
            <label className={styles.formLabel} htmlFor={`phone_${formId}`}>
              Phone <span className={styles.formRequired}>*</span>
            </label>
            <div className={styles.formInputWrap}>
              <i className={`bi bi-telephone ${styles.formInputIcon}`}></i>
              <input
                type="tel"
                id={`phone_${formId}`}
                name="phone"
                placeholder="10-digit Indian mobile"
                className={`${styles.formInput} ${errors.phone ? styles.formInputError : ""}`}
                value={form.phone}
                onChange={handleChange}
                autoComplete="tel-national"
                inputMode="numeric"
                pattern="[6-9][0-9]{9}"
                maxLength={16}
              />
            </div>
            {errors.phone && <p className={styles.formError}>{errors.phone}</p>}
          </div>

          {/* Company */}
          {showCompany && (
          <div className="col-md-6">
            <label className={styles.formLabel} htmlFor={`company_${formId}`}>
              Company Name <span className={styles.formRequired}>*</span>
            </label>
            <div className={styles.formInputWrap}>
              <i className={`bi bi-building ${styles.formInputIcon}`}></i>
              <input
                type="text"
                id={`company_${formId}`}
                name="company"
                placeholder="Your Company Name"
                className={`${styles.formInput} ${errors.company ? styles.formInputError : ""}`}
                value={form.company}
                onChange={handleChange}
                autoComplete="organization"
                maxLength={100}
              />
            </div>
            {errors.company && <p className={styles.formError}>{errors.company}</p>}
          </div>
          )}

          {/* Service */}
          <div className={showCompany ? "col-md-6" : "col-12"}>
            <label className={styles.formLabel} htmlFor={`service_${formId}`}>
              Service <span className={styles.formRequired}>*</span>
            </label>
            <div className={styles.formInputWrap}>
              <i className={`bi bi-grid ${styles.formInputIcon}`}></i>
              <select
                id={`service_${formId}`}
                name="service"
                className={`${styles.formInput} ${errors.service ? styles.formInputError : ""}`}
                value={form.service}
                onChange={handleChange}
                style={{ cursor: "pointer", appearance: "auto" }}
              >
                <option value="">Select a service</option>
                {serviceOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </div>
            {errors.service && <p className={styles.formError}>{errors.service}</p>}
          </div>

          {/* Message */}
          {showMessage && (
          <div className="col-12">
            <label className={styles.formLabel} htmlFor={`message_${formId}`}>
              Your Requirement
            </label>
            <textarea
              id={`message_${formId}`}
              name="message"
              rows="3"
              placeholder="Tell us about your requirements..."
              className={`${styles.formInput} ${styles.formTextarea}`}
              value={form.message}
              onChange={handleChange}
              style={{ paddingLeft: 14 }}
              maxLength={1000}
            />
          </div>
          )}

          {/* Privacy & Terms checkbox */}
          <div className="col-12">
            <label
              htmlFor={`consent_${formId}`}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 10,
                cursor: "pointer",
                fontSize: 13,
                color: agreeError ? "#dc2626" : "#555",
                lineHeight: 1.5,
                userSelect: "none",
              }}
            >
              <input
                type="checkbox"
                id={`consent_${formId}`}
                checked={agreed}
                onChange={(e) => {
                  setAgreed(e.target.checked);
                  if (e.target.checked) setAgreeError("");
                }}
                style={{
                  width: 16,
                  height: 16,
                  marginTop: 2,
                  flexShrink: 0,
                  accentColor: "#7c3aed",
                  cursor: "pointer",
                }}
              />
              <span>
                I accept the{" "}
                <a
                  href="/privacy"
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: "#7c3aed", fontWeight: 600 }}
                >
                  Privacy Policy
                </a>{" "}
                and{" "}
                <a
                  href="/terms"
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: "#7c3aed", fontWeight: 600 }}
                >
                  Terms of Service
                </a>
                , and agree to be contacted by A2ZSMS regarding my enquiry.
                <span style={{ color: "#dc2626", marginLeft: 3 }}>*</span>
              </span>
            </label>
            {agreeError && (
              <p
                style={{
                  color: "#dc2626",
                  fontSize: 12,
                  marginTop: 4,
                  marginBottom: 0,
                  fontWeight: 600,
                }}
              >
                <i className="bi bi-exclamation-circle-fill me-1"></i>
                {agreeError}
              </p>
            )}
          </div>

          {/* Submit */}
          <div className="col-12">
            <button
              type="submit"
              className={styles.formSubmit}
              disabled={loading}
              style={loading ? {
                opacity: 0.75,
                cursor: "not-allowed",
                pointerEvents: "none",
              } : {}}
            >
              {loading ? (
                <>
                  <span
                    className="spinner-border spinner-border-sm me-2"
                    role="status"
                    aria-hidden="true"
                  />
                  Please wait…
                </>
              ) : (
                <>
                  {submitLabel}{" "}
                  <i className="bi bi-arrow-right ms-1"></i>
                </>
              )}
            </button>

            <p className={styles.formPrivacyNote}>
              <i className="bi bi-lock-fill"></i> We never share your details.
              Your information is 100% secure.
            </p>

            {privacyFooter && (
              <p className={styles.formTrustLocation}>{privacyFooter}</p>
            )}

            <div className={styles.formTrust}>
              {trustItems.map((item) => (
                <div key={item.label} className={styles.formTrustItem}>
                  <i className={`bi ${item.icon}`}></i>
                  <span>{item.label}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </form>
    </div>
  );
};

export default SharedLeadForm;
