'use client';

import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { UploadCloud } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import { guessMapping, parseCsv, type CsvMapping } from './csv';

/**
 * CsvUploader — take a spreadsheet and say what its columns mean (screen 46).
 *
 * ## Why mapping exists at all
 *
 * Every payroll export in the world has different headers: `Employee ID`,
 * `Account`, `IBAN`, `Beneficiary Acct No`. Demanding an exact template is how
 * you get users hand-editing CSVs in Notepad and introducing the errors this
 * screen exists to prevent. So we accept their file and ask three questions.
 *
 * Headers are auto-detected by a synonym table and the guess is *pre-filled but
 * editable* — never silently applied. A wrong auto-detection that pays the
 * wrong column is worse than no auto-detection.
 *
 * ## Parsing is deliberately local and deliberately strict
 *
 * The file is parsed in the browser only to build a preview and the mapping.
 * **The server re-parses and re-validates from scratch** — this preview is a
 * convenience, never a trust boundary. A client that decided which rows were
 * valid would be a client that could be edited to pay anyone.
 *
 * RFC 4180 quoting is handled (quoted commas, escaped `""`, CRLF) because real
 * exports contain names like `Khan, Ali`. A `split(',')` here would shift every
 * column after the comma and pay the wrong people.
 */
export type { CsvMapping };

export interface CsvUploaderProps {
  /** Called once the file parses and the three columns are chosen. */
  onReady: (payload: { file: File; rows: string[][]; header: string[]; mapping: CsvMapping }) => void;
  onClear?: () => void;
  maxRows?: number;
  maxBytes?: number;
  className?: string;
  disabled?: boolean;
}

export function CsvUploader({
  onReady,
  onClear,
  maxRows = 10_000,
  maxBytes = 5 * 1024 * 1024,
  className,
  disabled,
}: CsvUploaderProps) {
  const t = useT();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [header, setHeader] = useState<string[]>([]);
  const [rows, setRows] = useState<string[][]>([]);
  const [mapping, setMapping] = useState<CsvMapping>({ recipient: -1, amount: -1, name: null });

  const reset = useCallback(() => {
    setFile(null);
    setHeader([]);
    setRows([]);
    setMapping({ recipient: -1, amount: -1, name: null });
    setError(null);
    if (inputRef.current) inputRef.current.value = '';
    onClear?.();
  }, [onClear]);

  const accept = useCallback(
    async (f: File) => {
      setError(null);

      if (f.size > maxBytes) {
        setError(
          t('payout.fileTooBig', {
            size: (f.size / 1024 / 1024).toFixed(1),
            max: Math.round(maxBytes / 1024 / 1024),
          }),
        );
        return;
      }

      const text = await f.text();
      const parsed = parseCsv(text);

      if (parsed.length < 2) {
        setError(t('payout.headerNoRows'));
        return;
      }

      const [head, ...body] = parsed;
      if (body.length > maxRows) {
        setError(
          t('payout.tooManyRows', {
            count: body.length.toLocaleString(),
            max: maxRows.toLocaleString(),
          }),
        );
        return;
      }

      const ragged = body.findIndex((r) => r.length !== head.length);
      if (ragged !== -1) {
        setError(
          t('payout.raggedRow', {
            row: ragged + 2,
            got: body[ragged].length,
            want: head.length,
          }),
        );
        return;
      }

      setFile(f);
      setHeader(head);
      setRows(body);
      setMapping(guessMapping(head));
    },
    // The translator is stable per locale and the callback only reads
    // it, so the lint rule is satisfied by listing it rather than by
    // silencing the rule.
    [maxBytes, maxRows, t],
  );

  const complete = mapping.recipient >= 0 && mapping.amount >= 0;
  const duplicate = complete && mapping.recipient === mapping.amount;

  const preview = useMemo(() => rows.slice(0, 5), [rows]);

  if (!file) {
    return (
      <div className={className}>
        <label
          htmlFor={inputId}
          onDragOver={(e) => {
            e.preventDefault();
            if (!disabled) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const f = e.dataTransfer.files[0];
            if (f && !disabled) void accept(f);
          }}
          className={cn(
            'flex cursor-pointer flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-10 text-center transition-colors',
            dragging ? 'border-primary bg-primary/5' : 'border-border bg-surface hover:bg-surface-2',
            disabled && 'pointer-events-none opacity-50',
          )}
        >
          <UploadCloud aria-hidden className="size-10 text-muted" />
          <span>
            <span className="block text-sm font-semibold text-text">
              {t('payout.dropCsv')}
            </span>
            <span className="mt-1 block text-xs text-muted">
              {t('payout.dropHint', { max: maxRows.toLocaleString() })}
            </span>
          </span>
          <input
            ref={inputRef}
            id={inputId}
            type="file"
            accept=".csv,text/csv"
            disabled={disabled}
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void accept(f);
            }}
          />
        </label>

        {error && (
          <p role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className={cn('flex flex-col gap-4', className)}>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface px-4 py-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-text">{file.name}</p>
          <p className="text-xs text-muted">
            {t('payout.rowsColumns', {
              rows: rows.length.toLocaleString(),
              columns: header.length,
            })}
          </p>
        </div>
        <button
          type="button"
          onClick={reset}
          className="shrink-0 rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-text transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          {t('payout.chooseAnother')}
        </button>
      </div>

      <fieldset className="rounded-lg border border-border bg-surface p-4">
        <legend className="px-1 text-sm font-semibold text-text">{t('payout.columnsMean')}</legend>
        <p className="mb-3 text-xs text-muted">
          {t('payout.columnsHint')}
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Select
            label={t('payout.whoGetsPaid')}
            required
            value={mapping.recipient}
            header={header}
            notInFile={t('payout.notInFile')}
            chooseColumn={t('payout.chooseColumn')}
            onChange={(v) => setMapping((m) => ({ ...m, recipient: v }))}
          />
          <Select
            label={t('payout.howMuch')}
            required
            value={mapping.amount}
            header={header}
            notInFile={t('payout.notInFile')}
            chooseColumn={t('payout.chooseColumn')}
            onChange={(v) => setMapping((m) => ({ ...m, amount: v }))}
          />
          <Select
            label={t('payout.theirName')}
            value={mapping.name ?? -1}
            header={header}
            optional
            optionalWord={t('payout.optional')}
            notInFile={t('payout.notInFile')}
            chooseColumn={t('payout.chooseColumn')}
            onChange={(v) => setMapping((m) => ({ ...m, name: v === -1 ? null : v }))}
          />
        </div>

        {duplicate && (
          <p role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
            {t('payout.sameColumn')}
          </p>
        )}
      </fieldset>

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-sm">
          <caption className="sr-only">{t('p.x.preview')}</caption>
          <thead className="bg-surface-2">
            <tr>
              {header.map((h, i) => (
                <th
                  key={i}
                  scope="col"
                  className={cn(
                    'whitespace-nowrap px-3 py-2 text-start text-xs font-semibold',
                    i === mapping.recipient || i === mapping.amount
                      ? 'text-primary'
                      : i === mapping.name
                        ? 'text-text'
                        : 'text-muted',
                  )}
                >
                  {h || <span className="italic text-muted">(no header)</span>}
                  {i === mapping.recipient && <span className="ms-1 font-normal">· recipient</span>}
                  {i === mapping.amount && <span className="ms-1 font-normal">· amount</span>}
                  {i === mapping.name && <span className="ms-1 font-normal">· name</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {preview.map((r, ri) => (
              <tr key={ri} className="bg-surface">
                {r.map((cell, ci) => (
                  <td
                    key={ci}
                    className={cn(
                      'whitespace-nowrap px-3 py-2',
                      ci === mapping.amount ? 'tabular-nums text-text' : 'text-muted',
                    )}
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length > preview.length && (
          <p className="border-t border-border bg-surface px-3 py-2 text-xs text-muted">
            {t('payout.showingFive', { count: rows.length.toLocaleString() })}
          </p>
        )}
      </div>

      <button
        type="button"
        disabled={!complete || duplicate || disabled}
        onClick={() => onReady({ file, rows, header, mapping })}
        className={cn(
          'rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-fg transition-opacity',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2',
          'disabled:cursor-not-allowed disabled:opacity-50',
        )}
      >
        {t('payout.checkRows', { count: rows.length.toLocaleString() })}
      </button>
    </div>
  );
}

/**
 * Copy arrives as props rather than through `useT` here.
 *
 * `Select` is a leaf that renders three fixed strings; taking them as props
 * keeps it a pure presentational component and keeps every translated string on
 * this screen resolved in one place.
 */
function Select({
  label,
  value,
  header,
  onChange,
  required,
  optional,
  optionalWord = '',
  notInFile,
  chooseColumn,
}: {
  label: string;
  value: number;
  header: string[];
  onChange: (v: number) => void;
  required?: boolean;
  optional?: boolean;
  optionalWord?: string;
  notInFile: string;
  chooseColumn: string;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-text">
        {label}
        {required && <span className="ms-0.5 text-danger">*</span>}
        {optional && <span className="ms-1 font-normal text-muted">({optionalWord})</span>}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
      >
        <option value={-1}>{optional ? notInFile : chooseColumn}</option>
        {header.map((h, i) => (
          <option key={i} value={i}>
            {h || `Column ${i + 1}`}
          </option>
        ))}
      </select>
    </div>
  );
}
