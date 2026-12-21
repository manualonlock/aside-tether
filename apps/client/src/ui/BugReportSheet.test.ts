import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import ts from 'typescript';
import type { BugReportFiled, BugReportPreview, BugReportRequest } from '@aside-tether/protocol';

// Node's test runner strips types from .ts, but needs a JSX transform for the .tsx components.
const jsx = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const { source } = next(url, { ...context, format: 'module' });
    const { outputText } = ts.transpileModule(source.toString(), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, jsxImportSource: 'preact', module: ts.ModuleKind.ESNext },
      fileName: url,
    });
    return { format: 'module', source: outputText };
  },
});
const { BugReportSheet, reportSections } = await import('./BugReportSheet.tsx');
jsx.deregister();

const preview = (over: Partial<BugReportPreview> = {}): BugReportPreview => ({
  id: 'r1',
  title: 'Taps do nothing',
  body: '### What happened\n\nTaps do nothing',
  via: 'gh',
  login: 'octocat',
  url: 'https://github.com/manualonlock/aside-tether/issues/new?template=bug_report.yml&title=Taps+do+nothing',
  shortened: false,
  ...over,
});

async function mount(t: TestContext, opts: { prepare?: (input: BugReportRequest) => Promise<BugReportPreview>; submit?: (id: string) => Promise<BugReportFiled>; attach?: (index: number) => Promise<void> } = {}) {
  const { document, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  Object.assign(globalThis, { document });
  const prepared: BugReportRequest[] = [];
  const submitted: string[] = [];
  /** Every picture handed to the bridge: `<report id>/<index>:<bytes>`. */
  const attached: string[] = [];
  let closed = 0;
  t.after(() => act(() => render(null, root)));
  await act(async () =>
    render(
      h(BugReportSheet, {
        client: { connection: 'open' },
        onPrepare: async (input: BugReportRequest) => {
          prepared.push(input);
          return opts.prepare ? opts.prepare(input) : preview();
        },
        onAttach: async (id: string, index: number, file: Blob) => {
          attached.push(`${id}/${index}:${file.size}`);
          if (opts.attach) await opts.attach(index);
        },
        onSubmit: async (id: string) => {
          submitted.push(id);
          return opts.submit ? opts.submit(id) : { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42 };
        },
        onClose: () => void closed++,
      }),
      root,
    ),
  );
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  const button = (label: string) => Array.from(root.querySelectorAll('button, a.pill')).find((b) => b.textContent?.trim() === label) as unknown as HTMLButtonElement | undefined;
  const tap = async (label: string) => {
    const b = button(label);
    assert.ok(b, `no "${label}" button in: ${root.textContent}`);
    assert.ok(!b.disabled, `"${label}" is disabled`);
    // Not bubbling: linkedom calls an ancestor's listener with the target as `this`, which preact's
    // one shared listener reads as "this element's handler", so a bubbling click would run it once per ancestor.
    await act(async () => void b.dispatchEvent(new DomEvent('click', { bubbles: false, cancelable: true })));
    await settle();
  };
  const type = async (text: string) => {
    const area = root.querySelector('textarea') as unknown as HTMLTextAreaElement;
    area.value = text;
    await act(async () => void area.dispatchEvent(new DomEvent('input', { bubbles: true })));
  };
  const tapScrim = async () => {
    await act(async () => void root.querySelector('.scrim')!.dispatchEvent(new DomEvent('click', { bubbles: false })));
  };
  /** What the phone's file chooser hands back. */
  const pick = async (...files: File[]) => {
    const input = root.querySelector('input[type="file"]') as unknown as HTMLInputElement;
    Object.assign(input, { files });
    await act(async () => void input.dispatchEvent(new DomEvent('change', { bubbles: false })));
    // The pictures' first bytes are read before they are taken.
    await settle();
  };
  const tapLabelled = async (label: string) => {
    const b = root.querySelector(`[aria-label="${label}"]`)!;
    await act(async () => void b.dispatchEvent(new DomEvent('click', { bubbles: false })));
  };
  return { root, prepared, submitted, attached, closed: () => closed, button, tap, type, tapScrim, pick, tapLabelled };
}

test('Report a bug shows the report the bridge built before anything is filed, then files that report', async (t) => {
  const s = await mount(t);
  // Nothing to preview yet. How it will be sent is said up front: the laptop's GitHub CLI first, else a link.
  assert.equal(s.button('Preview')!.disabled, true);
  const how = s.root.textContent!;
  assert.ok(how.indexOf('filed through the GitHub CLI (gh) on your laptop') < how.indexOf('without it you get a link to the filled-in issue form'));
  await s.type('  Taps do nothing  ');
  await s.tap('Preview');
  assert.deepEqual(s.prepared, [{ description: 'Taps do nothing', includeLogs: true, client: { connection: 'open' } }]);
  assert.deepEqual(s.submitted, []);
  // The report is shown as it will read on GitHub: a title and its sections, no Markdown source.
  const shown = s.root.querySelector('.bug-preview')!;
  assert.equal(shown.querySelector('h3')!.textContent, 'Taps do nothing');
  assert.deepEqual([...shown.querySelectorAll('h4')].map((h) => h.textContent), ['What happened']);
  assert.equal(shown.querySelector('.bug-text')!.textContent, 'Taps do nothing');
  assert.doesNotMatch(shown.textContent!, /###/);
  assert.match(s.root.textContent!, /public issue on GitHub, filed by the laptop's GitHub CLI as @octocat/);

  await s.tap('File issue');
  assert.deepEqual(s.submitted, ['r1']);
  assert.match(s.root.textContent!, /Filed as issue #42/);
  const link = s.button('Open issue') as unknown as HTMLAnchorElement;
  assert.equal(link.getAttribute('href'), 'https://github.com/manualonlock/aside-tether/issues/42');
  await s.tap('Done');
  assert.equal(s.closed(), 1);
});

test('Report a bug: the log switch is sent, Back returns to the typed description, and a tap beside the form keeps it', async (t) => {
  const s = await mount(t);
  await s.type('The picture freezes');
  await s.tapScrim();
  assert.equal(s.closed(), 0);
  await s.tap('Include bridge logThe last lines the bridge logged on the laptop.');
  await s.tap('Preview');
  assert.equal(s.prepared[0]!.includeLogs, false);
  await s.tap('Back');
  assert.equal((s.root.querySelector('textarea') as unknown as HTMLTextAreaElement).value, 'The picture freezes');
  assert.deepEqual(s.submitted, []);
});

test('Report a bug without gh on the laptop offers the filled-in form as a link and files nothing', async (t) => {
  const s = await mount(t, { prepare: async () => preview({ via: 'link', login: undefined, shortened: true }) });
  await s.type('Taps do nothing');
  await s.tap('Preview');
  assert.equal(s.button('File issue'), undefined);
  const link = s.button('Open on GitHub') as unknown as HTMLAnchorElement;
  assert.equal(link.getAttribute('href'), preview().url);
  assert.equal(link.getAttribute('target'), '_blank');
  assert.match(s.root.textContent!, /GitHub CLI \(gh\) is missing or signed out/);
  assert.match(s.root.textContent!, /too long for a link, so the form opens with less/);
  assert.deepEqual(s.submitted, []);
  // Opening the form keeps the report here: what the link left out is still to be copied.
  await s.tap('Open on GitHub');
  assert.equal(s.closed(), 0);
  assert.ok(s.root.querySelector('.bug-preview'));
  assert.match(s.root.querySelector('[role="status"]')!.textContent!, /The form opened in a new tab: press Create there/);
  assert.equal(s.button('Back'), undefined);
  await s.tap('Done');
  assert.equal(s.closed(), 1);
});

test("Report a bug falls back to the filled-in form when GitHub refuses the laptop's gh", async (t) => {
  const s = await mount(t, {
    prepare: async () => preview({ shortened: true }),
    submit: async () => {
      throw Object.assign(new Error('Resource not accessible by personal access token'), { maybeCreated: false, status: 502 });
    },
  });
  await s.type('Taps do nothing');
  await s.tap('Preview');
  // While gh can still file it, the link is not offered and its limits are not mentioned.
  assert.equal(s.button('Open on GitHub'), undefined);
  assert.doesNotMatch(s.root.textContent!, /too long for a link/);
  await s.tap('File issue');
  assert.deepEqual(s.submitted, ['r1']);
  assert.equal(s.root.querySelector('[role="alert"]')!.textContent, 'Resource not accessible by personal access token. Nothing was created. Open the filled-in form and press Create there.');
  // The line above the report no longer says the laptop files it.
  assert.doesNotMatch(s.root.textContent!, /filed by the laptop's GitHub CLI as/);
  assert.match(s.root.textContent!, /The laptop's GitHub CLI could not file this, so it opens as a filled-in issue form/);
  // The same report, as a link: no second tap on a button that can only be refused again.
  assert.equal(s.button('File issue'), undefined);
  assert.equal((s.button('Open on GitHub') as unknown as HTMLAnchorElement).getAttribute('href'), preview().url);
  assert.match(s.root.textContent!, /too long for a link, so the form opens with less/);
});

test('Report a bug shows why a report could not be made or filed, and blocks a second filing that could double it', async (t) => {
  const failing = await mount(t, {
    prepare: async () => {
      throw new Error('The bridge did not answer. Check the connection and try again.');
    },
  });
  await failing.type('Taps do nothing');
  await failing.tap('Preview');
  assert.match(failing.root.querySelector('[role="alert"]')!.textContent!, /The bridge did not answer/);
  // Still on the form, ready for another try.
  assert.equal(failing.button('Preview')!.disabled, false);

  const unsure = await mount(t, {
    submit: async () => {
      throw Object.assign(new Error('gh did not answer in time'), { maybeCreated: true, status: 502 });
    },
  });
  await unsure.type('Taps do nothing');
  await unsure.tap('Preview');
  await unsure.tap('File issue');
  assert.match(unsure.root.querySelector('[role="alert"]')!.textContent!, /gh did not answer in time\. It may have been filed\. Check the issues before trying again\./);
  assert.equal(unsure.button('File issue')!.disabled, true);
  // It may exist already: the form would make a second one.
  assert.equal(unsure.button('Open on GitHub'), undefined);
});

test('the report body is cut at its headings, and a heading inside the fenced log stays log text', () => {
  const body = [
    '### What happened', '', 'Taps do nothing', 'on the second tab', '',
    '### Steps to reproduce', '', '_No response_', '',
    '### Environment', '', '- OS: macOS 27 (arm64)', '- Node.js: 26.13.0', '',
    '### Logs', '', '````shell', '# bridge, times in UTC', '[2026-12-21T07:00:00Z] ### not a heading', '```', '', '# bridge.err.log', 'boom', '````',
  ].join('\n');
  assert.deepEqual(reportSections(body), [
    { label: 'What happened', text: 'Taps do nothing\non the second tab', code: null },
    { label: 'Steps to reproduce', text: '_No response_', code: null },
    { label: 'Environment', text: '- OS: macOS 27 (arm64)\n- Node.js: 26.13.0', code: null },
    { label: 'Logs', text: '', code: '# bridge, times in UTC\n[2026-12-21T07:00:00Z] ### not a heading\n```\n\n# bridge.err.log\nboom' },
  ]);
});

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A file of `bytes` bytes that starts as a PNG does, whatever the chooser calls it. */
const picture = (name: string, bytes = 12, type = 'image/png', head: number[] = PNG_HEAD) => {
  const data = new Uint8Array(bytes);
  data.set(head.slice(0, bytes));
  return new File([data], name, { type });
};

test('Report a bug with screenshots: they are shown with the report, go to the laptop only on File issue, then the report is filed', async (t) => {
  const s = await mount(t, {
    prepare: async () => preview({ attachable: true }),
    submit: async () => ({ url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42, attached: 2 }),
  });
  await s.type('Taps do nothing');
  await s.pick(picture('a.png', 10), picture('b.gif', 20, 'image/gif', [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), picture('c.png', 30));
  assert.equal(s.root.querySelectorAll('.bug-picture img').length, 3);
  // Said on the form as soon as there is a picture, not only in the preview.
  assert.match(s.root.textContent!, /Screenshots are published as they are: nothing in them is hidden/);
  await s.tapLabelled('Remove screenshot 2');
  assert.equal(s.root.querySelectorAll('.bug-picture img').length, 2);
  // A tap beside the form keeps picked pictures, as it keeps a typed description.
  await s.tapScrim();
  assert.equal(s.closed(), 0);

  await s.tap('Preview');
  assert.equal(s.prepared[0]!.attachments, 2);
  assert.equal(s.root.querySelectorAll('.bug-shots img').length, 2);
  // Right under the description, before the environment and the log: seen without scrolling past them.
  assert.deepEqual([...s.root.querySelectorAll('.bug-preview h4')].map((h) => h.textContent), ['What happened', 'Screenshots']);
  assert.match(s.root.querySelector('.bug-preview')!.textContent!, /Published as they are: nothing in a picture is hidden/);
  assert.deepEqual(s.attached, []);

  await s.tap('File issue');
  assert.deepEqual(s.attached, ['r1/0:10', 'r1/1:30']);
  assert.deepEqual(s.submitted, ['r1']);
  assert.match(s.root.textContent!, /Filed as issue #42 with 2 screenshots\. Thank you\./);
});

test('Report a bug refuses what is not a picture, a picture over 10 MB and a fifth one', async (t) => {
  const s = await mount(t);
  await s.pick(picture('notes.pdf', 10, 'application/pdf', [0x25, 0x50, 0x44, 0x46]));
  assert.match(s.root.querySelector('[role="alert"]')!.textContent!, /Only PNG, JPEG, GIF and WebP/);
  // Told by its bytes, not by what the chooser calls it: a text file named .png and an empty file are refused,
  await s.pick(picture('renamed.png', 10, 'image/png', [0x3c, 0x68, 0x74, 0x6d, 0x6c]), picture('empty.png', 0));
  assert.match(s.root.querySelector('[role="alert"]')!.textContent!, /Only PNG, JPEG, GIF and WebP/);
  assert.equal(s.root.querySelectorAll('.bug-picture').length, 0);
  // and a real picture that arrives with no type at all is taken.
  await s.pick(picture('from-drive', 10, ''));
  assert.equal(s.root.querySelectorAll('.bug-picture').length, 1);
  assert.equal(s.root.querySelector('[role="alert"]'), null);
  await s.tapLabelled('Remove screenshot 1');
  await s.pick(picture('huge.png', 10 * 1024 * 1024 + 1));
  assert.match(s.root.querySelector('[role="alert"]')!.textContent!, /10 MB at most/);
  assert.equal(s.root.querySelectorAll('.bug-picture').length, 0);
  await s.pick(picture('1.png'), picture('2.png'), picture('3.png'), picture('4.png'), picture('5.png'));
  assert.equal(s.root.querySelectorAll('.bug-picture').length, 4);
  assert.match(s.root.querySelector('[role="alert"]')!.textContent!, /4 pictures at most/);
  // Full: nothing more to add.
  assert.equal(s.button('Add screenshot'), undefined);
});

test('Report a bug: where the laptop cannot attach, the screenshots stay on the phone and the user is told to add them by hand', async (t) => {
  const s = await mount(t, { prepare: async () => preview({ attachable: false, attachWhy: 'GitHub CLI 2.94 cannot attach files; 2.99 or newer can' }) });
  await s.type('Taps do nothing');
  await s.pick(picture('a.png'));
  await s.tap('Preview');
  assert.match(s.root.textContent!, /The laptop cannot attach the screenshots \(GitHub CLI 2\.94 cannot attach files; 2\.99 or newer can\)\. After filing, add them on the issue page by hand\./);
  await s.tap('File issue');
  assert.deepEqual(s.attached, []);
  assert.deepEqual(s.submitted, ['r1']);
  assert.match(s.root.textContent!, /Filed as issue #42\. Thank you\./);
  assert.match(s.root.textContent!, /The screenshots did not go with it: open the issue and add them in a comment\./);

  // Without gh the report is a link, and a link carries text only.
  const link = await mount(t, { prepare: async () => preview({ via: 'link', login: undefined, attachable: false }) });
  await link.type('Taps do nothing');
  await link.pick(picture('a.png'));
  await link.tap('Preview');
  assert.match(link.root.textContent!, /A link carries text only: add the screenshots in the form by hand\./);
  assert.ok(link.button('Open on GitHub'));
});

test('Report a bug: a screenshot that does not reach the laptop files nothing and can be tried again; one gh could not attach is said', async (t) => {
  let fail = true;
  const s = await mount(t, {
    prepare: async () => preview({ attachable: true }),
    attach: async () => {
      if (fail) throw new Error('The bridge did not answer. Check the connection and try again.');
    },
    submit: async () => ({ url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42, attachError: 'HTTP 403' }),
  });
  await s.type('Taps do nothing');
  await s.pick(picture('a.png'));
  await s.tap('Preview');
  await s.tap('File issue');
  assert.deepEqual(s.submitted, []);
  assert.match(s.root.querySelector('[role="alert"]')!.textContent!, /The bridge did not answer/);
  // Nothing was asked of GitHub: it is not a refusal, so the way stays "File issue", not the link.
  assert.doesNotMatch(s.root.textContent!, /Nothing was created/);
  fail = false;
  await s.tap('File issue');
  assert.deepEqual(s.submitted, ['r1']);
  assert.match(s.root.textContent!, /Filed as issue #42\. Thank you\./);
  assert.match(s.root.querySelector('[role="alert"]')!.textContent!, /The laptop did not attach all the screenshots \(HTTP 403\)\. Open the issue and add the missing ones by hand\./);
});

test('Report a bug: no answer to File issue is not called a refusal, and the same report can be sent again', async (t) => {
  let answers = false;
  const s = await mount(t, {
    prepare: async () => preview({ attachable: true }),
    // The phone was locked while the laptop was filing: fetch fails, with no status.
    submit: async () => {
      if (!answers) throw new Error('The bridge did not answer. Check the connection and try again.');
      return { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42, attached: 1 };
    },
  });
  await s.type('Taps do nothing');
  await s.pick(picture('a.png'));
  await s.tap('Preview');
  await s.tap('File issue');
  assert.equal(s.root.querySelector('[role="alert"]')!.textContent, 'The laptop did not answer, so it is not known whether the issue was filed. Tap File issue again: the same report is never filed twice.');
  // Not "Nothing was created", and no form that would make a second issue.
  assert.doesNotMatch(s.root.textContent!, /Nothing was created/);
  assert.equal(s.button('Open on GitHub'), undefined);
  assert.equal(s.button('File issue')!.disabled, false);
  answers = true;
  await s.tap('File issue');
  // The same id again, pictures and all: the bridge answers with the issue it already filed.
  assert.deepEqual(s.submitted, ['r1', 'r1']);
  assert.deepEqual(s.attached, ['r1/0:12', 'r1/0:12']);
  assert.match(s.root.textContent!, /Filed as issue #42 with the screenshot\. Thank you\./);
});

test('Report a bug: a report the laptop no longer has sends the user back to Preview, not to the form or a dead button', async (t) => {
  const expired = () => Object.assign(new Error('This report has expired. Go back and tap Preview again.'), { maybeCreated: false, status: 410 });
  const s = await mount(t, {
    submit: async () => {
      throw expired();
    },
  });
  await s.type('Taps do nothing');
  await s.tap('Preview');
  await s.tap('File issue');
  assert.equal(s.root.querySelector('[role="alert"]')!.textContent, 'This report has expired. Go back and tap Preview again.');
  assert.equal(s.button('File issue')!.disabled, true);
  assert.equal(s.button('Open on GitHub'), undefined);
  assert.equal(s.button('Back')!.disabled, false);

  // The same while a picture is on its way: no button that can only fail again.
  const uploading = await mount(t, {
    prepare: async () => preview({ attachable: true }),
    attach: async () => {
      throw expired();
    },
  });
  await uploading.type('Taps do nothing');
  await uploading.pick(picture('a.png'));
  await uploading.tap('Preview');
  await uploading.tap('File issue');
  assert.match(uploading.root.querySelector('[role="alert"]')!.textContent!, /Go back and tap Preview again\./);
  assert.equal(uploading.button('File issue')!.disabled, true);
  assert.deepEqual(uploading.submitted, []);

  // After a filing that got no answer, an expired report may be a filed one: look first.
  let lost = true;
  const unsure = await mount(t, {
    submit: async () => {
      if (lost) throw new Error('The bridge did not answer. Check the connection and try again.');
      throw expired();
    },
  });
  await unsure.type('Taps do nothing');
  await unsure.tap('Preview');
  await unsure.tap('File issue');
  lost = false;
  await unsure.tap('File issue');
  assert.match(unsure.root.querySelector('[role="alert"]')!.textContent!, /This report has expired.*It may have been filed\. Check the issues before trying again\./);
  assert.equal(unsure.button('File issue')!.disabled, true);
});

test('Report a bug: a picture the laptop refuses is named, and a bridge from before screenshots is said to be the reason', async (t) => {
  const s = await mount(t, {
    prepare: async () => preview({ attachable: true }),
    attach: async (index) => {
      if (index === 1) throw Object.assign(new Error('Only PNG, JPEG, GIF and WebP pictures can be attached.'), { maybeCreated: false, status: 400 });
    },
  });
  await s.type('Taps do nothing');
  await s.pick(picture('a.png'), picture('b.png'));
  await s.tap('Preview');
  await s.tap('File issue');
  assert.equal(s.root.querySelector('[role="alert"]')!.textContent, 'Screenshot 2: Only PNG, JPEG, GIF and WebP pictures can be attached. Go back and remove it.');
  assert.deepEqual(s.submitted, []);

  // A bridge that knows bug reports but not screenshots answers a preview without `attachable`.
  const old = await mount(t);
  await old.type('Taps do nothing');
  await old.pick(picture('a.png'));
  await old.tap('Preview');
  assert.match(old.root.textContent!, /The laptop cannot attach the screenshots \(its bridge is too old for screenshots; update it on the Mac: aside-tether update\)/);
});
