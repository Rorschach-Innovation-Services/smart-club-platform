import type { ReactNode } from 'react';
import './styles.css';

const ASSET_DIR = `${import.meta.env.BASE_URL}result-posts/dolphins-pipeline/`;
export const ASSETS = {
  background: `${ASSET_DIR}bg_sq.jpg`,
  castle: `${ASSET_DIR}castle@2x.png`,
  kingsmead: `${ASSET_DIR}kingsmead@2x.png`,
  dolphins: `${ASSET_DIR}dolphins@2x.png`,
  medicoach: `${ASSET_DIR}medicoach_white_s.png`,
};

/** The union / programme line in the footer: "Dolphins Pipeline · KZN Coastal 2026/27". */
export const PROGRAMME = 'Dolphins Pipeline';
export const REGION = 'KZN Coastal';

const pad2 = (n: number) => String(n).padStart(2, '0');

export interface FrameProps {
  season: string;
  displayIndex: number;
  total: number;
  /** Extra class on the content column (slide-kind layout tweaks). */
  className?: string;
  children: ReactNode;
}

/**
 * The 1080 × 1080 artboard: patterned background, the logo row (Castle Lager, Hollywoodbets
 * Kingsmead 100, Hollywoodbets Dolphins, medicoach; no divider) and the footer
 * "Powered by medicoach · Dolphins Pipeline · KZN Coastal 2026/27 · NN / total".
 */
export function Frame({ season, displayIndex, total, className, children }: FrameProps) {
  return (
    <div className="rp-dolphins-pipeline" data-rp-slide="">
      <img className="bgimg" src={ASSETS.background} alt="" />
      <div className={className ? `wrap ${className}` : 'wrap'}>
        <div className="logos">
          <img className="lg-c" src={ASSETS.castle} alt="Castle Lager" />
          <img className="lg-k" src={ASSETS.kingsmead} alt="Hollywoodbets Kingsmead 100" />
          <img className="lg-d" src={ASSETS.dolphins} alt="Hollywoodbets Dolphins" />
          <img className="lg-m" src={ASSETS.medicoach} alt="medicoach" />
        </div>
        {children}
        <div className="ft">
          <div className="pw">
            Powered by <img src={ASSETS.medicoach} alt="medicoach" />
          </div>
          <div>
            {PROGRAMME} · {REGION} {season}
          </div>
          <div className="pg">
            {pad2(displayIndex)} / {pad2(total)}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Title({
  kicker,
  heading,
  sub,
  big,
}: {
  kicker: string;
  heading: string;
  sub: string;
  big?: boolean;
}) {
  return (
    <div className={big ? 'ti big' : 'ti'}>
      <div className="k">{kicker}</div>
      <div className="h">{heading}</div>
      <div className="s">{sub}</div>
    </div>
  );
}

/** Escape a string for use inside a RegExp. */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The gold-bordered highlight line. Names in `bold` (team / player names) are set in gold,
 * like the hand-written originals. Renders nothing for an empty text.
 */
export function Highlight({ text, bold = [] }: { text: string; bold?: string[] }) {
  if (!text.trim()) return null;
  const names = [...new Set(bold.filter((b) => b && b.length > 1))].sort(
    (a, b) => b.length - a.length,
  );
  if (!names.length)
    return (
      <div className="hl" data-testid="rp-highlight">
        {text}
      </div>
    );
  const re = new RegExp(`(${names.map(escapeRe).join('|')})`, 'g');
  const parts = text.split(re);
  return (
    <div className="hl" data-testid="rp-highlight">
      {parts.map((p, i) => (names.includes(p) ? <b key={i}>{p}</b> : p))}
    </div>
  );
}

/** Join engine highlight texts ("Delta chased 65 in 5.2 overs") into sentences. */
export function sentences(texts: string[]): string {
  return texts
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => (/[.!?]$/.test(t) ? t : `${t}.`))
    .join(' ');
}
