import { splitLogicalCommands, interpretHeredoc, stripRedirect } from './fileSystem.js';

// A minimal browser terminal: renders a scrollback of <pre> blocks plus a
// single auto-growing <textarea> input line. Supports command history
// (Up/Down), multi-line heredoc paste, and delegates `vi`/`nano`/`kubectl
// edit` to a modal via a DOM CustomEvent so this file has no UI-framework
// dependency.
export class Terminal {
  constructor(el, engine, fs, opts = {}) {
    this.el = el;
    this.engine = engine;
    this.fs = fs;
    this.prompt = opts.prompt || 'candidate@ckad ~ $ ';
    this.history = [];
    this.histIndex = 0;
    this.onCommand = opts.onCommand || (() => {});
    this.render();
  }

  render() {
    this.el.innerHTML = '';
    this.el.classList.add('terminal');
    this.screen = document.createElement('div');
    this.screen.className = 'term-screen';
    const inputLine = document.createElement('div');
    inputLine.className = 'term-input-line';
    const promptSpan = document.createElement('span');
    promptSpan.className = 'term-prompt';
    promptSpan.textContent = this.prompt;
    this.textarea = document.createElement('textarea');
    this.textarea.className = 'term-textarea';
    this.textarea.rows = 1;
    this.textarea.spellcheck = false;
    this.textarea.autocapitalize = 'off';
    this.textarea.setAttribute('autocomplete', 'off');
    inputLine.append(promptSpan, this.textarea);
    this.el.append(this.screen, inputLine);
    this.textarea.addEventListener('keydown', (e) => this.onKeyDown(e));
    this.textarea.addEventListener('input', () => this.autoGrow());
    this.el.addEventListener('click', () => this.focus());
  }

  focus() {
    this.textarea.focus();
  }

  autoGrow() {
    this.textarea.style.height = 'auto';
    this.textarea.style.height = this.textarea.scrollHeight + 'px';
  }

  reset(welcomeText) {
    this.screen.innerHTML = '';
    this.history = [];
    this.histIndex = 0;
    this.textarea.value = '';
    if (welcomeText) this.printBlock(welcomeText, 'term-welcome');
  }

  printBlock(text, cls = '') {
    const pre = document.createElement('pre');
    pre.className = 'term-block ' + cls;
    pre.textContent = text;
    this.screen.appendChild(pre);
    this.scrollToBottom();
  }

  scrollToBottom() {
    this.el.scrollTop = this.el.scrollHeight;
  }

  onKeyDown(e) {
    const hasNewline = this.textarea.value.includes('\n');
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      this.submit();
    } else if (e.key === 'ArrowUp' && !hasNewline) {
      e.preventDefault();
      this.historyUp();
    } else if (e.key === 'ArrowDown' && !hasNewline) {
      e.preventDefault();
      this.historyDown();
    } else if (e.key === 'c' && e.ctrlKey) {
      e.preventDefault();
      this.printBlock(this.prompt + this.textarea.value + '^C');
      this.textarea.value = '';
      this.autoGrow();
    } else if (e.key === 'l' && e.ctrlKey) {
      e.preventDefault();
      this.screen.innerHTML = '';
    }
  }

  historyUp() {
    if (this.histIndex > 0) {
      this.histIndex--;
      this.textarea.value = this.history[this.histIndex];
      this.autoGrow();
    }
  }

  historyDown() {
    if (this.histIndex < this.history.length - 1) {
      this.histIndex++;
      this.textarea.value = this.history[this.histIndex];
    } else {
      this.histIndex = this.history.length;
      this.textarea.value = '';
    }
    this.autoGrow();
  }

  submit() {
    const raw = this.textarea.value;
    this.textarea.value = '';
    this.autoGrow();
    if (raw.trim() === '') {
      this.printBlock(this.prompt);
      return;
    }
    this.history.push(raw);
    this.histIndex = this.history.length;
    this.runSubmission(raw);
    this.onCommand(raw);
  }

  runSubmission(raw) {
    const logical = splitLogicalCommands(raw);
    for (const item of logical) {
      if (item.type === 'heredoc') {
        this.printBlock(this.prompt + item.prefixLine);
        item.body.split('\n').forEach((l) => this.printBlock('heredoc> ' + l));
        this.printBlock('heredoc> ' + (item.prefixLine.match(/<<-?\s*['"]?([A-Za-z0-9_]+)/) || [, 'EOF'])[1]);
        const info = interpretHeredoc(item.prefixLine);
        try {
          if (info.action === 'write') {
            const existing = info.append ? (this.fs.read(info.filename) || '') : '';
            this.fs.write(info.filename, existing + (existing ? '\n' : '') + item.body);
          } else {
            const out = this.engine.applyManifestText(item.body, { mode: info.action });
            this.printBlock(out);
          }
        } catch (e) {
          this.printBlock('error: ' + e.message, 'term-error');
        }
        continue;
      }

      const line = item.line;
      this.printBlock(this.prompt + line);
      if (/^\s*(clear|cls)\s*$/.test(line)) {
        this.screen.innerHTML = '';
        continue;
      }
      const { command, redirect } = stripRedirect(line);
      const result = this.engine.runLine(redirect ? command : line);
      if (result.edit) {
        this.openEditor(result.edit);
        continue;
      }
      if (redirect && !result.isError) {
        const existing = redirect.append ? (this.fs.read(redirect.filename) || '') : '';
        this.fs.write(redirect.filename, existing + (existing ? '\n' : '') + (result.output || ''));
      } else if (result.output) {
        this.printBlock(result.output, result.isError ? 'term-error' : '');
      }
    }
  }

  openEditor(editInfo) {
    const event = new CustomEvent('ckad:openEditor', {
      detail: {
        filename: editInfo.filename,
        content: editInfo.initialContent,
        onSave: (text) => {
          const res = editInfo.commit(text);
          this.printBlock((res.output || '') , res.isError ? 'term-error' : '');
          this.focus();
        },
        onCancel: () => {
          this.printBlock('(edit cancelled, no changes made)');
          this.focus();
        },
      },
    });
    document.dispatchEvent(event);
  }
}
