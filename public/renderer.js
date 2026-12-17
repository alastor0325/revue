import {
  state, drafts, draftKey, lineKey,
  getComment, setComment, deleteComment, commentsForPatch,
  getGeneralComment, setGeneralComment,
  approvePatch, unapprovePatch, denyPatch, undenyPatch,
  COMMIT_FILE, COMMIT_KEY,
} from './state.js';
import {
  saveCommentNow, saveDecisionNow, saveRevisionsNow,
  scheduleDraftSave, saveDraftNow, scheduleGeneralCommentSave,
  refreshPromptBar,
} from './persistence.js';
import { getRevisionList } from './revisions.js';
import { highlightDiffLines, highlightFromSources, highlightSource, languageClass, mapCommentText } from './highlight.js';
import { mountRichView } from './richdiff.js';
import {
  getSidebarCollapsed, setSidebarCollapsed, isRenderedView, setRenderedView,
  isFileCollapsed, setFileCollapsed, savePatch, saveRevisionView,
} from './layout.js';

// ── DOM helpers ────────────────────────────────────────────────────────────
function $(sel, root) { return (root || document).querySelector(sel); }
function $$(sel, root) { return [...(root || document).querySelectorAll(sel)]; }

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Links in commit text and code comments ─────────────────────────────────
// Commit titles and messages, and comments in the code (contentCell): URLs
// become links, and so do issue references matched by `rules` — per repo,
// from the server (src/links.js): "Bug 1234567" to Bugzilla in Mozilla repos,
// "#123" to GitHub in GitHub repos.  Returns escaped HTML.
const URL_RE = /https?:\/\/[^\s<>"']+/g;
const linkTag = (href, text) =>
  `<a class="commit-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;

// Each rule's pattern compiled once: code lines call linkifyText many times.
const ruleRegExps = new WeakMap(); // rule → RegExp
function ruleRegExp(rule) {
  if (!ruleRegExps.has(rule)) ruleRegExps.set(rule, new RegExp(rule.pattern, 'gi'));
  return ruleRegExps.get(rule);
}

export function linkifyText(text, rules = state.linkRules) {
  text = String(text ?? '');
  const spans = [];
  for (const m of text.matchAll(URL_RE)) {
    // Sentence punctuation and an unmatched ")" after a URL aren't part of it.
    let url = m[0].replace(/[.,;:!?]+$/, '');
    if (url.endsWith(')') && !url.includes('(')) url = url.slice(0, -1);
    spans.push({ start: m.index, end: m.index + url.length, href: url });
  }
  for (const rule of rules || []) {
    for (const m of text.matchAll(ruleRegExp(rule))) {
      spans.push({ start: m.index, end: m.index + m[0].length, href: rule.url.replace('$1', m[1]) });
    }
  }
  // Earliest first; on overlap the first kept wins (URLs were added first),
  // so a reference inside a URL isn't linked again.
  spans.sort((x, y) => x.start - y.start);
  let out = '';
  let last = 0;
  for (const sp of spans) {
    if (sp.start < last) continue;
    out += escapeHtml(text.slice(last, sp.start)) + linkTag(sp.href, text.slice(sp.start, sp.end));
    last = sp.end;
  }
  return out + escapeHtml(text.slice(last));
}

// Pre-rendered patch elements. Each entry: { el, diffWrap, navItemsEl }.
// All are kept in #files-changed; only the active one is visible (display:'').
export const patchEls = [];

// ── Submit button state ────────────────────────────────────────────────────
export function updateSubmitButton() {
  const btn = $('#btn-submit');
  const warn = $('#submit-warning');

  const hasActivity =
    state.approved.size > 0 ||
    state.denied.size > 0 ||
    state.patches.some((p) =>
      commentsForPatch(p.hash).length > 0 ||
      getGeneralComment(p.hash).trim().length > 0
    );

  if (hasActivity) {
    btn.disabled = false;
    warn.textContent = '';
  } else {
    btn.disabled = true;
    warn.textContent = 'Review at least one patch before generating the prompt';
  }
}

// ── Inline comment form ────────────────────────────────────────────────────
// When a form closes (cancel, click elsewhere, click same line again), the
// line needs to fall back to whatever indicator best reflects current state.
// Draft wins so a pending edit of a saved comment is still discoverable —
// otherwise both the saved-comment-display row (removed when the form
// opened) AND the draft row would be invisible and the user has no idea
// where their unsaved typing went.
export function restoreLineDisplay(trLine, patchHash, filePath, line, key) {
  const dk = draftKey(patchHash, filePath, key);
  const draftText = drafts[dk];
  if (draftText && draftText.trim()) {
    renderDraftDisplay(trLine, patchHash, filePath, line, key);
  } else if (getComment(patchHash, filePath, key)) {
    renderCommentDisplay(trLine, patchHash, filePath, line, key);
  }
}

export function removeExistingForm() {
  const existing = $('.comment-form-row');
  if (existing) {
    const ctx = existing._draftContext;
    existing.remove();
    if (ctx) restoreLineDisplay(ctx.tr, ctx.patchHash, ctx.filePath, ctx.line, ctx.key);
  }
}

export function showCommentForm(tr, patchHash, filePath, line, key) {
  removeExistingForm();

  const formRow = document.createElement('tr');
  formRow.className = 'comment-form-row';
  formRow.innerHTML = `
    <td colspan="3">
      <div class="comment-form-inner">
        <textarea placeholder="Leave a comment on this line…" autofocus></textarea>
        <div class="comment-actions">
          <button class="btn-cancel">Cancel</button>
          <button class="btn-discard">Discard draft</button>
          <button class="btn-save">Save comment</button>
        </div>
      </div>
    </td>`;

  tr.after(formRow);
  formRow._draftContext = { tr, patchHash, filePath, line, key };

  const textarea = formRow.querySelector('textarea');
  const dk = draftKey(patchHash, filePath, key);
  const existing = getComment(patchHash, filePath, key);
  textarea.value = existing ? existing.text : (drafts[dk] || '');
  textarea.focus();

  textarea.addEventListener('input', () => {
    drafts[dk] = textarea.value;
    scheduleDraftSave(dk, textarea.value);
  });

  formRow.querySelector('.btn-cancel').addEventListener('click', () => {
    formRow.remove();
    restoreLineDisplay(tr, patchHash, filePath, line, key);
  });

  formRow.querySelector('.btn-discard').addEventListener('click', () => {
    delete drafts[dk];
    saveDraftNow(dk, null);
    formRow.remove();
  });

  formRow.querySelector('.btn-save').addEventListener('click', () => {
    const text = textarea.value.trim();
    if (!text) return;
    delete drafts[dk];
    const commentObj = {
      patchHash,
      file: filePath,
      line: line.newLineNum != null ? line.newLineNum : line.oldLineNum,
      lineContent: line.content,
      text,
    };
    setComment(patchHash, filePath, key, commentObj);
    // Drop the now-stale draft from disk in the same flush so a reload doesn't
    // resurrect it after the comment has been saved.
    saveDraftNow(dk, null);
    saveCommentNow(patchHash, filePath, key, commentObj);
    updateSubmitButton();
    formRow.remove();
    renderCommentDisplay(tr, patchHash, filePath, line, key);
  });
}

// Wire a diff line <tr> so clicking its content opens/toggles a comment form,
// and restore any existing draft/saved-comment indicator. Shared by hunk lines
// and dynamically-expanded context lines so a comment can be left on any line.
export function wireLineComment(tr, patchHash, filePath, line) {
  const key = lineKey(line);
  tr.dataset.filePath = filePath;
  tr.dataset.lineKey = key;
  tr.querySelector('.ln-content').addEventListener('click', (e) => {
    if (window.getSelection().toString().length > 0) return;
    if (e.target.closest('a')) return; // a link in the code opens, not the comment form
    const next = tr.nextElementSibling;
    if (next && next.classList.contains('comment-form-row')) {
      const ctx = next._draftContext;
      next.remove();
      if (ctx) restoreLineDisplay(ctx.tr, ctx.patchHash, ctx.filePath, ctx.line, ctx.key);
      return;
    }
    removeExistingForm();
    showCommentForm(tr, patchHash, filePath, line, key);
  });
  // Draft wins so reloading the page never hides a pending edit behind the
  // older saved-comment row.
  restoreLineDisplay(tr, patchHash, filePath, line, key);
}

export function renderCommentDisplay(trLine, patchHash, filePath, line, key) {
  const next = trLine.nextElementSibling;
  if (next && next.classList.contains('comment-display-row') && next.dataset.lineKey === key) {
    next.remove();
  }

  const comment = getComment(patchHash, filePath, key);
  if (!comment) return;

  const lineNum = line.newLineNum != null ? line.newLineNum : line.oldLineNum;
  const displayRow = document.createElement('tr');
  displayRow.className = 'comment-display-row';
  displayRow.dataset.lineKey = key;
  displayRow.innerHTML = `
    <td colspan="3">
      <div class="comment-display-inner">
        <div style="flex:1">
          <div class="comment-meta">Line ${lineNum} · ${escapeHtml(filePath)}</div>
          <div class="comment-body">${escapeHtml(comment.text)}</div>
        </div>
        <button class="btn-delete-comment" title="Delete comment">×</button>
      </div>
    </td>`;

  trLine.after(displayRow);

  displayRow.querySelector('.btn-delete-comment').addEventListener('click', () => {
    deleteComment(patchHash, filePath, key);
    saveCommentNow(patchHash, filePath, key, null);
    updateSubmitButton();
    displayRow.remove();
  });

  displayRow.querySelector('.comment-body').style.cursor = 'pointer';
  displayRow.querySelector('.comment-body').addEventListener('click', () => {
    displayRow.remove();
    showCommentForm(trLine, patchHash, filePath, line, key);
  });
}

export function renderDraftDisplay(trLine, patchHash, filePath, line, key) {
  // Remove any existing draft row OR (stale) comment-display row for this
  // line first.  The draft row always replaces them because draft text
  // represents the user's latest unsaved intent — including unsaved edits
  // of a previously saved comment.
  const next = trLine.nextElementSibling;
  if (next && (next.classList.contains('comment-draft-row') || next.classList.contains('comment-display-row')) && next.dataset.lineKey === key) {
    next.remove();
  }

  const dk = draftKey(patchHash, filePath, key);
  const text = drafts[dk];
  if (!text || !text.trim()) return;

  const lineNum = line.newLineNum != null ? line.newLineNum : line.oldLineNum;
  const displayRow = document.createElement('tr');
  displayRow.className = 'comment-draft-row';
  displayRow.dataset.lineKey = key;
  displayRow.innerHTML = `
    <td colspan="3">
      <div class="comment-draft-inner">
        <div style="flex:1">
          <div class="comment-meta"><span class="draft-badge">Draft</span> Line ${lineNum} · ${escapeHtml(filePath)}</div>
          <div class="comment-body comment-draft-body">${escapeHtml(text)}</div>
        </div>
      </div>
    </td>`;

  trLine.after(displayRow);

  displayRow.querySelector('.comment-draft-inner').addEventListener('click', () => {
    displayRow.remove();
    showCommentForm(trLine, patchHash, filePath, line, key);
  });
}

// ── Commit message comment section ─────────────────────────────────────────
export function renderCommitMessageSection(container, patchHash, commitMessage, disabled) {
  const box = document.createElement('div');
  box.className = 'commit-msg-block';

  const header = document.createElement('div');
  header.className = 'commit-msg-header';
  header.textContent = 'Commit message';
  box.appendChild(header);

  const firstNewline = commitMessage.indexOf('\n');
  const subject = firstNewline >= 0 ? commitMessage.slice(0, firstNewline).trim() : commitMessage;
  const bodyText = firstNewline >= 0 ? commitMessage.slice(firstNewline).trim() : '';

  const subjectEl = document.createElement('div');
  subjectEl.className = 'commit-msg-subject';
  subjectEl.innerHTML = linkifyText(subject);
  box.appendChild(subjectEl);

  const msgEl = document.createElement('div');
  msgEl.className = 'commit-msg-text' + (bodyText ? '' : ' commit-msg-text-empty');
  if (bodyText) {
    msgEl.innerHTML = linkifyText(bodyText);
  }
  box.appendChild(msgEl);

  const commentEl = document.createElement('div');
  box.appendChild(commentEl);

  const formEl = document.createElement('div');
  box.appendChild(formEl);

  function refreshComment() {
    commentEl.innerHTML = '';
    commentEl.className = '';
    // Draft wins: a pending edit of an already-saved commit-message comment
    // must stay discoverable, otherwise opening the form to tweak it and
    // clicking away looks like the typing was thrown away.
    const draftText = drafts[draftKey(patchHash, COMMIT_FILE, COMMIT_KEY)];
    const c = getComment(patchHash, COMMIT_FILE, COMMIT_KEY);
    if (draftText && draftText.trim()) {
      commentEl.className = 'comment-draft-row';
      commentEl.innerHTML = `
        <div class="comment-draft-inner" style="cursor:pointer">
          <div style="flex:1">
            <div class="comment-meta"><span class="draft-badge">Draft</span> Commit message</div>
            <div class="comment-body comment-draft-body">${escapeHtml(draftText)}</div>
          </div>
        </div>`;
      commentEl.querySelector('.comment-draft-inner').addEventListener('click', showForm);
      return;
    }
    if (!c) return;
    commentEl.className = 'comment-display-row';
    commentEl.innerHTML = `
      <div class="comment-display-inner">
        <div style="flex:1">
          <div class="comment-meta">Commit message</div>
          <div class="comment-body">${escapeHtml(c.text)}</div>
        </div>
        <button class="btn-delete-comment" title="Delete comment">×</button>
      </div>`;
    commentEl.querySelector('.btn-delete-comment').addEventListener('click', () => {
      deleteComment(patchHash, COMMIT_FILE, COMMIT_KEY);
      saveCommentNow(patchHash, COMMIT_FILE, COMMIT_KEY, null);
      updateSubmitButton();
      refreshComment();
    });
    const body = commentEl.querySelector('.comment-body');
    body.style.cursor = 'pointer';
    body.addEventListener('click', showForm);
  }

  function showForm() {
    if (disabled) return;
    if (window.getSelection().toString().length > 0) return;
    formEl.innerHTML = `
      <div class="comment-form-inner">
        <textarea placeholder="Leave feedback on this commit message…" autofocus></textarea>
        <div class="comment-actions">
          <button class="btn-cancel">Cancel</button>
          <button class="btn-discard">Discard draft</button>
          <button class="btn-save">Save comment</button>
        </div>
      </div>`;
    const dk = draftKey(patchHash, COMMIT_FILE, COMMIT_KEY);
    const existing = getComment(patchHash, COMMIT_FILE, COMMIT_KEY);
    const ta = formEl.querySelector('textarea');
    ta.value = existing ? existing.text : (drafts[dk] || '');
    ta.focus();
    ta.addEventListener('input', () => {
      drafts[dk] = ta.value;
      scheduleDraftSave(dk, ta.value);
    });
    formEl.querySelector('.btn-cancel').addEventListener('click', () => { formEl.innerHTML = ''; refreshComment(); });
    formEl.querySelector('.btn-discard').addEventListener('click', () => {
      delete drafts[dk];
      saveDraftNow(dk, null);
      formEl.innerHTML = '';
      refreshComment();
    });
    formEl.querySelector('.btn-save').addEventListener('click', () => {
      const text = ta.value.trim();
      if (!text) return;
      delete drafts[dk];
      const commentObj = {
        patchHash, file: COMMIT_FILE, line: 0, lineContent: commitMessage, text,
      };
      setComment(patchHash, COMMIT_FILE, COMMIT_KEY, commentObj);
      saveDraftNow(dk, null);
      saveCommentNow(patchHash, COMMIT_FILE, COMMIT_KEY, commentObj);
      updateSubmitButton();
      formEl.innerHTML = '';
      refreshComment();
    });
  }

  if (!disabled) {
    for (const el of [subjectEl, msgEl]) {
      el.style.cursor = 'pointer';
      el.title = 'Click to leave feedback on this commit message';
      // A link opens its page; it doesn't start a comment.
      el.addEventListener('click', (e) => { if (!e.target.closest('a')) showForm(); });
    }
  }

  refreshComment();
  container.appendChild(box);
}

// ── Diff rendering ─────────────────────────────────────────────────────────

/**
 * Insert an expand-context row into `table` before `insertBeforeEl` (or at
 * the end if null).  Manages its own hidden-line range and re-renders its
 * buttons after each expansion click.
 *
 * hiddenEnd may be null when the file length is not yet known (after-last-
 * hunk case); it is updated from the server's totalLines response.
 * `sources` is the file's fileSources entry, used to colour the new lines.
 */
export function renderExpandRow(table, patchHash, filePath, hiddenStart, hiddenEnd, insertBeforeEl, sources = null) {
  if (hiddenEnd !== null && hiddenStart > hiddenEnd) return;

  const CHUNK = 20;
  let curStart = hiddenStart;
  let curEnd   = hiddenEnd; // null = unknown (after last hunk)

  // Whether this row sits before the first hunk or after the last hunk
  const isFileTop    = hiddenStart === 1 && insertBeforeEl !== null;
  const isFileBottom = insertBeforeEl === null;

  const tr = document.createElement('tr');
  tr.className = 'expand-context-row';

  // 'up'   — show lines just above the hunk below (near curEnd), insert below bar → curEnd retreats
  //          (between hunks this button is in the lower hunk's @@ row)
  // 'down' — between hunks: show lines just below the hunk above (near curStart), insert above bar → curStart advances
  //          after last hunk: advance curStart forward, insert above bar (bar stays at bottom)
  function run(action) {
    if (action === 'up') {
      const end = curEnd ?? curStart + CHUNK - 1;
      load(Math.max(end - CHUNK + 1, curStart), end, false);
    } else if (action === 'down' && isFileBottom) {
      load(curStart, Math.min(curStart + CHUNK - 1, curEnd ?? curStart + CHUNK - 1), true);
    } else if (action === 'down') {
      load(curStart, Math.min(curStart + CHUNK - 1, curEnd), true);
    } else if (action === 'small') {
      load(curStart, curEnd, true);
    }
  }

  // Single delegated listener on tr — survives all tr.innerHTML replacements
  tr.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (btn) run(btn.dataset.action);
  });

  // Between hunks, ↑ reveals the lines just above the lower hunk, so it sits
  // in that hunk's @@ row rather than in this bar.
  let headerUp = null;
  if (!isFileTop && !isFileBottom) {
    headerUp = document.createElement('button');
    headerUp.className = 'btn-exp btn-exp-header';
    headerUp.dataset.action = 'up';
    headerUp.textContent = '↑ 20 Lines';
    headerUp.addEventListener('click', () => run('up'));
    insertBeforeEl.firstElementChild.prepend(headerUp);
  }

  function close() {
    tr.remove();
    headerUp?.remove();
  }

  function rebuild() {
    const count = curEnd !== null ? curEnd - curStart + 1 : null;
    const small = count !== null && count <= CHUNK;
    let btns;
    if (small) {
      btns = `<button class="btn-exp" data-action="small">↕ ${count} Line${count === 1 ? '' : 's'}</button>`;
    } else if (isFileTop) {
      btns = `<button class="btn-exp" data-action="up">↑ 20 Lines</button>`;
    } else {
      btns = `<button class="btn-exp" data-action="down">↓ 20 Lines</button>`;
    }
    if (headerUp) headerUp.hidden = small;
    tr.innerHTML = `<td colspan="3"><div class="expand-context-btns">${btns}</div></td>`;
  }

  async function load(fetchStart, fetchEnd, fromTop) {
    const parent = tr.parentNode;
    if (!parent) return;

    if (headerUp) headerUp.hidden = true;
    tr.innerHTML = `<td colspan="3"><div class="expand-context-btns"><span class="expander-loading">Loading…</span></div></td>`;

    try {
      const resp = await fetch(
        `api/filecontext?hash=${encodeURIComponent(patchHash)}&file=${encodeURIComponent(filePath)}&start=${fetchStart}&end=${fetchEnd}`
      );
      if (!resp.ok) {
        console.error(`filecontext: HTTP ${resp.status} for ${filePath}`);
        rebuild();
        return;
      }
      const data = await resp.json();

      if (curEnd === null && data.totalLines != null) curEnd = data.totalLines;

      if (!Array.isArray(data.lines) || data.lines.length === 0) {
        if (curEnd !== null && curStart > curEnd) close();
        else rebuild();
        return;
      }

      // fromTop=true  → insert before tr (rows appear above the expand bar)
      // fromTop=false → insert before tr.nextSibling (rows appear below the bar)
      const anchor = fromTop ? tr : tr.nextSibling;
      // The server tags these as context lines, with new-side line numbers.
      const hl = highlightLines(data.lines, filePath, sources);
      data.lines.forEach((line, i) => {
        const row = document.createElement('tr');
        row.className = 'line-context line-context-expanded';
        row.innerHTML = `
          <td class="ln-old">${line.oldLineNum != null ? line.oldLineNum : ''}</td>
          <td class="ln-new">${line.newLineNum != null ? line.newLineNum : ''}</td>
          ${contentCell(' ', line.content, hl && hl[i], filePath)}`;
        parent.insertBefore(row, anchor);
        // Treat expanded context lines like any other line so comments can be
        // left on them too.
        wireLineComment(row, patchHash, filePath, line);
      });

      if (fromTop) curStart = fetchEnd + 1;
      else         curEnd   = fetchStart - 1;

      if (curEnd !== null && curStart > curEnd) close();
      else rebuild();
    } catch (err) {
      console.error('Failed to load context lines:', err);
      rebuild();
    }
  }

  rebuild();
  if (insertBeforeEl) table.insertBefore(tr, insertBeforeEl);
  else                table.appendChild(tr);
}

// parseDiff marks a file git found under another path (src/git.js).
const isRenamed = (f) => !!f.renamed;

// The stats of a file header or sidebar entry: "+N -M", after a Renamed badge
// for a renamed file.  A rename without edits shows the badge alone, because
// "+0 -0" looks like a broken diff.  A binary file has a Binary badge instead.
function fileStatsHtml(f) {
  const renamed = isRenamed(f) ? '<span class="file-rename-badge">Renamed</span>' : '';
  if (f.binary) return `${renamed}<span class="file-binary-badge">Binary</span>`;
  if (renamed && f.hunks.length === 0) return renamed;
  const { added, removed } = countStats(f.hunks);
  return `${renamed}<span class="stat-add">+${added}</span><span class="stat-del">-${removed}</span>`;
}

export function countStats(hunks) {
  let added = 0, removed = 0;
  for (const hunk of hunks) {
    for (const l of hunk.lines) {
      if (l.type === 'added') added++;
      else if (l.type === 'removed') removed++;
    }
  }
  return { added, removed };
}

// Wire a file-header so clicking it collapses/expands its body.
// A file block's header collapses its body.  The choice survives reloads
// (public/layout.js), keyed by commit and path: collapsing a file in one
// patch must not hide its changes in another.
function makeCollapsible(header, body, key) {
  const apply = (collapsed) => {
    body.style.display = collapsed ? 'none' : '';
    header.querySelector('.file-toggle').classList.toggle('collapsed', collapsed);
  };
  apply(isFileCollapsed(key));
  header.addEventListener('click', () => {
    const collapsed = !isFileCollapsed(key);
    setFileCollapsed(key, collapsed);
    apply(collapsed);
  });
}

// Files that are prose: their URLs and issue references become links
// anywhere in a line.  In code, only those in comments do.
const PROSE = new Set([null, 'language-plaintext', 'language-markdown']); // null: an unknown type
const isProse = (filePath) => PROSE.has(languageClass(filePath));

// The code cell of one diff row.  `html` is the line's syntax-highlighted
// markup (from highlightDiffLines); without it the line is plain escaped text
// (with links only in prose: in code, comments can't be told apart).
function contentCell(prefix, content, html, filePath) {
  if (html == null) {
    const text = isProse(filePath) ? linkifyText(content) : escapeHtml(content);
    return `<td class="ln-content"><span class="line-icon">＋</span>${escapeHtml(prefix)}${text}</td>`;
  }
  return `<td class="ln-content hl">${highlightedContent(prefix, html, filePath)}</td>`;
}

const highlightedContent = (prefix, html, filePath) =>
  `<span class="line-icon">＋</span><span class="diff-sign">${escapeHtml(prefix)}</span>${mapCommentText(html, linkifyText, isProse(filePath))}`;

// A real commit, not the synthetic "compare:…" hash of a compare view.
const isCommitHash = (hash) => /^[0-9a-f]{4,40}$/i.test(hash);

// Both versions of a file, highlighted as a whole (public/highlight.js
// highlightSource), per commit and file: a promise, and its value once it has
// arrived (undefined until then, null when unavailable) so a re-render
// (approve, refresh) uses it at once.
const sourceCache = new Map(); // key → { promise, value }
const SOURCE_CACHE_MAX = 64;

function fileSources(hash, file, oldFile) {
  const key = [hash, file, oldFile].join('\0');
  let entry = sourceCache.get(key);
  if (entry) {
    sourceCache.delete(key); sourceCache.set(key, entry); // most recently used
    return entry;
  }
  entry = { value: undefined };
  const query = new URLSearchParams({ hash, file, ...(oldFile !== file && { oldFile }) });
  entry.promise = fetch(`api/filesource?${query}`)
    .then((resp) => (resp.ok ? resp.json() : null))
    .then((data) => {
      const src = data && { old: highlightSource(data.old, file), new: highlightSource(data.new, file) };
      return (entry.value = src && (src.old || src.new) ? src : null);
    })
    .catch(() => (entry.value = null));
  sourceCache.set(key, entry);
  if (sourceCache.size > SOURCE_CACHE_MAX) sourceCache.delete(sourceCache.keys().next().value);
  return entry;
}

// Highlighted HTML for diff lines: from the whole file when it has arrived,
// else from the lines alone (public/highlight.js).
const highlightLines = (lines, filePath, sources) =>
  (sources?.value && highlightFromSources(lines, sources.value)) || highlightDiffLines(lines, filePath);

const signFor = (type) => (type === 'added' ? '+' : type === 'removed' ? '-' : ' ');

export function renderFile(fileData, patchHash) {
  const filePath = fileData.newPath || fileData.oldPath || '(unknown)';

  const block = document.createElement('div');
  block.className = 'file-block';

  const pathHtml = isRenamed(fileData)
    ? `<span class="file-old-path">${escapeHtml(fileData.oldPath)}</span> → ${escapeHtml(filePath)}`
    : escapeHtml(filePath);
  const header = document.createElement('div');
  header.className = 'file-header';
  header.innerHTML = `
    <span class="file-toggle">▼</span>
    <span class="file-path">${pathHtml}</span>
    <span class="file-stats">${fileStatsHtml(fileData)}</span>`;
  block.appendChild(header);

  const body = document.createElement('div');
  body.className = 'diff-body';
  // The server tags files it can render (Markdown, Bikeshed when installed).
  // Compare views pass a synthetic "compare:…" hash and get no toggle.
  const richToggle = fileData.richFormat && isCommitHash(patchHash)
    ? addRichViewToggle(header, body, { hash: patchHash, file: filePath, oldFile: fileData.oldPath })
    : null;

  // Binary files carry no textual diff, and a pure rename (or a mode change)
  // none at all — list the file with a placeholder rather than an empty body.
  if (fileData.hunks.length === 0) {
    const note = document.createElement('div');
    note.className = fileData.binary ? 'binary-file-note' : 'file-empty-note';
    note.textContent = fileData.binary ? 'Binary file — content not shown'
      : isRenamed(fileData) ? 'File renamed without changes' : 'No content changes';
    body.appendChild(note);
    block.appendChild(body);
    makeCollapsible(header, body, `${patchHash}:${filePath}`);
    return block;
  }

  const table = document.createElement('table');
  // The language class lets style.css apply that format's token rules.
  const langClass = languageClass(filePath);
  table.className = langClass ? `diff-table ${langClass}` : 'diff-table';

  // Hunks are coloured on their own until both versions of the file arrive,
  // then recoloured from them (see fileSources).  That is needed only when a
  // hunk starts below line 1: one at the top already sees all lines above it.
  const sources = isCommitHash(patchHash) && langClass && fileData.hunks.some((h) => h.oldStart > 1 || h.newStart > 1)
    ? fileSources(patchHash, filePath, fileData.oldPath || filePath) : null;
  const hunkCells = []; // the code cells of each hunk, for the recolouring

  for (let hi = 0; hi < fileData.hunks.length; hi++) {
    const hunk = fileData.hunks[hi];

    // Compute the hidden line range above this hunk
    let gapStart, gapEnd;
    if (hi === 0) {
      gapStart = 1;
      gapEnd   = hunk.newStart - 1;
    } else {
      const prev = fileData.hunks[hi - 1];
      gapStart = prev.newStart + prev.newCount; // first line after prev hunk
      gapEnd   = hunk.newStart - 1;             // last line before this hunk
    }

    const hunkTr = document.createElement('tr');
    hunkTr.className = 'hunk-header';
    hunkTr.innerHTML = `<td colspan="3"><span class="hunk-header-text">${escapeHtml(hunk.header)}</span></td>`;
    table.appendChild(hunkTr);

    // Insert expand row before the @@ header
    if (gapStart <= gapEnd) {
      renderExpandRow(table, patchHash, filePath, gapStart, gapEnd, hunkTr, sources);
    }

    const hl = highlightLines(hunk.lines, filePath, sources);
    const cells = [];
    hunkCells.push(cells);
    hunk.lines.forEach((line, li) => {
      const tr = document.createElement('tr');
      const typeClass =
        line.type === 'added' ? 'line-added' :
        line.type === 'removed' ? 'line-removed' : 'line-context';
      tr.className = typeClass;

      const prefix = signFor(line.type);

      const oldNum = line.oldLineNum != null ? line.oldLineNum : '';
      const newNum = line.newLineNum != null ? line.newLineNum : '';

      tr.innerHTML = `
        <td class="ln-old">${escapeHtml(String(oldNum))}</td>
        <td class="ln-new">${escapeHtml(String(newNum))}</td>
        ${contentCell(prefix, line.content, hl && hl[li], filePath)}`;

      table.appendChild(tr);
      wireLineComment(tr, patchHash, filePath, line);
      cells.push(tr.querySelector('.ln-content'));
    });

    // After the last hunk: expand row for remaining lines to end of file
    if (hi === fileData.hunks.length - 1 && hunk.newCount > 0) {
      renderExpandRow(table, patchHash, filePath, hunk.newStart + hunk.newCount, null, null, sources);
    }
  }

  body.appendChild(table);
  block.appendChild(body);

  if (sources && sources.value === undefined) {
    sources.promise.then((src) => {
      // A re-render may have replaced this table meanwhile.
      if (!src || !table.isConnected) return;
      fileData.hunks.forEach((hunk, hi) => {
        const hl = highlightFromSources(hunk.lines, src);
        if (!hl) return; // this hunk keeps its own colours
        hunk.lines.forEach((line, li) => {
          const cell = hunkCells[hi][li];
          cell.classList.add('hl');
          cell.innerHTML = highlightedContent(signFor(line.type), hl[li], filePath);
        });
      });
    });
  }

  makeCollapsible(header, body, `${patchHash}:${filePath}`);
  if (richToggle) richToggle.restore();

  return block;
}

// ── Source | Rendered toggle (Markdown and Bikeshed files) ─────────────────
// The chosen view is remembered per file path (public/layout.js), so it
// survives the patch view's re-renders (approve/deny), reloads and amends.

function addRichViewToggle(header, body, target) {
  const toggle = document.createElement('span');
  toggle.className = 'view-toggle';
  toggle.innerHTML = '<button data-view="source" class="active">Source</button><button data-view="rendered">Rendered</button>';
  header.querySelector('.file-stats').before(toggle);
  let rich = null;
  const show = (rendered) => {
    for (const b of toggle.querySelectorAll('button')) b.classList.toggle('active', (b.dataset.view === 'rendered') === rendered);
    for (const el of body.children) if (el !== rich) el.style.display = rendered ? 'none' : '';
    if (rendered && !rich) {
      rich = document.createElement('div');
      rich.className = 'rich-view';
      body.appendChild(rich);
      mountRichView(rich, target);
    }
    if (rich) rich.style.display = rendered ? '' : 'none';
    setRenderedView(target.file, rendered);
  };
  toggle.addEventListener('click', (e) => {
    e.stopPropagation(); // the header click collapses the file
    const b = e.target.closest('button');
    if (b) show(b.dataset.view === 'rendered');
  });
  return { restore: () => { if (isRenderedView(target.file)) show(true); } };
}

// ── Patch tab rendering ─────────────────────────────────────────────────────
export function renderTabs() {
  const tabsBar = $('#patch-tabs-bar');
  const tabsEl = $('#patch-tabs');

  if (state.patches.length <= 1) {
    tabsBar.style.display = 'none';
    tabsEl.replaceChildren();
    return;
  }

  tabsBar.style.display = '';

  const existingBtns = tabsEl.querySelectorAll('.patch-tab');
  const needRebuild = existingBtns.length !== state.patches.length;

  if (needRebuild) {
    // First render or patch count changed — build all tab buttons from scratch
    const frag = document.createDocumentFragment();
    state.patches.forEach((patch, idx) => {
      const tab = document.createElement('button');
      tab.className = 'patch-tab';
      tab.addEventListener('click', () => switchPatch(idx));
      frag.appendChild(tab);
    });
    tabsEl.replaceChildren(frag);
  }

  // Update each tab button's class and content in-place
  const btns = tabsEl.querySelectorAll('.patch-tab');
  state.patches.forEach((patch, idx) => {
    const isApproved = state.approved.has(patch.hash);
    const isDenied = state.denied.has(patch.hash);
    const commentCount = commentsForPatch(patch.hash).length;

    const needsReReview = state.reapprovalNeeded.has(patch.hash);

    const tab = btns[idx];
    tab.className = 'patch-tab' +
      (idx === state.currentPatchIdx ? ' active' : '') +
      (isApproved ? ' approved' : '') +
      (isDenied ? ' denied' : '') +
      (needsReReview ? ' needs-rereview' : '') +
      (state.updatedPatches[idx] ? ' updated' : '');

    const badge = commentCount > 0 && !isApproved
      ? ` <span class="tab-badge">${commentCount}</span>`
      : '';
    const approvedIcon = isApproved ? ' <span class="tab-approved-icon">✓</span>' : '';
    const deniedIcon = isDenied ? ' <span class="tab-denied-icon">✗</span>' : '';
    // Re-review marker for an approved patch whose code changed in a new
    // revision. Distinct from the generic "updated" ↑ badge.
    const reReviewIcon = needsReReview ? ' <span class="tab-rereview-icon">⚠</span>' : '';
    const updatedIcon = state.updatedPatches[idx]
      ? ' <span class="tab-updated-icon">↑</span>'
      : '';

    tab.innerHTML = `<span class="tab-part">Part ${idx + 1}</span><span class="tab-msg">${escapeHtml(patch.message)}${badge}${approvedIcon}${deniedIcon}${reReviewIcon}${updatedIcon}</span>`;
  });
}

export function switchPatch(idx) {
  removeExistingForm();
  if (patchEls[state.currentPatchIdx]) patchEls[state.currentPatchIdx].el.style.display = 'none';
  state.currentPatchIdx = idx;
  if (state.patches[idx]) savePatch(state.patches[idx].hash, idx);
  const entry = ensurePatchBuilt(idx); // build this patch's diff on first view
  if (entry) {
    entry.el.style.display = '';
    activateFileNav(entry.navItemsEl, entry.diffWrap);
  }
  // Update active tab in-place — no DOM rebuild on switch
  const tabs = document.querySelectorAll('#patch-tabs .patch-tab');
  tabs.forEach((btn, i) => {
    btn.classList.toggle('active', i === idx);
  });
  // Keep the active tab visible: when the tab bar overflows the page width the
  // newly-selected tab may sit off-screen (e.g. after an arrow-key switch), so
  // scroll the bar just enough to bring it into view.
  scrollTabIntoView(tabs[idx]);
  // Start each patch from the top — don't inherit the previous tab's scroll
  // position, which would drop the reader into the middle of an unrelated diff.
  window.scrollTo(0, 0);
  updateSubmitButton();
}

// Horizontally scroll #patch-tabs-bar so `tab` is fully visible, nudging only
// when the tab is clipped past either edge.
function scrollTabIntoView(tab) {
  const bar = $('#patch-tabs-bar');
  if (!bar || !tab) return;
  const barRect = bar.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  if (tabRect.left < barRect.left) {
    bar.scrollBy({ left: tabRect.left - barRect.left - 8, behavior: 'smooth' });
  } else if (tabRect.right > barRect.right) {
    bar.scrollBy({ left: tabRect.right - barRect.right + 8, behavior: 'smooth' });
  }
}

// ── File navigation sidebar ─────────────────────────────────────────────────
const TOP_BAR_HEIGHT_VAR = '--top-bar-height';
let fileNavScrollHandler = null;
let _stickyOffsetSetup = false;
let _topBarHeight = 0;

// The current patch's heading is sticky under the top bar (style.css). Returns
// its live height, or 0 when no patch is active.
function stickyHeadingHeight() {
  const heading = patchEls[state.currentPatchIdx]?.el?.querySelector('.patch-heading');
  return heading ? heading.getBoundingClientRect().height : 0;
}

// Distance from the viewport top to where readable content begins: below the
// top bar and the pinned patch heading, plus a small breathing gap. Both the
// file-nav scroll target and the scroll-spy threshold use this so a block is
// never parked behind the sticky heading.
function stickyTopOffset() {
  return _topBarHeight + stickyHeadingHeight() + 8;
}

// Why this exists: web-font swap-in (Space Grotesk) and dynamic top-bar
// children (update banner, prompt bar) change #top-bar's height after first
// paint. The sidebar's sticky offset (style.css) tracks the resulting value
// via --top-bar-height, and updateActive() reads the cached _topBarHeight to
// avoid forcing layout on every scroll event.
export function setupStickySidebarOffset() {
  if (_stickyOffsetSetup) return;
  _stickyOffsetSetup = true;

  const topBar = $('#top-bar');
  if (!topBar) return;

  const sync = () => {
    const h = Math.ceil(topBar.getBoundingClientRect().height);
    if (h === _topBarHeight) return;
    _topBarHeight = h;
    document.documentElement.style.setProperty(TOP_BAR_HEIGHT_VAR, h + 'px');
  };

  sync();

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(sync).observe(topBar);
  }
  document.fonts?.ready?.then(sync);
}

// Builds the file-nav items element for a patch. Pure DOM construction,
// no layout reads — safe to call while the patch is still detached / hidden.
// Returns the itemsEl div (with _navItems and _blocks attached) or null.
export function buildNavItemsEl(files, diffWrap) {
  if (!files || files.length === 0 || !diffWrap) return null;

  const blocks = Array.from(diffWrap.querySelectorAll('.file-block'));
  const itemsEl = document.createElement('div');
  itemsEl.className = 'file-nav-items';
  const navItems = [];

  files.forEach((fileData, idx) => {
    const filePath = fileData.newPath || fileData.oldPath || '(unknown)';

    const lastSlash = filePath.lastIndexOf('/');
    const filename = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
    const dirPath  = lastSlash >= 0 ? filePath.slice(0, lastSlash + 1) : '';

    const block = blocks[idx] || null;
    const item = document.createElement('div');
    item.className = 'file-nav-item';
    item.title = isRenamed(fileData) ? `${fileData.oldPath} → ${filePath}` : filePath;

    const filenameRow = document.createElement('div');
    filenameRow.className = 'file-nav-filename-row';

    const filenameSpan = document.createElement('span');
    filenameSpan.className = 'file-nav-filename';
    filenameSpan.textContent = filename;
    filenameRow.appendChild(filenameSpan);
    item.appendChild(filenameRow);

    if (dirPath) {
      const dirSpan = document.createElement('div');
      dirSpan.className = 'file-nav-dir';
      dirSpan.textContent = dirPath;
      item.appendChild(dirSpan);
    }

    const statsSpan = document.createElement('div');
    statsSpan.className = 'file-nav-stats';
    statsSpan.innerHTML = fileStatsHtml(fileData);
    item.appendChild(statsSpan);

    // Click handler reads getBoundingClientRect at click time (element is visible then).
    // Immediately update the active class so the highlight reflects the click even
    // when no scroll occurs (e.g. the target block is already in the viewport).
    item.addEventListener('click', () => {
      if (!block) return;
      navItems.forEach((ni, i) => ni.classList.toggle('active', i === idx));
      const y = block.getBoundingClientRect().top + window.scrollY - stickyTopOffset();
      window.scrollTo({ top: y, behavior: 'smooth' });
    });

    itemsEl.appendChild(item);
    navItems.push(item);
  });

  itemsEl._navItems = navItems;
  itemsEl._blocks = blocks;
  return itemsEl;
}

// Activates the file nav for the current patch: swaps in the pre-built items,
// sets up position/sizing, and attaches the scroll highlight handler.
// Called on tab switch — all work is O(1) DOM ops.
export function activateFileNav(navItemsEl, diffWrap) {
  const nav = $('#file-nav');
  if (!nav) return;

  if (fileNavScrollHandler) {
    window.removeEventListener('scroll', fileNavScrollHandler, { passive: true });
    fileNavScrollHandler = null;
  }

  if (!navItemsEl) {
    nav.style.display = 'none';
    return;
  }

  // Build or reuse nav header
  let header = nav.querySelector('.file-nav-header');
  if (!header) {
    header = document.createElement('div');
    header.className = 'file-nav-header';

    const label = document.createElement('span');
    label.className = 'file-nav-label';
    label.textContent = 'Files changed';
    header.appendChild(label);

    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'file-nav-toggle';
    header.appendChild(toggleBtn);
    toggleBtn.addEventListener('click', () => {
      setSidebarCollapsed(!getSidebarCollapsed());
      applySidebar(nav, header);
    });
  }

  // Atomically swap to: header + new items
  nav.replaceChildren(header, navItemsEl);
  nav.style.display = '';
  applySidebar(nav, header); // collapsed state is remembered across reloads (layout.js)

  const navItems = navItemsEl._navItems || [];
  const blocks   = navItemsEl._blocks   || [];

  function updateActive() {
    // Mark the last block whose top has scrolled under the pinned heading as
    // active — i.e. the file the reader is actually looking at, not one hidden
    // behind the heading.
    const threshold = stickyTopOffset();
    let activeIdx = 0;
    for (let i = 0; i < blocks.length; i++) {
      const rect = blocks[i].getBoundingClientRect();
      if (rect.top <= threshold) activeIdx = i;
    }
    navItems.forEach((item, i) => item.classList.toggle('active', i === activeIdx));
    const activeItem = navItems[activeIdx];
    if (activeItem) {
      const itemRect = activeItem.getBoundingClientRect();
      const navRect = nav.getBoundingClientRect();
      if (itemRect.top < navRect.top || itemRect.bottom > navRect.bottom) {
        activeItem.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  fileNavScrollHandler = updateActive;
  window.addEventListener('scroll', fileNavScrollHandler, { passive: true });
  updateActive();
}

// Kept for backward compat — builds and activates in one call.
function applySidebar(nav, header) {
  const collapsed = getSidebarCollapsed();
  nav.classList.toggle('collapsed', collapsed);
  const btn = header.querySelector('.file-nav-toggle');
  btn.textContent = collapsed ? '▶' : '◀';
  btn.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
}

export function renderFileNav(files, diffWrap) {
  activateFileNav(buildNavItemsEl(files, diffWrap), diffWrap);
}

// Move the file-nav selection to the adjacent file in the current patch:
// dir=-1 selects the previous file, dir=+1 the next.  Reuses each nav item's
// click handler so the diff block scrolls into view and the highlight updates
// exactly as a manual click would.  Returns true when the selection moved.
export function navigateFile(dir) {
  const nav = $('#file-nav');
  if (!nav || nav.style.display === 'none') return false;
  const items = $$('.file-nav-item', nav);
  if (items.length === 0) return false;
  let activeIdx = items.findIndex((it) => it.classList.contains('active'));
  if (activeIdx < 0) activeIdx = 0;
  const next = Math.max(0, Math.min(items.length - 1, activeIdx + dir));
  if (next === activeIdx) return false;
  items[next].click();
  return true;
}

// Format a commit's ISO date for the patch heading. Returns '' for a missing
// or unparseable value so the caller can omit the element entirely.
export function formatPatchDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

// Clear the "needs re-review" flag once the reviewer acts on the patch (any
// approve/deny decision counts as having re-reviewed), and persist the change.
function clearReReview(hash) {
  // Set.delete returns false when the hash wasn't flagged — skip the save then.
  if (!state.reapprovalNeeded.delete(hash)) return;
  saveRevisionsNow(state.revisions, [...state.approved], [...state.denied], [...state.reapprovalNeeded]);
}

// ── Build a patch element (detached) ────────────────────────────────────────
// Returns { el, diffWrap, navItemsEl } for the given patch index. The element
// is not yet inserted into the DOM; the caller is responsible for placement.
export function buildPatchEl(idx) {
  const patch = state.patches[idx];
  const el = document.createElement('div');
  let diffWrap = null;

  if (!patch) {
    const p = document.createElement('p');
    p.style.cssText = 'color:#8b949e;padding:16px 24px;';
    p.textContent = 'No patches found.';
    el.appendChild(p);
    return { el, diffWrap };
  }

  const isApproved = state.approved.has(patch.hash);
  const isDenied = state.denied.has(patch.hash);
  const patchNum = idx + 1;
  const total = state.patches.length;

  // Patch heading row
  const heading = document.createElement('div');
  heading.className = 'patch-heading' +
    (isApproved ? ' patch-heading-approved' : '') +
    (isDenied ? ' patch-heading-denied' : '');
  const dateStr = formatPatchDate(patch.date);
  heading.innerHTML = `
    <span class="patch-heading-label">Part ${patchNum}${total > 1 ? ` of ${total}` : ''}</span>
    <span class="patch-heading-msg">${linkifyText(patch.message)}</span>
    <span class="patch-heading-hash">${escapeHtml(patch.hash)}</span>
    ${dateStr ? `<span class="patch-heading-date" title="Last modified">${escapeHtml(dateStr)}</span>` : ''}`;

  // Approve + Skip buttons grouped at the right
  const btnGroup = document.createElement('div');
  btnGroup.className = 'patch-heading-actions';

  const approveBtn = document.createElement('button');
  approveBtn.className = isApproved ? 'btn-unapprove' : 'btn-approve';
  approveBtn.textContent = isApproved ? 'Approved ✓' : 'Approve';
  approveBtn.addEventListener('click', () => {
    const wasApproved = state.approved.has(patch.hash);
    if (wasApproved) unapprovePatch(patch.hash); else approvePatch(patch.hash);
    saveDecisionNow(patch.hash, wasApproved ? 'unapprove' : 'approve');
    clearReReview(patch.hash);
    renderTabs();
    renderCurrentPatch();
    updateSubmitButton();
    refreshPromptBar();
  });

  const denyBtn = document.createElement('button');
  denyBtn.className = isDenied ? 'btn-undeny' : 'btn-deny';
  denyBtn.textContent = isDenied ? 'Denied ✗' : 'Deny';
  denyBtn.addEventListener('click', () => {
    const wasDenied = state.denied.has(patch.hash);
    if (wasDenied) undenyPatch(patch.hash); else denyPatch(patch.hash);
    saveDecisionNow(patch.hash, wasDenied ? 'undeny' : 'deny');
    clearReReview(patch.hash);
    renderTabs();
    renderCurrentPatch();
    updateSubmitButton();
    refreshPromptBar();
  });

  btnGroup.appendChild(approveBtn);
  btnGroup.appendChild(denyBtn);
  heading.appendChild(btnGroup);
  el.appendChild(heading);

  // Revision toggle bar — shown when this patch has multiple recorded revisions
  const revList = getRevisionList(idx);
  const patchIdx = idx;
  const compareRev = state.compareRevision[patchIdx] ?? null;
  const isCompareMode = compareRev !== null;
  const selectedHash = state.showRevision[patchIdx] ?? null;
  const effectiveHash = isCompareMode ? patch.hash : (selectedHash ?? patch.hash);

  if (revList.length > 1) {
    const currentRevHash = revList[revList.length - 1].hash;

    const makeRevBarEl = (labelText, activeHash, onSelect) => {
      const bar = document.createElement('div');
      bar.className = 'revision-toggle-bar';

      const label = document.createElement('span');
      label.className = 'revision-toggle-label';
      label.textContent = labelText;
      bar.appendChild(label);

      // Buttons live in a separate inner scroll container so the label
      // is never covered and buttons fade in cleanly from the left edge.
      const scroll = document.createElement('div');
      scroll.className = 'revision-toggle-scroll';
      [...revList].reverse().forEach((rev, i) => {
        const originalIdx = revList.length - 1 - i;
        const isCurrent = (i === 0);
        const btn = document.createElement('button');
        btn.className = 'btn-toggle-revision' + (rev.hash === activeHash ? ' active' : '');
        // Prefer the commit's committer date so this matches the patch
        // heading; fall back to the revue snapshot time for older revisions
        // recorded before the date field existed.
        const dateStr = formatPatchDate(rev.date || rev.savedAt);
        btn.innerHTML = `<span class="rev-btn-label">Rev ${originalIdx + 1}${isCurrent ? ' · current' : ''}</span>${dateStr ? `<span class="rev-btn-date">${escapeHtml(dateStr)}</span>` : ''}`;
        btn.title = rev.hash;
        btn.addEventListener('click', () => onSelect(rev.hash));
        scroll.appendChild(btn);
      });
      bar.appendChild(scroll);
      addDragScroll(scroll);
      const updateMask = () => {
        scroll.style.maskImage = scroll.scrollLeft > 0
          ? 'linear-gradient(to right, transparent 0px, black 28px)'
          : '';
      };
      scroll.addEventListener('scroll', updateMask, { passive: true });
      updateMask();
      return bar;
    };

    if (isCompareMode) {
      const exitBtn = document.createElement('button');
      exitBtn.className = 'btn-compare-toggle active';
      exitBtn.title = 'Exit compare mode';
      exitBtn.textContent = '⇄';
      exitBtn.addEventListener('click', () => {
        delete state.compareRevision[patchIdx];
        renderCurrentPatch();
      });

      const fromIdx = revList.findIndex((r) => r.hash === compareRev.from);
      const toIdx   = revList.findIndex((r) => r.hash === compareRev.to);
      const fromLabelText = `From: Rev ${fromIdx + 1} ·`;
      const toLabelText   = `To: Rev ${toIdx + 1}${toIdx === revList.length - 1 ? ' · current' : ''} ·`;

      const fromBar = makeRevBarEl(fromLabelText, compareRev.from, (hash) => {
        state.compareRevision[patchIdx] = { from: hash, to: state.compareRevision[patchIdx].to };
        renderCurrentPatch();
      });
      fromBar.insertBefore(exitBtn, fromBar.querySelector('.revision-toggle-scroll'));

      const toBar = makeRevBarEl(toLabelText, compareRev.to, (hash) => {
        state.compareRevision[patchIdx] = { from: state.compareRevision[patchIdx].from, to: hash };
        renderCurrentPatch();
      });

      el.appendChild(fromBar);
      el.appendChild(toBar);
    } else {
      const compareBtn = document.createElement('button');
      compareBtn.className = 'btn-compare-toggle';
      compareBtn.title = 'Compare two revisions';
      compareBtn.textContent = '⇄';
      compareBtn.addEventListener('click', () => {
        state.compareRevision[patchIdx] = { from: revList[0].hash, to: currentRevHash };
        renderCurrentPatch();
      });

      const revBar = makeRevBarEl('Revision:', effectiveHash, (hash) => {
        state.showRevision[patchIdx] = (hash === currentRevHash) ? null : hash;
        renderCurrentPatch();
        renderTabs();
      });
      revBar.insertBefore(compareBtn, revBar.querySelector('.revision-toggle-scroll'));
      el.appendChild(revBar);
    }
  }

  // Commit message section — always shown, disabled when approved
  renderCommitMessageSection(el, patch.hash, patch.body || patch.message, isApproved);

  // General comment box (always shown so user can read it even when skipped/approved)
  const generalBox = document.createElement('div');
  generalBox.className = 'general-comment-box';
  generalBox.innerHTML = `
    <div class="general-comment-label">
      General feedback for Part ${patchNum}
      <span class="general-comment-hint">Feedback here is scoped to this patch only. Use this for overall concerns not tied to a specific line.</span>
    </div>
    <textarea class="general-comment-textarea" placeholder="e.g. This approach should use RAII. Please refactor the error handling throughout this patch…">${escapeHtml(getGeneralComment(patch.hash))}</textarea>`;
  el.appendChild(generalBox);

  const textarea = generalBox.querySelector('textarea');
  if (isApproved) textarea.disabled = true;
  textarea.addEventListener('input', () => {
    setGeneralComment(patch.hash, textarea.value);
    scheduleGeneralCommentSave(patch.hash, textarea.value);
    updateSubmitButton();
  });

  // Comments summary — lists all line-level and commit-message comments with scroll-to links
  const patchCommentsByFile = state.comments[patch.hash] || {};
  const allLineComments = [];
  for (const [filePath, byKey] of Object.entries(patchCommentsByFile)) {
    if (filePath === COMMIT_FILE) continue;
    for (const [key, commentObj] of Object.entries(byKey)) {
      allLineComments.push({ key, ...commentObj });
    }
  }
  const commitComment = getComment(patch.hash, COMMIT_FILE, COMMIT_KEY);
  const totalCommentCount = allLineComments.length + (commitComment ? 1 : 0);

  if (totalCommentCount > 0) {
    const summaryBox = document.createElement('div');
    summaryBox.className = 'comments-summary-box';

    const summaryLabel = document.createElement('div');
    summaryLabel.className = 'comments-summary-label';
    summaryLabel.textContent = `Your comments (${totalCommentCount})`;
    summaryBox.appendChild(summaryLabel);

    const summaryList = document.createElement('ul');
    summaryList.className = 'comments-summary-list';

    if (commitComment) {
      const item = document.createElement('li');
      item.className = 'comments-summary-item';
      item.innerHTML = `
        <span class="comments-summary-location">Commit message</span>
        <span class="comments-summary-text">${escapeHtml(commitComment.text)}</span>`;
      item.addEventListener('click', () => {
        const block = el.querySelector('.commit-msg-block');
        if (block) block.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      summaryList.appendChild(item);
    }

    for (const c of allLineComments) {
      const shortFile = c.file.split('/').pop();
      const item = document.createElement('li');
      item.className = 'comments-summary-item';
      item.innerHTML = `
        <span class="comments-summary-location">${escapeHtml(shortFile)}:${c.line}</span>
        <span class="comments-summary-text">${escapeHtml(c.text)}</span>`;
      item.addEventListener('click', () => {
        const allTrs = el.querySelectorAll('tr[data-line-key]');
        const tr = Array.from(allTrs).find(
          (r) => r.dataset.filePath === c.file && r.dataset.lineKey === c.key
        );
        if (!tr) return;
        const next = tr.nextElementSibling;
        const target = (next && next.classList.contains('comment-display-row')) ? next : tr;
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('comment-scroll-highlight');
        setTimeout(() => target.classList.remove('comment-scroll-highlight'), 1500);
      });
      summaryList.appendChild(item);
    }

    summaryBox.appendChild(summaryList);
    el.appendChild(summaryBox);
  }

  // Re-review notice — an approved patch whose own code changed in a newer
  // revision. The approval was already cleared; prompt the reviewer to look
  // again. Acting (approve/deny) clears the flag.
  if (state.reapprovalNeeded.has(patch.hash)) {
    const reNotice = document.createElement('div');
    reNotice.className = 'rereview-notice';
    reNotice.innerHTML = `
      <span class="rereview-notice-icon">⚠</span>
      <span>You approved this patch, but its code changed in the latest revision — please re-review.</span>`;
    el.appendChild(reNotice);
  }

  // Deny notice — show below general comment box but before diff
  if (isDenied) {
    const denyNotice = document.createElement('div');
    denyNotice.className = 'deny-notice';
    denyNotice.innerHTML = `
      <span class="deny-notice-icon">✗</span>
      <span>This patch was denied — it requires significant changes. Add comments above to explain.</span>`;
    el.appendChild(denyNotice);
  }

  // Approved notice — shown above the diff (diff still visible but read-only)
  if (isApproved) {
    const notice = document.createElement('div');
    notice.className = 'approve-notice';
    notice.innerHTML = `
      <span class="approve-notice-icon">✓</span>
      <span>This patch was approved — no issues found. Click <strong>Approved ✓</strong> to undo.</span>`;
    el.appendChild(notice);
  }

  if (isCompareMode) {
    const fromIdx = revList.findIndex((r) => r.hash === compareRev.from);
    const toIdx   = revList.findIndex((r) => r.hash === compareRev.to);
    const fromLabel = fromIdx >= 0 ? `Rev ${fromIdx + 1}` : compareRev.from;
    const toLabel   = toIdx   >= 0 ? `Rev ${toIdx   + 1}` : compareRev.to;

    const compareHeader = document.createElement('div');
    compareHeader.className = 'diff-revision-header diff-revision-compare';
    compareHeader.textContent = `Comparing ${fromLabel} → ${toLabel}`;
    el.appendChild(compareHeader);

    const placeholder = document.createElement('div');
    placeholder.className = 'diff-revision-loading';
    placeholder.textContent = 'Loading comparison…';
    el.appendChild(placeholder);

    fetch(`api/revdiff?from=${compareRev.from}&to=${compareRev.to}`)
      .then((r) => r.json())
      .then((data) => {
        placeholder.remove();
        if (data.error) {
          const err = document.createElement('p');
          err.style.cssText = 'color:#f85149;padding:8px 24px;';
          err.textContent = `Could not load comparison: ${data.error}`;
          el.appendChild(err);
          return;
        }
        if ((data.files || []).length === 0) {
          const msg = document.createElement('p');
          msg.style.cssText = 'color:#8b949e;padding:16px 24px;';
          msg.textContent = 'No differences between these revisions.';
          el.appendChild(msg);
          return;
        }
        const wrap = document.createElement('div');
        wrap.className = 'diff-compare-readonly';
        for (const fileData of data.files) {
          wrap.appendChild(renderFile(fileData, `compare:${compareRev.from}:${compareRev.to}`));
        }
        el.appendChild(wrap);
      })
      .catch(() => {
        placeholder.textContent = 'Failed to load comparison.';
      });
  } else if (effectiveHash !== patch.hash) {
    const revIdx = revList.findIndex((r) => r.hash === effectiveHash);
    const revLabel = revIdx >= 0 ? `Rev ${revIdx + 1}` : 'Previous revision';
    const prevHeader = document.createElement('div');
    prevHeader.className = 'diff-revision-header diff-revision-previous';
    prevHeader.textContent = `${revLabel} — ${effectiveHash}`;
    el.appendChild(prevHeader);

    const placeholder = document.createElement('div');
    placeholder.className = 'diff-revision-loading';
    placeholder.textContent = 'Loading revision…';
    el.appendChild(placeholder);

    fetch(`api/patchdiff/${effectiveHash}`)
      .then((r) => r.json())
      .then((data) => {
        placeholder.remove();
        if (data.error) {
          const err = document.createElement('p');
          err.style.cssText = 'color:#f85149;padding:8px 24px;';
          err.textContent = `Could not load revision: ${data.error}`;
          el.appendChild(err);
          return;
        }
        for (const fileData of (data.files || [])) {
          const block = renderFile(fileData, effectiveHash);
          block.classList.add('diff-previous-revision');
          el.appendChild(block);
        }
      })
      .catch(() => {
        placeholder.textContent = 'Failed to load revision.';
      });
  } else {
    if (patch.files.length === 0) {
      const msg = document.createElement('p');
      msg.style.cssText = 'color:#8b949e;padding:8px 0;';
      msg.textContent = 'No changed files in this patch.';
      el.appendChild(msg);
    } else {
      diffWrap = document.createElement('div');
      if (isApproved) diffWrap.className = 'diff-approved-readonly';
      for (const fileData of patch.files) {
        diffWrap.appendChild(renderFile(fileData, patch.hash));
      }
      el.appendChild(diffWrap);
    }
  }

  const navItemsEl = buildNavItemsEl(patch.files, diffWrap);
  return { el, diffWrap, navItemsEl };
}

// Re-render the current patch in-place (called when approve/deny/comment state changes).
export function renderCurrentPatch() {
  const idx = state.currentPatchIdx;
  // Revision and compare choices take effect through this re-render; keep
  // them for a reload of this tab.
  saveRevisionView(state.showRevision, state.compareRevision);
  const { el, diffWrap, navItemsEl } = buildPatchEl(idx);
  const existing = patchEls[idx];
  patchEls[idx] = { el, diffWrap, navItemsEl, built: true };
  if (existing) {
    existing.el.replaceWith(el);
  } else {
    $('#files-changed').appendChild(el);
  }
  activateFileNav(navItemsEl, diffWrap);
}

// Build the full diff DOM for patch `idx` if it hasn't been built yet, swapping
// its lazy placeholder out in place. Returns the (now built) patchEls entry.
// Lazy building keeps the initial render of a many-patch worktree cheap: only
// the visible patch's diff is built up front; the rest are built on first view.
function ensurePatchBuilt(idx) {
  const entry = patchEls[idx];
  if (!entry || entry.built) return entry;
  const built = buildPatchEl(idx);
  built.built = true;
  built.el.style.display = entry.el.style.display;
  entry.el.replaceWith(built.el);
  patchEls[idx] = built;
  return built;
}

// Insert one element per patch into #files-changed.  Only the active patch's
// diff is built now; the others get a cheap placeholder and are built on first
// switch (see ensurePatchBuilt).  Tab switches use show/hide after this.
export function initPatchNodes() {
  const container = $('#files-changed');
  patchEls.length = 0;

  if (state.patches.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-worktree';
    empty.innerHTML = `
      <div class="empty-worktree-icon">○</div>
      <p class="empty-worktree-title">No changes</p>
      <p class="empty-worktree-subtitle">This worktree has no patches to review.</p>`;
    container.replaceChildren(empty);
    activateFileNav(null, null);
    return;
  }

  const frag = document.createDocumentFragment();
  for (let i = 0; i < state.patches.length; i++) {
    let entry;
    if (i === state.currentPatchIdx) {
      entry = buildPatchEl(i);
      entry.built = true;
      entry.el.style.display = '';
    } else {
      const el = document.createElement('div');
      el.style.display = 'none';
      entry = { el, diffWrap: null, navItemsEl: null, built: false };
    }
    patchEls.push(entry);
    frag.appendChild(entry.el);
  }
  container.replaceChildren(frag);
  const cur = patchEls[state.currentPatchIdx];
  activateFileNav(cur?.navItemsEl || null, cur?.diffWrap || null);
}

// ── Drag-to-scroll (shared) ─────────────────────────────────────────────────
export function addDragScroll(el) {
  // Drags larger than this (px) count as scrolling, not a click — so the
  // mouseup that ends a drag won't be read as selecting the tab under it.
  const DRAG_THRESHOLD = 4;
  let dragging = false;
  let moved = false;
  let startX = 0;
  let startScroll = 0;

  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    moved = false;
    startX = e.clientX;
    startScroll = el.scrollLeft;
    el.style.cursor = 'grabbing';
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!dragging || !el.isConnected) { dragging = false; return; }
    if (Math.abs(e.clientX - startX) > DRAG_THRESHOLD) moved = true;
    el.scrollLeft = startScroll - (e.clientX - startX);
  });

  document.addEventListener('mouseup', () => {
    if (!dragging || !el.isConnected) { dragging = false; return; }
    dragging = false;
    el.style.cursor = '';
    if (!moved) return;
    // The browser fires a click after the drag's mouseup; swallow it so the
    // tab under the cursor isn't selected. Remove the guard on the next tick
    // in case no click follows (e.g. released off the element).
    const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    el.addEventListener('click', swallow, { capture: true });
    setTimeout(() => el.removeEventListener('click', swallow, { capture: true }), 0);
  });
}

export function initTabsDragScroll() {
  const bar = $('#patch-tabs-bar');
  if (bar) addDragScroll(bar);
}


// Allow unit tests to import without a full browser environment.
if (typeof module !== 'undefined') {
  module.exports = {
    patchEls, updateSubmitButton, removeExistingForm, showCommentForm,
    renderCommentDisplay, renderDraftDisplay, restoreLineDisplay,
    renderCommitMessageSection, linkifyText,
    renderExpandRow, countStats, renderFile,
    renderTabs, switchPatch,
    buildNavItemsEl, activateFileNav, renderFileNav, navigateFile,
    buildPatchEl, renderCurrentPatch, initPatchNodes, formatPatchDate,
    addDragScroll, initTabsDragScroll,
    setupStickySidebarOffset,
  };
}
