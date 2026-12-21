import type { BugReportClient, BugReportFiled, BugReportPreview, BugReportRequest } from '@aside-tether/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';

/** Where a report ends up, and where to look when a filing was not confirmed. */
const ISSUES_URL = 'https://github.com/manualonlock/aside-tether/issues';
const MAX_DESCRIPTION = 4000;
/** What the bridge takes, and GitHub after it: a few pictures of 10 MB at most. */
const MAX_PICTURES = 4;
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** PNG, JPEG, GIF or WebP by the first bytes, as the bridge checks: what the chooser calls a file proves nothing. */
async function isPicture(file: Blob): Promise<boolean> {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const starts = (bytes: number[], at = 0): boolean => bytes.every((v, i) => b[at + i] === v);
  return (
    starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) ||
    starts([0xff, 0xd8, 0xff]) ||
    (starts([0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) ||
    (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8))
  );
}

/** An error text as a sentence, so that the next one can follow it. */
const sentence = (text: string): string => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Why "File issue" did not end in an issue. */
interface Failure {
  message: string;
  /** The bridge's HTTP status; none when no answer came. */
  status?: number;
  maybeCreated: boolean;
  /** It was a picture on its way to the laptop: GitHub was not asked anything yet. */
  upload?: boolean;
}

/** A screenshot the user picked, and its address for showing it here. */
interface Picture {
  file: Blob;
  url: string;
}

interface Props {
  /** What this phone knows about itself and the stream right now. */
  client: BugReportClient;
  /** Build the report on the bridge; nothing leaves the Mac yet. */
  onPrepare: (input: BugReportRequest) => Promise<BugReportPreview>;
  /** Hand one picture of the report that was shown to the bridge, before it is filed. */
  onAttach: (id: string, index: number, file: Blob) => Promise<void>;
  /** File the report that was shown. */
  onSubmit: (id: string) => Promise<BugReportFiled>;
  onClose: () => void;
}

type Step =
  | { at: 'form' }
  | { at: 'preview'; report: BugReportPreview }
  | { at: 'done'; issue: BugReportFiled; /** Its pictures could not go with it: they are added on GitHub. */ byHand: boolean };

/** One part of the report: a heading of the issue form, its text and, for the logs, its fenced block. */
export interface ReportSection {
  label: string;
  text: string;
  code: string | null;
}

/**
 * The report body cut at its `### ` headings, so the phone shows it as it will read on GitHub and not
 * as Markdown source. A heading inside a fenced block is log text, not a heading.
 */
export function reportSections(body: string): ReportSection[] {
  const out: { label: string; text: string[]; code: string[] | null }[] = [];
  let fence = '';
  for (const line of body.split('\n')) {
    let cur = out[out.length - 1];
    if (fence) {
      if (line === fence) fence = '';
      else cur!.code!.push(line);
      continue;
    }
    const heading = /^### (.+)$/.exec(line);
    if (heading) {
      out.push({ label: heading[1]!, text: [], code: null });
      continue;
    }
    if (!cur) out.push((cur = { label: '', text: [], code: null }));
    const open = /^(`{3,})\w*$/.exec(line);
    if (open && !cur.code) {
      fence = open[1]!;
      cur.code = [];
    } else cur.text.push(line);
  }
  return out.map((s) => ({ label: s.label, text: s.text.join('\n').trim(), code: s.code && s.code.join('\n') }));
}

/** Log text as its sources: each starts with a `# <where it came from>` line after a blank one. */
function logSources(code: string): { source: string; lines: string }[] {
  return code.split(/\n\n(?=# )/).map((part) => {
    const head = /^# (.*)\n?/.exec(part);
    return head ? { source: head[1]!, lines: part.slice(head[0].length) } : { source: '', lines: part };
  });
}

function SectionText({ text }: { text: string }) {
  if (!text) return null;
  if (text === '_No response_') return <p class="bug-empty">Nothing given</p>;
  const lines = text.split('\n');
  // The environment is a list of "- Name: value" facts.
  if (lines.every((l) => l.startsWith('- '))) {
    return (
      <ul class="bug-facts">
        {lines.map((l) => {
          const at = l.indexOf(': ');
          return at < 0 ? <li>{l.slice(2)}</li> : <li><span>{l.slice(2, at)}</span>{l.slice(at + 2)}</li>;
        })}
      </ul>
    );
  }
  return <p class="bug-text">{text}</p>;
}

/** The whole report, read-only: the title, every section the issue will have, then its pictures. */
function ReportView({ report, pictures }: { report: BugReportPreview; pictures: Picture[] }) {
  return (
    <div class="bug-preview" tabIndex={0}>
      <h3>{report.title}</h3>
      {reportSections(report.body).map((s, at) => (
        <>
          <section>
            {s.label && <h4>{s.label}</h4>}
            <SectionText text={s.text} />
            {s.code !== null &&
              logSources(s.code).map((src) => (
                <>
                  {src.source && <p class="bug-log-source">{src.source}</p>}
                  {/* A line of its own each, so a wrapped line reads as one line. */}
                  <div class="bug-log">
                    {src.lines.split('\n').map((line) => (
                      <div>{line || ' '}</div>
                    ))}
                  </div>
                </>
              ))}
          </section>
          {/* Right under the description, not below a hundred log lines: they are to be looked at before a yes. */}
          {at === 0 && pictures.length > 0 && (
            <section>
              <h4>Screenshots</h4>
              <p class="bug-empty">Published as they are: nothing in a picture is hidden.</p>
              <div class="bug-shots">
                {pictures.map((p, i) => (
                  <img src={p.url} alt={`Screenshot ${i + 1}`} />
                ))}
              </div>
            </section>
          )}
        </>
      ))}
    </div>
  );
}

/**
 * "Report a bug": describe it, read the whole report the bridge built (redacted, with its log lines),
 * then file it. Two steps on purpose: an issue is public, so nothing is sent that was not shown.
 */
export function BugReportSheet({ client, onPrepare, onAttach, onSubmit, onClose }: Props) {
  const [step, setStep] = useState<Step>({ at: 'form' });
  const [description, setDescription] = useState('');
  const [includeLogs, setIncludeLogs] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [error, setError] = useState<Failure | null>(null);
  /** The filled-in form was opened: the sheet stays, in case something has to be copied from it. */
  const [opened, setOpened] = useState(false);
  /** "File issue" once got no answer: the laptop may have filed it all the same. */
  const unanswered = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  /** Answers that arrive after the sheet closed, or after Back, are dropped. */
  const run = useRef(0);
  useEffect(() => () => void run.current++, []);
  const shown = useRef(pictures);
  shown.current = pictures;
  useEffect(() => () => shown.current.forEach((p) => URL.revokeObjectURL(p.url)), []);

  const fail = (e: unknown, upload?: number) => {
    const info = (e ?? {}) as { maybeCreated?: boolean; status?: number };
    const text = e instanceof Error ? e.message : String(e);
    setError({
      // A picture the laptop refuses is named: the same one would be refused again.
      message: upload !== undefined && info.status === 400 ? `Screenshot ${upload + 1}: ${sentence(text)} Go back and remove it.` : text,
      ...(typeof info.status === 'number' ? { status: info.status } : {}),
      maybeCreated: info.maybeCreated === true,
      upload: upload !== undefined,
    });
  };

  const addPictures = async (input: HTMLInputElement) => {
    const picked = Array.from(input.files ?? []);
    // The same file can be picked again after it was removed.
    input.value = '';
    const next = [...pictures];
    let refused: string | null = null;
    for (const file of picked) {
      // By its bytes: some choosers hand a picture over with no type, and a renamed file has a wrong one.
      if (file.size === 0 || !(await isPicture(file))) refused = 'Only PNG, JPEG, GIF and WebP pictures can be attached.';
      else if (file.size > MAX_PICTURE_BYTES) refused = 'A picture can be 10 MB at most.';
      else if (next.length >= MAX_PICTURES) refused = `A report takes ${MAX_PICTURES} pictures at most.`;
      else next.push({ file, url: URL.createObjectURL(file) });
    }
    setPictures(next);
    setError(refused ? { message: refused, maybeCreated: false } : null);
  };

  const removePicture = (index: number) => {
    URL.revokeObjectURL(pictures[index]!.url);
    setPictures(pictures.filter((_, i) => i !== index));
    setError(null);
  };

  const prepare = async () => {
    const text = description.trim();
    if (!text || busy) return;
    const mine = ++run.current;
    setBusy(true);
    setError(null);
    try {
      const report = await onPrepare({ description: text, includeLogs, client, ...(pictures.length > 0 ? { attachments: pictures.length } : {}) });
      if (mine === run.current) setStep({ at: 'preview', report });
    } catch (e) {
      if (mine === run.current) fail(e);
    } finally {
      if (mine === run.current) setBusy(false);
    }
  };

  const submit = async (report: BugReportPreview) => {
    if (busy) return;
    const mine = ++run.current;
    setBusy(true);
    setError(null);
    try {
      // The pictures go to the laptop first, in the order shown; sent again after a failure, they replace themselves.
      if (report.attachable) {
        for (let i = 0; i < pictures.length; i++) {
          try {
            await onAttach(report.id, i, pictures[i]!.file);
          } catch (e) {
            if (mine === run.current) fail(e, i);
            return;
          }
        }
      }
      const issue = await onSubmit(report.id);
      if (mine === run.current) setStep({ at: 'done', issue, byHand: pictures.length > 0 && !report.attachable });
    } catch (e) {
      if ((e as { status?: number } | null)?.status === undefined) unanswered.current = true;
      if (mine === run.current) fail(e);
    } finally {
      if (mine === run.current) setBusy(false);
    }
  };

  const back = () => {
    run.current++;
    setBusy(false);
    setError(null);
    setOpened(false);
    setStep({ at: 'form' });
  };

  return (
    // A tap beside the form must not throw a typed description away.
    <div class="scrim center" onClick={() => !busy && (step.at === 'done' || (step.at === 'preview' && opened) || (step.at === 'form' && !description.trim() && pictures.length === 0)) && onClose()}>
      <section class="modal bug-report" role="dialog" aria-label="Report a bug" onClick={(e) => e.stopPropagation()}>
        <h2>Report a bug</h2>
        {step.at === 'form' && (
          <>
            <textarea
              class="field"
              aria-label="What went wrong?"
              placeholder="What went wrong? What did you expect instead?"
              value={description}
              maxLength={MAX_DESCRIPTION}
              autoFocus
              onInput={(e) => setDescription((e.target as HTMLTextAreaElement).value)}
            />
            <button type="button" class="setting-row bug-logs" role="switch" aria-checked={includeLogs} onClick={() => setIncludeLogs(!includeLogs)}>
              <span class="setting-text">
                <span>Include bridge log</span>
                <small>The last lines the bridge logged on the laptop.</small>
              </span>
              <span class={`switch ${includeLogs ? 'on' : ''}`} aria-hidden="true" />
            </button>
            <input
              ref={picker}
              type="file"
              accept={PICTURE_TYPES.join(',')}
              multiple
              hidden
              aria-label="Screenshots"
              onChange={(e) => void addPictures(e.target as HTMLInputElement)}
            />
            <div class="bug-pictures">
              {pictures.map((p, i) => (
                <span class="bug-picture">
                  <img src={p.url} alt={`Screenshot ${i + 1}`} />
                  <button type="button" aria-label={`Remove screenshot ${i + 1}`} onClick={() => removePicture(i)}>
                    ×
                  </button>
                </span>
              ))}
              {pictures.length < MAX_PICTURES && (
                <button type="button" class="pill ghost small" onClick={() => picker.current?.click()}>
                  Add screenshot
                </button>
              )}
            </div>
            {pictures.length > 0 && <p class="muted setting-note">Screenshots are published as they are: nothing in them is hidden.</p>}
            <p class="muted setting-note">
              You see the whole report first. It is filed through the GitHub CLI (gh) on your laptop; without it you get a link to the filled-in issue form.
            </p>
            {error && <p class="field-error" role="alert">{error.message}</p>}
            <div class="row end">
              <button type="button" class="pill ghost" onClick={onClose}>
                Cancel
              </button>
              <button type="button" class="pill" disabled={!description.trim() || busy} onClick={() => void prepare()}>
                {busy ? 'Preparing…' : 'Preview'}
              </button>
            </div>
          </>
        )}
        {step.at === 'preview' && (() => {
          const report = step.report;
          /** "File issue" got no answer at all: the laptop may be filing it, or may never have heard. */
          const lost = !!error && !error.upload && error.status === undefined;
          /** The laptop no longer has this report (15 minutes passed, or the bridge restarted). */
          const expired = error?.status === 410;
          // GitHub said no to the laptop's gh and nothing was created (the bridge's 502): the filled-in form is the way left.
          const refused = report.via === 'gh' && !!error && error.status === 502 && !error.maybeCreated && !error.upload;
          /** It may exist on GitHub: no second filing before the user has looked. */
          const unsure = !!error && (error.maybeCreated || (expired && unanswered.current));
          const byLink = report.via === 'link' || refused;
          return (
            <>
              <p class="muted setting-note">
                {refused
                  ? "The laptop's GitHub CLI could not file this, so it opens as a filled-in issue form: sign in to GitHub on this phone and press Create. It becomes public."
                  : report.via === 'gh'
                    ? `This becomes a public issue on GitHub, filed by the laptop's GitHub CLI as @${report.login}.`
                    : "The laptop's GitHub CLI (gh) is missing or signed out, so this opens as a filled-in issue form: sign in to GitHub on this phone and press Create. It becomes public."}
              </p>
              <ReportView report={report} pictures={pictures} />
              {pictures.length > 0 && (byLink || !report.attachable) && (
                <p class="muted setting-note">
                  {byLink
                    ? 'A link carries text only: add the screenshots in the form by hand.'
                    : `The laptop cannot attach the screenshots (${
                        report.attachWhy ?? (report.attachable === undefined ? 'its bridge is too old for screenshots; update it on the Mac: aside-tether update' : 'its GitHub CLI cannot')
                      }). After filing, add them on the issue page by hand.`}
                </p>
              )}
              {error && (
                <p class="field-error" role="alert">
                  {lost
                    ? 'The laptop did not answer, so it is not known whether the issue was filed. Tap File issue again: the same report is never filed twice.'
                    : sentence(error.message)}
                  {unsure && (
                    <>
                      {' '}
                      It may have been filed. <a href={ISSUES_URL} target="_blank" rel="noopener noreferrer">Check the issues</a> before trying again.
                    </>
                  )}
                  {refused && ' Nothing was created. Open the filled-in form and press Create there.'}
                </p>
              )}
              {byLink && report.shortened && (
                <p class="muted setting-note">The report is too long for a link, so the form opens with less (older log lines first, then the end of the texts).</p>
              )}
              {opened && (
                <p class="muted setting-note" role="status">
                  The form opened in a new tab: press Create there. The report stays here in case you need to copy something from it.
                </p>
              )}
              <div class="row end">
                {opened ? (
                  <button type="button" class="pill ghost" onClick={onClose}>
                    Done
                  </button>
                ) : (
                  <button type="button" class="pill ghost" disabled={busy} onClick={back}>
                    Back
                  </button>
                )}
                {byLink ? (
                  // The sheet stays: a shortened report is still to be copied from, and a tab may not have opened.
                  <a class="pill" href={report.url} target="_blank" rel="noopener noreferrer" onClick={() => setOpened(true)}>
                    Open on GitHub
                  </a>
                ) : (
                  // No second filing of a report that may exist, and none of one the laptop no longer has.
                  <button type="button" class="pill" disabled={busy || unsure || expired} onClick={() => void submit(report)}>
                    {busy ? 'Filing…' : 'File issue'}
                  </button>
                )}
              </div>
            </>
          );
        })()}
        {step.at === 'done' && (
          <>
            <p role="status">
              Filed as issue #{step.issue.number}
              {step.issue.attached ? ` with ${step.issue.attached === 1 ? 'the screenshot' : `${step.issue.attached} screenshots`}` : ''}. Thank you.
            </p>
            {step.issue.attachError && (
              <p class="field-error" role="alert">
                The laptop did not attach all the screenshots ({step.issue.attachError}). Open the issue and add the missing ones by hand.
              </p>
            )}
            {step.byHand && <p class="muted setting-note">The screenshots did not go with it: open the issue and add them in a comment.</p>}
            <div class="row end">
              <a class="pill ghost" href={step.issue.url} target="_blank" rel="noopener noreferrer">
                Open issue
              </a>
              <button type="button" class="pill" onClick={onClose}>
                Done
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
