"use client";
import { useState } from 'react';
import { Mail, MapPin, Phone, Send, Loader2, ShieldCheck, MessageCircle, AlertTriangle, Check } from 'lucide-react';
import { useAlert } from '@/context/AlertContext';
import { motion, AnimatePresence } from 'framer-motion';
import { normalizeWhatsAppNumber } from '@/lib/whatsapp';
import {
  SUPPORT_ADDRESS_LINES,
  SUPPORT_EMAIL,
  SUPPORT_MAP_HREF,
  SUPPORT_PHONE,
  SUPPORT_TEL_HREF,
  SUPPORT_WHATSAPP_HREF,
} from '@/lib/events/support';

const LaserDivider = () => (
  <div className="relative w-full h-px flex items-center justify-center overflow-visible my-4">
    <div className="absolute inset-x-0 h-px bg-gradient-to-r from-transparent via-brandRed/40 to-transparent" />
    <div className="absolute w-[45%] h-[2px] bg-brandRed shadow-[0_0_25px_#FF0000] z-10" />
    <div className="absolute w-24 h-px bg-white blur-[1.5px] opacity-40 z-20" />
  </div>
);

/**
 * One contact card, so the three of them cannot drift apart.
 *
 * They were built by hand before, which is why the address card lined its icon up against the
 * middle of a four-line address while the email card's icon sat against a single line. The
 * icon is pinned to the top here and the text column is free to be as tall as it needs.
 */
function ContactCard({
  icon,
  label,
  href,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  href?: string;
  children: React.ReactNode;
}) {
  const inner = (
    <>
      <div className="w-14 h-14 shrink-0 rounded-2xl bg-brandRed/10 border border-brandRed/20 flex items-center justify-center text-brandRed group-hover:bg-brandRed group-hover:text-white transition-all shadow-lg">
        {icon}
      </div>
      <div className="min-w-0 space-y-1">
        <p className="text-[11px] font-bold uppercase tracking-widest text-zinc-500">{label}</p>
        {children}
      </div>
    </>
  );

  // items-start, not items-center: the address runs to four lines and the icon has to stay
  // level with the label rather than float halfway down the card.
  const cls =
    'flex items-start gap-5 p-6 rounded-[30px] bg-zinc-900/40 border border-white/10 md:backdrop-blur-md hover:bg-zinc-800/60 hover:border-white/20 transition-all group h-full';

  return href ? (
    <a href={href} target={href.startsWith('http') ? '_blank' : undefined} rel="noopener noreferrer" className={cls} style={{ transform: 'translateZ(0)' }}>
      {inner}
    </a>
  ) : (
    <div className={cls} style={{ transform: 'translateZ(0)' }}>{inner}</div>
  );
}

/** Every field looks the same. The name box used to carry a brighter border than the rest. */
const FIELD =
  'w-full bg-black/40 border border-white/10 p-5 rounded-2xl outline-none focus:border-brandRed transition-colors font-medium text-[15px] placeholder:text-zinc-600';
const LABEL = 'block text-[11px] font-bold uppercase tracking-widest text-zinc-500 ml-4 mb-2';

export default function ContactPage() {
  const { showAlert } = useAlert();
  const [loading, setLoading] = useState(false);
  const [formError, setFormError] = useState('');
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    phone: '',
    subject: '',
    message: ''
  });
  // Marketing consent, kept apart from the message fields because it is not message content:
  // it is a permission, recorded with the ticket so there is a record of who agreed and when.
  //
  // Starts FALSE and is never pre-ticked. A box already ticked when the page loads is not
  // consent to anything, and for marketing WhatsApp and SMS it is the box itself that has to
  // show somebody chose it. Submitting is deliberately NOT blocked on it for now.
  const [marketingConsent, setMarketingConsent] = useState(false);

  const set = (key: keyof typeof formData) => (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    setFormError('');
    setFormData({ ...formData, [key]: e.target.value });
  };

  const validateForm = () => {
    if (!formData.name.trim() || formData.name.length < 2) return "Please enter your full name.";

    // Strict Regex for valid email
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(formData.email)) return "Please enter a valid email address.";

    // Checked with the same helper checkout uses, so a number accepted here is a number we
    // could actually ring or message later. Accepts 98XXXXXXXX, 098…, +91 98… alike.
    if (!normalizeWhatsAppNumber(formData.phone)) return "Please enter a valid mobile number.";

    if (!formData.subject.trim()) return "Please enter a subject.";
    if (!formData.message.trim() || formData.message.length < 10) return "Please provide a more detailed message (min 10 characters).";

    return null;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');

    // 🔥 QA FIX: Run strict validation before calling API
    const validationError = validateForm();
    if (validationError) {
      setFormError(validationError);
      return;
    }

    setLoading(true);

    try {
      const res = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...formData, marketingConsent }),
      });

      if (res.ok) {
        showAlert("Message sent successfully. We will be in touch!", "success");
        setFormData({ name: '', email: '', phone: '', subject: '', message: '' });
        setMarketingConsent(false);
      } else {
        throw new Error();
      }
    } catch {
      showAlert("Failed to send message. Please try again later.", "error");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#030303] text-white relative selection:bg-brandRed/30 overflow-x-hidden">

      {/* 🔥 SAFE GLASS FIX: Hardware Accelerated Background */}
      <div
        className="fixed inset-0 z-0 pointer-events-none overflow-hidden"
        style={{
          backgroundImage: 'url(/events/contact2.webp)',
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          opacity: 0.38,
          transform: 'translateZ(0)',
          willChange: 'transform',
        }}
      />
      <div className="fixed inset-0 z-0 pointer-events-none">
        <div className="absolute inset-0 bg-gradient-to-b from-transparent via-transparent to-[#030303] z-[1]" />
        <div className="absolute inset-0 opacity-[0.04] bg-[url('https://grainy-gradients.vercel.app/noise.svg')] mix-blend-overlay z-[2]" />
      </div>

      <main className="relative z-10 pt-32 md:pt-40 pb-24 md:pb-32 px-5 sm:px-6">
        {/* items-start, so the two columns begin on the same line instead of the form
            floating against the middle of a taller left-hand column. */}
        <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-12 items-start gap-12 lg:gap-16 xl:gap-20">

          {/* LEFT CONTENT: BRAND & INFO */}
          <div className="lg:col-span-6 xl:col-span-7 space-y-10">
            <div className="space-y-5">
              <h1 className="text-6xl sm:text-7xl md:text-8xl font-black uppercase italic tracking-tighter leading-[0.85] text-glow">
                Get In <br />
                <span className="text-brandRed">Touch.</span>
              </h1>

              <p className="text-zinc-300 font-bold uppercase tracking-widest text-[11px] sm:text-sm leading-relaxed max-w-md">
                Have a question or want to collaborate? Drop us a message and our community team will get back to you shortly.
              </p>
            </div>

            {/* WHATSAPP REDIRECTION CARD */}
            <a
              href={SUPPORT_WHATSAPP_HREF}
              target="_blank"
              rel="noopener noreferrer"
              className="block max-w-md p-8 bg-zinc-900/60 md:backdrop-blur-2xl border border-white/10 rounded-[40px] group hover:border-green-500/50 transition-all duration-500 shadow-2xl overflow-hidden relative"
              style={{ transform: 'translateZ(0)' }}
            >
              <div className="absolute -right-4 -top-4 opacity-10 group-hover:opacity-20 transition-opacity text-green-500">
                 <MessageCircle size={140} />
              </div>
              <div className="relative z-10 space-y-4">
                <div className="w-14 h-14 rounded-2xl bg-green-500/20 flex items-center justify-center border border-green-500/30 group-hover:bg-green-500 group-hover:text-black transition-all">
                  <MessageCircle size={28} fill="currentColor" />
                </div>
                <div>
                  <h4 className="text-[11px] font-bold uppercase tracking-widest text-zinc-400 mb-1">Instant Support</h4>
                  <p className="text-3xl font-black italic uppercase text-white">Chat on <span className="text-green-500">WhatsApp</span></p>
                </div>
                <div className="flex items-center gap-3 text-[10px] font-bold text-zinc-300 uppercase tracking-widest bg-black/40 w-fit px-4 py-2 rounded-full border border-white/5">
                  <span className="w-2.5 h-2.5 rounded-full bg-green-500 animate-pulse shadow-[0_0_10px_#22c55e]" />
                  Online & Ready to help
                </div>
              </div>
            </a>

            {/* DIRECT COMMS */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-md sm:max-w-none lg:max-w-2xl">
              <ContactCard icon={<Mail size={24} />} label="Email Us" href={`mailto:${SUPPORT_EMAIL}`}>
                <p className="text-base font-bold text-white tracking-tight break-all">{SUPPORT_EMAIL}</p>
              </ContactCard>

              <ContactCard icon={<Phone size={24} />} label="Call Us" href={SUPPORT_TEL_HREF}>
                <p className="text-base font-bold text-white tracking-tight whitespace-nowrap">{SUPPORT_PHONE}</p>
              </ContactCard>

              {/* Full width: four lines of address next to a 14px icon needs the room. */}
              <div className="sm:col-span-2">
                <ContactCard icon={<MapPin size={24} />} label="Location" href={SUPPORT_MAP_HREF}>
                  <address className="not-italic text-[15px] font-bold text-white leading-relaxed tracking-tight">
                    {SUPPORT_ADDRESS_LINES.map((line) => (
                      <span key={line} className="block">{line}</span>
                    ))}
                  </address>
                </ContactCard>
              </div>
            </div>
          </div>

          {/* RIGHT CONTENT: MEDIUM FORM CARD */}
          <div className="lg:col-span-6 xl:col-span-5 w-full">
            <div
              className="bg-zinc-950/80 md:bg-white/[0.03] border border-white/5 p-7 sm:p-8 md:p-10 rounded-[40px] md:rounded-[50px] md:backdrop-blur-3xl shadow-2xl relative overflow-hidden"
              style={{ transform: 'translateZ(0)' }}
            >
              <div className="absolute top-0 right-0 p-8 opacity-5 pointer-events-none">
                <ShieldCheck size={100} />
              </div>

              <form className="space-y-5 relative z-10" onSubmit={handleSubmit} noValidate>
                {/* Name and phone share a row: both are short, and pairing them keeps the
                    form from running off the bottom of the card now there are five fields. */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                  <div>
                    <label htmlFor="name" className={LABEL}>Full Name</label>
                    <input
                      id="name"
                      type="text"
                      placeholder="Your Name"
                      autoComplete="name"
                      className={FIELD}
                      value={formData.name}
                      onChange={set('name')}
                    />
                  </div>

                  <div>
                    <label htmlFor="phone" className={LABEL}>Phone Number</label>
                    <input
                      id="phone"
                      type="tel"
                      inputMode="tel"
                      placeholder="+91 98765 43210"
                      autoComplete="tel"
                      className={FIELD}
                      value={formData.phone}
                      onChange={set('phone')}
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="email" className={LABEL}>Email Address</label>
                  <input suppressHydrationWarning
                    id="email"
                    type="email"
                    placeholder="you@example.com"
                    autoComplete="email"
                    className={FIELD}
                    value={formData.email}
                    onChange={set('email')}
                  />
                </div>

                <div>
                  <label htmlFor="subject" className={LABEL}>Subject</label>
                  <input
                    id="subject"
                    type="text"
                    autoComplete="off"
                    placeholder="How can we help?"
                    className={FIELD}
                    value={formData.subject}
                    onChange={set('subject')}
                  />
                </div>

                <div>
                  <label htmlFor="message" className={LABEL}>Message</label>
                  <textarea
                    id="message"
                    placeholder="Type your message here..."
                    rows={5}
                    autoComplete="off"
                    className={`${FIELD} resize-none`}
                    value={formData.message}
                    onChange={set('message')}
                  />
                </div>

                {/* Marketing consent. Sits under the message, above the error and the button,
                    so it is the last thing read before sending. Not required to submit. */}
                <label
                  htmlFor="marketingConsent"
                  className="flex items-start gap-3 cursor-pointer select-none group px-1"
                >
                  <input
                    id="marketingConsent"
                    name="marketingConsent"
                    type="checkbox"
                    checked={marketingConsent}
                    onChange={(e) => setMarketingConsent(e.target.checked)}
                    className="peer sr-only"
                  />
                  {/* Drawn rather than native: a default checkbox renders as a pale grey
                      square on this background and all but disappears. mt-[2px] sits it on
                      the first line of text instead of floating above it. */}
                  <span
                    aria-hidden="true"
                    className="mt-[2px] w-[18px] h-[18px] shrink-0 rounded-[6px] border border-white/25 bg-black/40 flex items-center justify-center transition-all
                               group-hover:border-white/40
                               peer-checked:bg-brandRed peer-checked:border-brandRed
                               peer-focus-visible:ring-2 peer-focus-visible:ring-brandRed/60 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-zinc-950"
                  >
                    {/* Driven from state, not peer-checked: the icon is nested inside the
                        box rather than beside the input, and peer-* only reaches siblings, so
                        the tick would never have rendered. */}
                    <Check
                      size={13}
                      strokeWidth={3.5}
                      className={`text-white transition-opacity ${marketingConsent ? 'opacity-100' : 'opacity-0'}`}
                    />
                  </span>
                  <span className="text-[13px] font-bold leading-relaxed text-zinc-400 group-hover:text-zinc-300 transition-colors">
                    By completing and submitting this form, I agree to receive marketing
                    WhatsApp/Emails/SMS/RCS.
                  </span>
                </label>

                {/* Inline Form Validation Error */}
                <AnimatePresence>
                  {formError && (
                    <motion.div
                      initial={{ opacity: 0, y: -10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -10 }}
                      className="flex items-center gap-2 text-brandRed bg-brandRed/10 border border-brandRed/20 p-3 rounded-xl"
                    >
                      <AlertTriangle size={16} className="shrink-0" />
                      <span className="text-[11px] font-bold uppercase tracking-widest">{formError}</span>
                    </motion.div>
                  )}
                </AnimatePresence>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full bg-brandRed hover:bg-white hover:text-black py-5 rounded-2xl font-black uppercase tracking-widest transition-all shadow-lg active:scale-95 disabled:opacity-60 text-xs flex items-center justify-center gap-3 mt-1"
                >
                  {loading ? <Loader2 className="animate-spin" size={18} /> : (
                    <>
                      Send Message <Send size={16} fill="currentColor" />
                    </>
                  )}
                </button>
              </form>
            </div>
          </div>
        </div>
        <div className="mt-20">
          <LaserDivider />
        </div>
      </main>
    </div>
  );
}
