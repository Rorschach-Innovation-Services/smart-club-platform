/**
 * Number boxes for the correction editor (medicoach's `fields.tsx` rules, SC's inputs). Each keeps
 * its own TEXT while the admin types, so "1" on the way to "12" never fights a re-render, and
 * commits a parsed value:
 *  - CountInput: a whole number, or BLANK = not recorded (`undefined`, never 0);
 *  - OversInput: over.ball notation ("19.4"), stored as legal balls; "7.6" in a six-ball over is
 *    refused with medicoach's own message.
 */
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { oversText, parseCountField, parseOversField } from '../vendor/medicoach-cricket-summary';

interface BaseProps {
  /** Visible label above the box; without it, `ariaLabel` names the box. */
  label?: string;
  ariaLabel?: string;
  placeholder?: string;
  readOnly?: boolean;
  style?: CSSProperties;
  className?: string;
  testId?: string;
}

function Box({
  label,
  ariaLabel,
  placeholder,
  readOnly,
  style,
  className,
  testId,
  text,
  error,
  inputMode,
  onText,
  onFocus,
  onBlur,
}: BaseProps & {
  text: string;
  error: string | null;
  inputMode: 'numeric' | 'decimal';
  onText: (t: string) => void;
  onFocus: () => void;
  onBlur: () => void;
}) {
  const id = useId();
  const input = (
    <input
      id={id}
      type="text"
      inputMode={inputMode}
      autoComplete="off"
      aria-label={label ? undefined : ariaLabel}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? `${id}-err` : undefined}
      placeholder={placeholder}
      readOnly={readOnly}
      value={text}
      style={label ? undefined : style}
      className={label ? undefined : `rc-num${className ? ` ${className}` : ''}`}
      data-testid={testId}
      onFocus={onFocus}
      onBlur={onBlur}
      onChange={(e) => onText(e.currentTarget.value)}
    />
  );
  const err = error && (
    <span id={`${id}-err`} className="rc-field-err" role="alert">
      {error}
    </span>
  );
  if (!label)
    return (
      <span className="rc-cell">
        {input}
        {err}
      </span>
    );
  return (
    <label
      className={`fm-field rc-field${className ? ` ${className}` : ''}`}
      htmlFor={id}
      style={style}
    >
      {label}
      {input}
      {err}
    </label>
  );
}

export function CountInput({
  value,
  onCommit,
  ...rest
}: BaseProps & { value: number | undefined; onCommit: (v: number | undefined) => void }) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  const [error, setError] = useState<string | null>(null);
  const focused = useRef(false);
  // Follow outside changes (a reload, a reorder) unless the admin is mid-edit in this box.
  useEffect(() => {
    if (!focused.current) setText(value === undefined ? '' : String(value));
  }, [value]);
  return (
    <Box
      {...rest}
      inputMode="numeric"
      text={text}
      error={error}
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        if (!error) setText(value === undefined ? '' : String(value));
      }}
      onText={(t) => {
        setText(t);
        const parsed = parseCountField(t);
        if (parsed.ok === false) setError(parsed.message);
        else {
          setError(null);
          onCommit(parsed.value);
        }
      }}
    />
  );
}

export function OversInput({
  legalBalls,
  ballsPerOver,
  onCommit,
  ...rest
}: BaseProps & {
  legalBalls: number | undefined;
  ballsPerOver: number;
  onCommit: (v: number | undefined) => void;
}) {
  const [text, setText] = useState(oversText(legalBalls, ballsPerOver));
  const [error, setError] = useState<string | null>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(oversText(legalBalls, ballsPerOver));
  }, [legalBalls, ballsPerOver]);
  return (
    <Box
      {...rest}
      placeholder={rest.placeholder ?? '0.0'}
      inputMode="decimal"
      text={text}
      error={error}
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        if (!error) setText(oversText(legalBalls, ballsPerOver));
      }}
      onText={(t) => {
        setText(t);
        const parsed = parseOversField(t, ballsPerOver);
        if (parsed.ok === false) setError(parsed.message);
        else {
          setError(null);
          onCommit(parsed.legalBalls);
        }
      }}
    />
  );
}
