/**
 * Lightweight zero-dependency terminal UI matching the M8 installer UX reference.
 * Supports arrow-key interactive prompts on TTYs, line fallback on piped stdin,
 * and clean dependency injection via `PromptIO` for tests.
 */
import { createInterface } from 'node:readline';

export interface SelectOption<T> {
  value: T;
  label: string;
}

export interface PromptIO {
  write: (text: string) => void;
  select: <T>(opts: { message: string; options: SelectOption<T>[]; defaultIndex?: number }) => Promise<T>;
  confirm: (opts: { message: string; yesLabel: string; noLabel: string; defaultValue: boolean }) => Promise<boolean>;
}

const useColor = () => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const green = (s: string) => (useColor() ? `\x1b[32m${s}\x1b[0m` : s);
const yellow = (s: string) => (useColor() ? `\x1b[33m${s}\x1b[0m` : s);
const red = (s: string) => (useColor() ? `\x1b[31m${s}\x1b[0m` : s);
const cyan = (s: string) => (useColor() ? `\x1b[36m${s}\x1b[0m` : s);
const dim = (s: string) => (useColor() ? `\x1b[2m${s}\x1b[0m` : s);

export class PromptPrinter {
  private io: PromptIO;
  constructor(io: PromptIO) {
    this.io = io;
  }

  intro(title: string): void {
    this.io.write(`\n${dim('┌')}  ${title}\n${dim('│')}\n`);
  }

  step(title: string): void {
    this.io.write(`${cyan('◇')}  ${title}\n`);
  }

  ok(msg: string): void {
    this.io.write(`${dim('│')}  ${green('✓')} ${msg}\n`);
  }

  warn(msg: string): void {
    const lines = msg.split('\n');
    this.io.write(`${dim('│')}  ${yellow('⚠')} ${lines[0]}\n`);
    for (const line of lines.slice(1)) {
      this.io.write(`${dim('│')}    ${line}\n`);
    }
  }

  info(msg: string): void {
    const lines = msg.split('\n');
    for (const line of lines) {
      this.io.write(`${dim('│')}  ${line}\n`);
    }
  }

  fail(msg: string): void {
    const lines = msg.split('\n');
    this.io.write(`${dim('│')}  ${red('✗')} ${lines[0]}\n`);
    for (const line of lines.slice(1)) {
      this.io.write(`${dim('│')}    ${line}\n`);
    }
  }

  gap(): void {
    this.io.write(`${dim('│')}\n`);
  }

  outro(heading: string, lines: string[] = []): void {
    this.io.write(`${dim('└')}  ${heading}\n`);
    for (const line of lines) {
      this.io.write(line ? `   ${line}\n` : '\n');
    }
  }

  select<T>(opts: { message: string; options: SelectOption<T>[]; defaultIndex?: number }): Promise<T> {
    return this.io.select(opts);
  }

  confirm(opts: { message: string; yesLabel: string; noLabel: string; defaultValue: boolean }): Promise<boolean> {
    return this.io.confirm(opts);
  }
}

export function createTerminalPromptIO(
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout,
): PromptIO {
  const write = (text: string) => {
    output.write(text);
  };

  async function select<T>(opts: { message: string; options: SelectOption<T>[]; defaultIndex?: number }): Promise<T> {
    if (opts.options.length === 0) throw new Error('select requires at least one option');
    const def = Math.min(Math.max(opts.defaultIndex ?? 0, 0), opts.options.length - 1);

    if (!input.isTTY || !output.isTTY) {
      write(`${cyan('◆')}  ${opts.message}\n`);
      opts.options.forEach((o, i) => {
        write(`${dim('│')}  ${i === def ? '●' : '○'} [${i + 1}] ${o.label}\n`);
      });
      const ans = (await readLine(input)).trim();
      if (!ans) return opts.options[def]!.value;
      const n = Number(ans);
      if (Number.isInteger(n) && n >= 1 && n <= opts.options.length) return opts.options[n - 1]!.value;
      const byVal = opts.options.find((o) => String(o.value) === ans || o.label.toLowerCase() === ans.toLowerCase());
      return (byVal ?? opts.options[def]!).value;
    }

    return new Promise<T>((resolveSelect, rejectSelect) => {
      let idx = def;
      let renderedLines = 0;

      const render = (done = false) => {
        if (renderedLines > 0) write(`\x1b[${renderedLines}A\x1b[J`);
        const lines: string[] = [];
        lines.push(`${done ? green('◇') : cyan('◆')}  ${opts.message}`);
        if (done) {
          lines.push(`${dim('│')}  ${dim(opts.options[idx]!.label)}`);
          lines.push(`${dim('│')}`);
        } else {
          opts.options.forEach((o, i) => {
            const bullet = i === idx ? green('●') : dim('○');
            lines.push(`${dim('│')}  ${bullet} ${i === idx ? o.label : dim(o.label)}`);
          });
        }
        write(lines.join('\n') + '\n');
        renderedLines = lines.length;
      };

      const cleanup = () => {
        input.removeListener('data', onData);
        if (input.isTTY) input.setRawMode(false);
        input.pause();
      };

      const onData = (buf: Buffer) => {
        const s = buf.toString('utf8');
        if (s === '\x03') {
          cleanup();
          write('\n');
          rejectSelect(new Error('Setup cancelled.'));
          return;
        }
        if (s === '\r' || s === '\n') {
          cleanup();
          render(true);
          resolveSelect(opts.options[idx]!.value);
          return;
        }
        if (s === '\x1b[A' || s === 'k') {
          idx = (idx - 1 + opts.options.length) % opts.options.length;
          render();
        } else if (s === '\x1b[B' || s === 'j') {
          idx = (idx + 1) % opts.options.length;
          render();
        } else if (/^[1-9]$/.test(s)) {
          const n = Number(s) - 1;
          if (n < opts.options.length) {
            idx = n;
            render();
          }
        }
      };

      input.setRawMode(true);
      input.resume();
      render();
      input.on('data', onData);
    });
  }

  async function confirm(opts: { message: string; yesLabel: string; noLabel: string; defaultValue: boolean }): Promise<boolean> {
    if (!input.isTTY || !output.isTTY) {
      const yesPart = `${opts.defaultValue ? '●' : '○'} ${opts.yesLabel}`;
      const noPart = `${!opts.defaultValue ? '●' : '○'} ${opts.noLabel}`;
      write(`${cyan('◆')}  ${opts.message}\n${dim('│')}  ${yesPart}  /  ${noPart}\n`);
      const ans = (await readLine(input)).trim().toLowerCase();
      if (!ans) return opts.defaultValue;
      if (ans === 'y' || ans === 'yes') return true;
      if (ans === 'n' || ans === 'no') return false;
      return opts.defaultValue;
    }

    return new Promise<boolean>((resolveConfirm, rejectConfirm) => {
      let val = opts.defaultValue;
      let renderedLines = 0;

      const render = (done = false) => {
        if (renderedLines > 0) write(`\x1b[${renderedLines}A\x1b[J`);
        const lines: string[] = [];
        lines.push(`${done ? green('◇') : cyan('◆')}  ${opts.message}`);
        if (done) {
          lines.push(`${dim('│')}  ${dim(val ? opts.yesLabel : opts.noLabel)}`);
          lines.push(`${dim('│')}`);
        } else {
          const yesPart = `${val ? green('●') : dim('○')} ${val ? opts.yesLabel : dim(opts.yesLabel)}`;
          const noPart = `${!val ? green('●') : dim('○')} ${!val ? opts.noLabel : dim(opts.noLabel)}`;
          lines.push(`${dim('│')}  ${yesPart}  ${dim('/')}  ${noPart}`);
        }
        write(lines.join('\n') + '\n');
        renderedLines = lines.length;
      };

      const cleanup = () => {
        input.removeListener('data', onData);
        if (input.isTTY) input.setRawMode(false);
        input.pause();
      };

      const onData = (buf: Buffer) => {
        const s = buf.toString('utf8');
        if (s === '\x03') {
          cleanup();
          write('\n');
          rejectConfirm(new Error('Setup cancelled.'));
          return;
        }
        if (s === '\r' || s === '\n') {
          cleanup();
          render(true);
          resolveConfirm(val);
          return;
        }
        if (s === '\x1b[D' || s === '\x1b[C' || s === '\t' || s === 'h' || s === 'l') {
          val = !val;
          render();
        } else if (s === 'y' || s === 'Y') {
          val = true;
          render();
        } else if (s === 'n' || s === 'N') {
          val = false;
          render();
        }
      };

      input.setRawMode(true);
      input.resume();
      render();
      input.on('data', onData);
    });
  }

  return { write, select, confirm };
}

function readLine(input: NodeJS.ReadStream): Promise<string> {
  return new Promise((resolveLine) => {
    const rl = createInterface({ input });
    rl.once('line', (line) => {
      rl.close();
      resolveLine(line);
    });
    rl.once('close', () => resolveLine(''));
  });
}
