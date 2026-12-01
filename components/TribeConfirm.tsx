"use client";
import { motion, AnimatePresence } from 'framer-motion';
import { AlertTriangle } from 'lucide-react';
import type { ReactNode } from 'react';

/**
 * The one confirmation box. Native confirm() is not used anywhere a guest can see the screen:
 * it renders as "localhost:3000 says", cannot be styled, and reads as a browser error rather
 * than a decision the operator is making.
 *
 * Two registers. DANGER is the original and the default — red, shouting, for deletions and
 * anything that destroys something. ACTION is for a deliberate, constructive step that still
 * wants a second look, like taking money at a counter: same shape, calmer colours, and a body
 * that is allowed to be read rather than shouted, because it carries figures.
 */

type Tone = 'danger' | 'action';

interface TribeConfirmProps {
  isOpen: boolean;
  title: string;
  /** The plain one-liner. Optional when `children` carries the detail instead. */
  message?: string;
  onConfirm: () => void;
  onCancel: () => void;
  loading?: boolean;
  /** Defaults to 'danger', which is exactly how every existing caller already looks. */
  tone?: Tone;
  /** Replaces the warning triangle. */
  icon?: ReactNode;
  confirmLabel?: string;
  loadingLabel?: string;
  cancelLabel?: string;
  /** Rich detail under the message — a price breakdown, a list of what will change. */
  children?: ReactNode;
}

const TONES: Record<Tone, { glow: string; badge: string; confirm: string; message: string }> = {
  danger: {
    glow: 'bg-brandRed/20',
    badge: 'bg-brandRed/10 border-brandRed/20 text-brandRed',
    confirm: 'bg-brandRed text-white hover:bg-white hover:text-black',
    message: 'text-sm font-bold text-zinc-500 leading-relaxed uppercase tracking-widest italic',
  },
  action: {
    glow: 'bg-sky-500/20',
    badge: 'bg-sky-500/10 border-sky-500/20 text-sky-400',
    confirm: 'bg-sky-500 text-black hover:bg-white hover:text-black',
    // Not uppercase and not italic: this one states amounts, and figures shouted in italics
    // are figures nobody checks.
    message: 'text-sm font-bold text-zinc-400 leading-relaxed',
  },
};

export default function TribeConfirm({
  isOpen,
  title,
  message,
  onConfirm,
  onCancel,
  loading,
  tone = 'danger',
  icon,
  confirmLabel = 'Confirm',
  loadingLabel = 'Processing Access Termination...',
  cancelLabel = 'Cancel Action',
  children,
}: TribeConfirmProps) {
  const t = TONES[tone] || TONES.danger;

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center p-6">
          {/* Backdrop */}
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onCancel}
            className="absolute inset-0 bg-black/80 backdrop-blur-md"
          />

          {/* Modal Container */}
          <motion.div 
            initial={{ opacity: 0, scale: 0.9, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.9, y: 20 }}
            className="relative w-full max-w-md bg-zinc-950 border border-white/10 rounded-[40px] p-10 shadow-2xl overflow-hidden max-h-[90vh] overflow-y-auto"
          >
            {/* Visual Warning Glow */}
            <div className={`absolute -top-24 -left-24 w-48 h-48 blur-[80px] rounded-full pointer-events-none ${t.glow}`} />

            <div className="relative z-10 space-y-6">
              <div className={`w-16 h-16 border rounded-2xl flex items-center justify-center mb-8 ${t.badge}`}>
                {icon || <AlertTriangle size={32} />}
              </div>

              <div className="space-y-2">
                <h3 className="text-2xl font-black uppercase italic tracking-tighter text-white">
                  {title}
                </h3>
                {message && <p className={t.message}>{message}</p>}
                {children}
              </div>

              <div className="flex flex-col gap-3 pt-6">
                <button
                  onClick={onConfirm}
                  disabled={loading}
                  className={`w-full py-4 font-black uppercase tracking-widest rounded-xl transition-all shadow-lg active:scale-95 disabled:opacity-50 ${t.confirm}`}
                >
                  {loading ? loadingLabel : confirmLabel}
                </button>
                <button
                  onClick={onCancel}
                  className="w-full py-4 bg-zinc-900 text-zinc-500 font-black uppercase tracking-widest rounded-xl hover:text-white transition-all"
                >
                  {cancelLabel}
                </button>
              </div>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
