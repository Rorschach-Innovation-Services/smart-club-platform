/* ─── Export to Excel and Print / Save as PDF, for the scouting views (operators only) ─── */

import { useEffect, useState } from 'react';
import { Btn, Icon } from '../atoms';
import { useScoutingData } from './data';
import { CONFIDENTIAL, downloadScoutingWorkbook, type ExportSheet } from './export';
import { provenanceLine } from './notices';

/**
 * Downloads "<client> – <view> – YYYY-MM-DD.xlsx": an About sheet (client, sources, time,
 * operator, confidentiality), then `sheets()` — built on click, from what the view shows.
 */
export function ExportButton({
  view,
  sheets,
  label = 'Export to Excel',
}: {
  view: string;
  sheets: () => ExportSheet[];
  label?: string;
}) {
  const { provenance, operatorEmail, loading } = useScoutingData();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function run() {
    setBusy(true);
    setErr(null);
    try {
      await downloadScoutingWorkbook(
        {
          clientName: provenance.clientName,
          sources: provenanceLine(provenance),
          operator: operatorEmail,
        },
        view,
        sheets(),
      );
    } catch (e) {
      setErr(`The export failed — ${e instanceof Error ? e.message : String(e)}. Try again.`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="sc-export">
      <Btn
        tone="outline"
        size="sm"
        type="button"
        icon={Icon.Download}
        disabled={busy || loading}
        aria-label={`${label}: ${view}`}
        onClick={() => void run()}
      >
        {busy ? 'Exporting…' : label}
      </Btn>
      {err && (
        <span className="sc-export-error" role="alert">
          {err}
        </span>
      )}
    </span>
  );
}

export function PrintButton() {
  return (
    <Btn tone="outline" size="sm" type="button" icon={Icon.Doc} onClick={() => window.print()}>
      Print / Save as PDF
    </Btn>
  );
}

/** A CSS string literal. */
const cssString = (s: string) =>
  `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')}"`;

const printedOn = () =>
  new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * What a printed page carries: the client, the sources and the date at the top of every page and
 * the confidentiality line at the foot — page margin boxes, added as the browser starts printing
 * (`beforeprint`, which window.print() and the browser's own Print both fire) and taken away
 * after; and the same as a block before the content (here) and after it (PrintFoot), for
 * browsers without margin boxes. Hidden on screen.
 */
export function PrintFrame() {
  const { provenance } = useScoutingData();
  const head = `${provenanceLine(provenance)} · printed ${printedOn()}`;
  const foot = `${CONFIDENTIAL} · ${provenance.clientName}`;
  useEffect(() => {
    let style: HTMLStyleElement | null = null;
    const add = () => {
      style?.remove();
      style = document.createElement('style');
      style.dataset.scPrint = '';
      style.textContent = `@page {
  margin: 18mm 12mm 16mm;
  @top-left { content: ${cssString(`${provenanceLine(provenance)} · printed ${printedOn()}`)}; font: 8pt Montserrat, sans-serif; color: #555; }
  @bottom-left { content: ${cssString(foot)}; font: 8pt Montserrat, sans-serif; color: #555; }
  @bottom-right { content: counter(page) " / " counter(pages); font: 8pt Montserrat, sans-serif; color: #555; }
}`;
      document.head.appendChild(style);
    };
    const remove = () => {
      style?.remove();
      style = null;
    };
    window.addEventListener('beforeprint', add);
    window.addEventListener('afterprint', remove);
    return () => {
      window.removeEventListener('beforeprint', add);
      window.removeEventListener('afterprint', remove);
      remove();
    };
  }, [provenance, foot]);
  return (
    <div className="sc-print-head" aria-hidden="true">
      <strong>{provenance.clientName}</strong> · {head.slice(provenance.clientName.length + 3)}
      <div>{CONFIDENTIAL}</div>
    </div>
  );
}

export function PrintFoot() {
  const { provenance } = useScoutingData();
  return (
    <div className="sc-print-foot" aria-hidden="true">
      {CONFIDENTIAL} · {provenance.clientName} · printed {printedOn()}
    </div>
  );
}
