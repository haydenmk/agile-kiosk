/**
 * UHMC Ka Lama Kiosk — Admin panel
 *
 * How to open it (on the kiosk itself): press and hold the "UHMC" badge in the
 * top-left corner for about 1.5 seconds. (On a desktop you can also press
 * Ctrl + Shift + A.)
 *
 * Sign-in: staff type their email address and the shared admin password. The
 * email must be listed in approved-emails.js (edited through GitHub), which also
 * holds the password. This check runs in the browser, so it keeps casual users
 * out but is NOT strong security.
 *
 * Edits are applied to the kiosk immediately and saved in this browser's
 * localStorage (see content-store.js). The panel only talks to the kiosk through
 * window.KioskApp (defined at the bottom of app.js).
 */
(function () {
  'use strict';

  const LONG_PRESS_MS = 1500;
  const SESSION_MS = 5 * 60 * 1000;     // sign out after 5 minutes without a touch
  const MAX_FAILED_LOGINS = 5;
  const LOCKOUT_MS = 60 * 1000;
  const SAVE_DELAY_MS = 350;
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  const TABS = [
    { id: 'events', label: 'Events' },
    { id: 'flyers', label: 'Slideshow' },
    { id: 'classes', label: 'Programs' },
    { id: 'people', label: 'People' },
    { id: 'layout', label: 'Layout' },
    { id: 'backup', label: 'Backup' }
  ];

  const KEYBOARD_ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '⌫'],
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', '@'],
    ['⇧', 'z', 'x', 'c', 'v', 'b', 'n', 'm', ',', '.'],
    ['-', '_', '/', ':', 'SPACE', '.com', '.edu', '↵']
  ];

  // ------------------------------------------------------------------ state
  let overlay, loginBox, panelBox, panelHeader, tabBar, bodyEl, statusEl, kbdDock, kbdToggleBtn;
  let emailInput, passwordInput, loginErrorEl, loginNoteEl, submitBtn, loginHintEl;
  let session = null;          // { email } while someone is signed in
  let draft = null;            // working copy of the content being edited
  let activeTab = 'events';
  let activeProgram = 'business';
  let contactQuery = '';
  let lastField = null;        // text field the on-screen keyboard types into
  let shiftOn = false;
  let kbdVisible = false;
  let failedLogins = 0;
  let lockedUntil = 0;
  let saveTimer = null;
  let sessionTimer = null;
  let pressTimer = null;

  // ---------------------------------------------------------------- helpers
  function h(tag, props) {
    const el = document.createElement(tag);
    Object.entries(props || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === false) return;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
    });
    for (let i = 2; i < arguments.length; i++) {
      [arguments[i]].flat(Infinity).forEach(child => {
        if (child === undefined || child === null || child === false) return;
        el.append(child.nodeType ? child : document.createTextNode(String(child)));
      });
    }
    return el;
  }

  function truncate(text, max) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  }

  function formatTime(date) {
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  // ----------------------------------------------------------- field widgets
  function textField(label, obj, key, opts) {
    const o = opts || {};
    const input = o.multiline
      ? h('textarea', { class: 'adm-input', rows: o.rows || 3 })
      : h('input', { class: 'adm-input', type: 'text' });
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    if (o.placeholder) input.setAttribute('placeholder', o.placeholder);
    input.value = obj[key] === undefined || obj[key] === null ? '' : obj[key];
    input.addEventListener('input', () => {
      obj[key] = input.value;
      if (o.onInput) o.onInput(input.value);
      scheduleSave();
    });
    return h('label', { class: `adm-field${o.grow ? ' grow' : ''}` },
      h('span', { class: 'adm-label', text: label }), input);
  }

  function selectField(label, options, get, set, opts) {
    const o = opts || {};
    const select = h('select', { class: 'adm-input' });
    const current = get();
    const known = options.some(opt => opt.value === current);
    (known ? options : options.concat([{ value: current, label: current || '(none)' }])).forEach(opt => {
      select.append(h('option', { value: opt.value, text: opt.label }));
    });
    select.value = current;
    select.addEventListener('change', () => {
      set(select.value);
      if (o.onChange) o.onChange(select.value);
      scheduleSave();
    });
    return h('label', { class: `adm-field${o.grow ? ' grow' : ''}` },
      h('span', { class: 'adm-label', text: label }), select);
  }

  function checkField(label, obj, key, opts) {
    const o = opts || {};
    const box = h('input', { type: 'checkbox', class: 'adm-check-box' });
    box.checked = o.invert ? !obj[key] : !!obj[key];
    box.addEventListener('change', () => {
      obj[key] = o.invert ? !box.checked : box.checked;
      if (o.onChange) o.onChange(obj[key]);
      scheduleSave();
    });
    return h('label', { class: 'adm-check' }, box, h('span', { text: label }));
  }

  function button(label, onClick, cls) {
    return h('button', { type: 'button', class: `adm-btn ${cls || ''}`, text: label, onclick: onClick });
  }

  // A button that needs two taps (so a stray touch can't delete things).
  function confirmButton(label, confirmLabel, action, cls) {
    let timer = null;
    const btn = h('button', { type: 'button', class: `adm-btn ${cls || ''}`, text: label });
    btn.addEventListener('click', () => {
      if (btn.classList.contains('armed')) {
        clearTimeout(timer);
        action();
        return;
      }
      btn.classList.add('armed');
      btn.textContent = confirmLabel;
      timer = setTimeout(() => {
        btn.classList.remove('armed');
        btn.textContent = label;
      }, 3500);
    });
    return btn;
  }

  function row() {
    return h('div', { class: 'adm-row' }, [].slice.call(arguments));
  }

  function section(title, hint) {
    const kids = [].slice.call(arguments, 2);
    return h('section', { class: 'adm-section' },
      h('h3', { class: 'adm-h3', text: title }),
      hint ? h('p', { class: 'adm-hint', text: hint }) : null,
      kids);
  }

  /**
   * Editable list with add / delete / move up / move down.
   * cfg: titleOf(item, i), renderItem(item, i, refreshTitle, redraw), adds: [{label, make}],
   *      movable (default true), removable (default true), max, filter(item, i)
   */
  function listEditor(arr, cfg) {
    const wrap = h('div', { class: 'adm-list' });
    const movable = cfg.movable !== false;
    const removable = cfg.removable !== false;

    function move(i, delta) {
      const j = i + delta;
      if (j < 0 || j >= arr.length) return;
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
      commitNow();
      redraw();
    }

    function redraw() {
      wrap.replaceChildren();
      let shown = 0;
      arr.forEach((item, i) => {
        if (cfg.filter && !cfg.filter(item, i)) return;
        shown++;
        const titleEl = h('span', { class: 'adm-card-title' });
        const refreshTitle = () => {
          titleEl.textContent = `${i + 1}. ${cfg.titleOf(arr[i], i) || '(untitled)'}`;
        };
        refreshTitle();
        const actions = h('div', { class: 'adm-card-actions' },
          movable ? h('button', { type: 'button', class: 'adm-icon-btn', 'aria-label': 'Move up', text: '▲', disabled: i === 0, onclick: () => move(i, -1) }) : null,
          movable ? h('button', { type: 'button', class: 'adm-icon-btn', 'aria-label': 'Move down', text: '▼', disabled: i === arr.length - 1, onclick: () => move(i, 1) }) : null,
          removable ? confirmButton('✕', 'Delete?', () => {
            arr.splice(i, 1);
            commitNow();
            redraw();
          }, 'adm-icon-btn danger') : null);
        wrap.append(h('div', { class: 'adm-card' },
          h('div', { class: 'adm-card-head' }, titleEl, actions),
          h('div', { class: 'adm-card-body' }, cfg.renderItem(item, i, refreshTitle, redraw))));
      });
      if (shown === 0) {
        wrap.append(h('p', { class: 'adm-empty', text: cfg.filter && arr.length ? 'Nothing matches your search.' : 'Nothing here yet.' }));
      }
      const adds = (cfg.adds || []).filter(() => !cfg.max || arr.length < cfg.max);
      if (adds.length) {
        wrap.append(h('div', { class: 'adm-add-row' }, adds.map(add => button(add.label, () => {
          arr.push(add.make());
          commitNow();
          redraw();
          const cards = wrap.querySelectorAll('.adm-card');
          const last = cards[cards.length - 1];
          if (last) last.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }, 'add'))));
      } else if (cfg.max && arr.length >= cfg.max) {
        wrap.append(h('p', { class: 'adm-hint', text: `Limit reached (${cfg.max}).` }));
      }
      applyInputMode();
    }

    wrap.redraw = redraw;
    redraw();
    return wrap;
  }

  // ----------------------------------------------------------------- saving
  function setStatus(kind, text) {
    if (!statusEl) return;
    statusEl.className = `adm-status ${kind}`;
    statusEl.textContent = text;
  }

  function scheduleSave() {
    if (!session) return;
    setStatus('pending', 'Saving…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(commitNow, SAVE_DELAY_MS);
  }

  function commitNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!session || !draft) return;
    draft.meta = { updatedBy: session.email, updatedAt: new Date().toISOString() };
    const saved = window.KioskApp.applyContent(draft);
    if (cloudOn()) pushToCloud(draft);
    else if (saved) setStatus('ok', `Saved ${formatTime(new Date())}`);
    else setStatus('error', 'Shown on kiosk, but this browser would not save it');
  }

  // ---------------------------------------------------- online sync (Firebase)
  const cloudOn = () => !!(window.KioskCloud && window.KioskCloud.enabled);
  let pushSeq = 0;

  function cloudErrorText(err, saving) {
    const code = (err && err.code) || '';
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found' || code === 'auth/invalid-email') return 'Email or password is incorrect.';
    if (code === 'auth/weak-password') return 'Choose a longer password (at least 8 characters).';
    if (code === 'auth/too-many-requests') return 'Too many attempts. Please wait a few minutes and try again.';
    if (code === 'auth/operation-not-allowed') return 'Email/password sign-in is not turned on in Firebase (Authentication → Sign-in method).';
    if (code === 'auth/unauthorized-domain') return 'This web address is not allowed in Firebase (Authentication → Settings → Authorized domains).';
    if (code === 'auth/network-request-failed') return 'Could not reach Google. Check the internet connection.';
    if (code === 'permission-denied') return 'Firebase refused the save: this account is not allowed to edit.';
    if (code === 'kiosk/timeout') return 'Shown on kiosk, but not confirmed online yet. Check the internet connection.';
    return saving ? 'Shown on kiosk, but the online save failed.' : 'Sign-in failed. Please try again.';
  }

  // Save to Firebase so every kiosk and device gets the change.
  function pushToCloud(content) {
    const seq = ++pushSeq;
    setStatus('pending', 'Saving online…');
    window.KioskCloud.save(content).then(() => {
      if (seq === pushSeq) setStatus('ok', `Saved online ${formatTime(new Date())}`);
    }).catch(err => {
      if (seq === pushSeq) setStatus('error', cloudErrorText(err, true));
    });
  }

  // ------------------------------------------------------------------ tabs
  function eventsTab() {
    return h('div', null,
      section('Featured event', 'The large event card at the top of the Events & News page.',
        textField('Flyer badge', draft.featuredEvent, 'artBadge'),
        textField('Flyer title', draft.featuredEvent, 'artTitle'),
        textField('Flyer text', draft.featuredEvent, 'artText', { multiline: true, rows: 2 }),
        textField('Category tag', draft.featuredEvent, 'tag'),
        textField('Event name', draft.featuredEvent, 'title'),
        row(
          textField('Date', draft.featuredEvent, 'date', { grow: true }),
          textField('Time', draft.featuredEvent, 'time', { grow: true })),
        textField('Location', draft.featuredEvent, 'location'),
        textField('Summary', draft.featuredEvent, 'summary', { multiline: true })),

      calendarSection());
  }

  // ------------------------------------------------------- event calendar
  const KS = () => window.KioskStore;
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let calMonth = null;     // { y, m } month being shown
  let calSelected = null;  // "YYYY-MM-DD" day being edited
  let calOpenId = null;    // id of the event card that is expanded

  function resetCalendar() {
    const today = KS().todayISO();
    const p = KS().parseISO(today);
    calMonth = { y: p.y, m: p.m };
    calSelected = today;
    calOpenId = null;
  }

  function rerenderKeepScroll() {
    const top = bodyEl.scrollTop;
    renderBody();
    bodyEl.scrollTop = top;
  }

  function eventsOn(iso) {
    return KS().sortEvents(draft.events.filter(ev => ev.date === iso));
  }

  function timeField(label, getVal, setVal, allowNone) {
    const val = getVal();
    const h12 = val ? (Number(val.slice(0, 2)) % 12 || 12) : '';
    const min = val ? val.slice(3) : '';
    const ap = val ? (Number(val.slice(0, 2)) < 12 ? 'AM' : 'PM') : '';
    const hours = [];
    for (let i = 1; i <= 12; i++) hours.push({ value: String(i), label: String(i) });
    const mins = [];
    for (let i = 0; i < 60; i += 5) mins.push({ value: String(i).padStart(2, '0'), label: String(i).padStart(2, '0') });
    if (min && !mins.some(o => o.value === min)) mins.push({ value: min, label: min });
    const none = allowNone ? [{ value: '', label: '—' }] : [];
    const state = { h: String(h12), m: min, a: ap };
    function commit() {
      if (!state.h) { setVal(''); return; }
      let hr = Number(state.h) % 12;
      if ((state.a || 'AM') === 'PM') hr += 12;
      setVal(`${String(hr).padStart(2, '0')}:${state.m || '00'}`);
    }
    const sel = (opts, key, empty) => {
      const el = h('select', { class: 'adm-input' });
      (empty ? none : []).concat(opts).forEach(o => el.append(h('option', { value: o.value, text: o.label })));
      el.value = state[key] || (empty ? '' : opts[0].value);
      el.addEventListener('change', () => {
        state[key] = el.value;
        if (key === 'h' && el.value) { state.m = state.m || '00'; state.a = state.a || 'AM'; }
        commit();
        rerenderKeepScroll();
        scheduleSave();
      });
      return el;
    };
    return h('div', { class: 'adm-field grow' },
      h('span', { class: 'adm-label', text: label }),
      h('div', { class: 'adm-time-row' },
        sel(hours, 'h', allowNone),
        sel(mins, 'm', false),
        sel([{ value: 'AM', label: 'AM' }, { value: 'PM', label: 'PM' }], 'a', false)));
  }

  function dateField(ev) {
    const input = h('input', { class: 'adm-input', type: 'date' });
    input.value = ev.date;
    input.addEventListener('change', () => {
      if (!KS().parseISO(input.value)) { input.value = ev.date; return; }
      ev.date = input.value;
      const p = KS().parseISO(ev.date);
      calMonth = { y: p.y, m: p.m };
      calSelected = ev.date;
      scheduleSave();
      rerenderKeepScroll();
    });
    return h('label', { class: 'adm-field grow' },
      h('span', { class: 'adm-label', text: 'Date' }), input);
  }

  function eventCard(ev) {
    const open = calOpenId === ev.id;
    const when = KS().eventTimeText(ev) || 'No time set';
    const head = h('div', { class: 'adm-card-head' },
      h('div', { class: 'adm-card-title', text: `${when} · ${ev.title || '(untitled)'}` }),
      h('div', { class: 'adm-card-actions' },
        h('button', {
          type: 'button', class: 'adm-icon-btn', text: open ? 'Done' : 'Edit',
          onclick: () => { calOpenId = open ? null : ev.id; rerenderKeepScroll(); }
        })));
    const card = h('div', { class: 'adm-card adm-event-card' }, head);
    if (!open) return card;

    const timeBlock = ev.allDay ? [] : [
      row(
        timeField('Starts', () => ev.start, v => { ev.start = v; if (ev.end && ev.end <= v) ev.end = ''; }, false),
        timeField('Ends (optional)', () => ev.end, v => { ev.end = v && v > ev.start ? v : ''; }, true))
    ];
    card.append(h('div', { class: 'adm-card-body' },
      textField('Event name', ev, 'title', { onInput: v => {
        const t = card.querySelector('.adm-card-title');
        if (t) t.textContent = `${when} · ${v || '(untitled)'}`;
      } }),
      textField('Event info', ev, 'info', { multiline: true, rows: 3 }),
      row(dateField(ev)),
      checkField('All day (no set time)', ev, 'allDay', { onChange: () => {
        if (ev.allDay) { ev.start = ''; ev.end = ''; } else if (!ev.start) { ev.start = '09:00'; }
        rerenderKeepScroll();
      } }),
      timeBlock,
      row(
        textField('Building', ev, 'building', { grow: true, placeholder: 'Ka Lama' }),
        textField('Room number', ev, 'room', { grow: true, placeholder: '102' })),
      checkField('Special occasion (also listed under Special Occasions)', ev, 'special'),
      h('div', { class: 'adm-add-row' },
        button('Duplicate (same day)', () => {
          const copy = Object.assign({}, ev, { id: KS().uniqueId('ev') });
          draft.events.push(copy);
          calOpenId = copy.id;
          scheduleSave();
          rerenderKeepScroll();
        }),
        confirmButton('Delete event', 'Tap again to delete', () => {
          draft.events.splice(draft.events.indexOf(ev), 1);
          calOpenId = null;
          scheduleSave();
          rerenderKeepScroll();
        }, 'danger'))));
    return card;
  }

  function calendarSection() {
    if (!calMonth) resetCalendar();
    const today = KS().todayISO();
    const first = new Date(calMonth.y, calMonth.m, 1);
    const start = new Date(calMonth.y, calMonth.m, 1 - first.getDay());
    const counts = {};
    draft.events.forEach(ev => { counts[ev.date] = (counts[ev.date] || 0) + 1; });

    const grid = h('div', { class: 'adm-cal-grid' });
    DOW.forEach(d => grid.append(h('div', { class: 'adm-cal-dow', text: d })));
    for (let i = 0; i < 42; i++) {
      const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const iso = KS().isoDate(day.getFullYear(), day.getMonth(), day.getDate());
      const cls = ['adm-cal-day'];
      if (day.getMonth() !== calMonth.m) cls.push('out');
      if (iso === today) cls.push('today');
      if (iso === calSelected) cls.push('selected');
      const btn = h('button', {
        type: 'button', class: cls.join(' '), 'data-date': iso,
        onclick: () => { calSelected = iso; calOpenId = null; rerenderKeepScroll(); }
      }, h('span', { text: String(day.getDate()) }));
      if (counts[iso]) btn.append(h('span', { class: 'adm-cal-count', text: String(counts[iso]) }));
      grid.append(btn);
    }

    const shift = n => {
      const d = new Date(calMonth.y, calMonth.m + n, 1);
      calMonth = { y: d.getFullYear(), m: d.getMonth() };
      rerenderKeepScroll();
    };
    const nav = h('div', { class: 'adm-cal-head' },
      h('button', { type: 'button', class: 'adm-icon-btn', text: '‹', 'aria-label': 'Previous month', onclick: () => shift(-1) }),
      h('div', { class: 'adm-cal-month', text: `${KS().MONTH_NAMES[calMonth.m]} ${calMonth.y}` }),
      h('button', { type: 'button', class: 'adm-icon-btn', text: '›', 'aria-label': 'Next month', onclick: () => shift(1) }),
      h('button', { type: 'button', class: 'adm-btn small', text: 'Today', onclick: () => { resetCalendar(); rerenderKeepScroll(); } }));

    const dayEvents = eventsOn(calSelected);
    const addEvent = () => {
      const ev = { id: KS().uniqueId('ev'), date: calSelected, start: '09:00', end: '', allDay: false,
        title: 'New event', info: '', building: '', room: '', special: false };
      draft.events.push(ev);
      calOpenId = ev.id;
      scheduleSave();
      rerenderKeepScroll();
    };

    return section('Event calendar',
      'Tap a day, then add events. Several events can share the same day and time. The Events page shows upcoming events by date, so past events drop off on their own.',
      nav, grid,
      h('div', { class: 'adm-day-head' },
        h('div', { class: 'adm-h4', text: KS().longDate(calSelected) }),
        button('+ Add event on this day', addEvent, 'primary')),
      dayEvents.length
        ? h('div', { class: 'adm-list' }, dayEvents.map(eventCard))
        : h('div', { class: 'adm-empty', text: 'No events on this day yet.' }),
      h('div', { class: 'adm-msg' }));
  }

  // Photo chooser: pick one of the kiosk's built-in photos, or type a path / web address.
  function imageField(label, obj, key, redraw) {
    const options = [{ value: '', label: '(none)' }]
      .concat(KioskStore.IMAGES.map(img => ({ value: img.path, label: img.label })));
    const preview = h('div', { class: 'adm-photo-preview' });
    const paint = () => {
      preview.style.backgroundImage = obj[key] ? `url("${String(obj[key]).replace(/"/g, '%22')}")` : 'none';
      preview.classList.toggle('empty', !obj[key]);
    };
    paint();
    return h('div', { class: 'adm-field' },
      h('span', { class: 'adm-label', text: label }),
      preview,
      selectField('Choose a built-in photo', options, () => obj[key] || '', v => { obj[key] = v; },
        { onChange: () => redraw() }),
      textField('Or photo path / web address', obj, key, {
        placeholder: 'assets/images/welcome_screen/photo.jpg',
        onInput: paint
      }));
  }

  function flyersTab() {
    const themeOptions = Object.entries(KioskStore.FLYER_THEMES).map(([value, theme]) => ({ value, label: theme.label }));
    return h('div', null,
      section('Welcome-screen slideshow', 'These photo slides rotate full-screen on the idle screen (up to 8).',
        listEditor(draft.flyers, {
          max: 8,
          titleOf: f => f.title,
          renderItem: (f, i, refresh, redraw) => [
            imageField('Photo', f, 'image', redraw),
            textField('Badge (small label)', f, 'badge'),
            textField('Title', f, 'title', { onInput: refresh }),
            textField('Tagline', f, 'lead'),
            row(
              textField('Gold tag 1', f, 'tag1', { grow: true }),
              textField('Gold tag 2', f, 'tag2', { grow: true })),
            selectField('Background color (used when there is no photo)', themeOptions, () => f.theme, v => { f.theme = v; })
          ],
          adds: [{
            label: '+ Add slide',
            make: () => ({ badge: 'Announcement', title: 'New slide', lead: '', tag1: 'Touch Screen to Begin', tag2: '', theme: 'ocean', image: '' })
          }]
        })));
  }

  function classesTab() {
    const prog = draft.programs[activeProgram];
    const programButtons = h('div', { class: 'adm-pills' }, Object.keys(draft.programs).map(key =>
      h('button', {
        type: 'button',
        class: `adm-pill${key === activeProgram ? ' active' : ''}`,
        text: truncate(draft.programs[key].title, 22),
        onclick: () => {
          activeProgram = key;
          renderBody();
        }
      })));

    return h('div', null,
      section('Programs & degrees', 'Pick a program, then edit what students see on the Business Programs screen. (Advisor names and emails are on the People tab.)',
        programButtons,
        textField('Program title', prog, 'title'),
        textField('Tagline', prog, 'tagline'),
        textField('Description', prog, 'desc', { multiline: true, rows: 5 }),
        h('h4', { class: 'adm-h4', text: 'Degrees & certificates' }),
        listEditor(prog.degrees, {
          titleOf: d => `[${d.code}] ${truncate(d.name, 34)}`,
          renderItem: (d, i, refresh) => [
            textField('Code (AAS, AS, CA, CO, BAS…)', d, 'code', { onInput: refresh }),
            textField('Full name', d, 'name', { onInput: refresh })
          ],
          adds: [{ label: '+ Add degree', make: () => ({ code: 'CO', name: 'New certificate' }) }]
        }),
        h('h4', { class: 'adm-h4', text: 'Career paths' }),
        listEditor(prog.careers, {
          titleOf: career => career,
          renderItem: (career, i, refresh) => textField('Career', prog.careers, i, { onInput: refresh }),
          adds: [{ label: '+ Add career', make: () => 'New career' }]
        })));
  }


  // Upload a CSV of directory contacts: choose a file, check the preview, then apply it.
  function csvImportSection(rooms) {
    const codes = rooms.map(r => r.room);
    const box = h('div', { class: 'adm-csv' });
    const messageEl = h('p', { class: 'adm-msg', role: 'status' });
    const fileInput = h('input', { type: 'file', accept: '.csv,text/csv,text/plain', class: 'adm-file', 'aria-label': 'Choose a CSV file' });
    let mode = 'add';

    const say = (text, isError) => {
      messageEl.textContent = text;
      messageEl.className = `adm-msg${isError ? ' error' : ' ok'}`;
    };

    function showPreview(result, fileName) {
      box.replaceChildren();
      const merged = KioskStore.mergeContacts(draft.contacts, result.contacts, mode);
      const lines = [];
      if (mode === 'replace') lines.push(`${merged.added} contact${merged.added === 1 ? '' : 's'} will replace the ${draft.contacts.length} now in the directory.`);
      else lines.push(`${merged.added} new, ${merged.updated} updated (already in that room). Existing contacts not in the file stay as they are.`);

      const modeAdd = h('input', { type: 'radio', name: 'adm-csv-mode', class: 'adm-check-box' });
      const modeReplace = h('input', { type: 'radio', name: 'adm-csv-mode', class: 'adm-check-box' });
      modeAdd.checked = mode === 'add';
      modeReplace.checked = mode === 'replace';
      modeAdd.addEventListener('change', () => { mode = 'add'; showPreview(result, fileName); });
      modeReplace.addEventListener('change', () => { mode = 'replace'; showPreview(result, fileName); });

      const sample = result.contacts.slice(0, 6);
      const table = h('table', { class: 'adm-csv-table' },
        h('thead', null, h('tr', null, KioskStore.CONTACT_COLUMNS.map(c => h('th', { text: c.label })))),
        h('tbody', null, sample.map(c => h('tr', null, KioskStore.CONTACT_COLUMNS.map(col => h('td', { text: c[col.key] || '' }))))));

      const applyBtn = mode === 'replace'
        ? confirmButton(`Import ${result.contacts.length} contacts`, 'Tap again to replace all contacts', apply, 'primary')
        : button(`Import ${result.contacts.length} contacts`, apply, 'primary');
      applyBtn.disabled = result.contacts.length === 0;

      function apply() {
        draft.contacts = merged.contacts;
        commitNow();
        renderBody(`Imported ${merged.added} new and ${merged.updated} updated contact${merged.added + merged.updated === 1 ? '' : 's'} from ${fileName}.`);
      }

      box.append(...[
        h('p', { class: 'adm-hint strong', text: `${fileName}: found ${result.contacts.length} contact${result.contacts.length === 1 ? '' : 's'}${result.headerFound ? '' : ' (no header row, so columns were read in the template order)'}.` }),
        result.contacts.length ? h('div', { class: 'adm-csv-scroll' }, table) : null,
        result.contacts.length > sample.length ? h('p', { class: 'adm-hint', text: `…and ${result.contacts.length - sample.length} more.` }) : null,
        h('label', { class: 'adm-check' }, modeAdd, h('span', { text: 'Add to the current directory (recommended)' })),
        h('label', { class: 'adm-check' }, modeReplace, h('span', { text: 'Replace every contact with this file' })),
        h('p', { class: 'adm-hint', text: lines[0] }),
        result.skipped.length ? h('div', { class: 'adm-csv-skipped' },
          h('p', { class: 'adm-hint strong', text: `${result.skipped.length} row${result.skipped.length === 1 ? ' was' : 's were'} skipped:` }),
          h('ul', null, result.skipped.slice(0, 8).map(sk => h('li', { text: `Row ${sk.line}: ${sk.reason}` }))),
          result.skipped.length > 8 ? h('p', { class: 'adm-hint', text: `…and ${result.skipped.length - 8} more.` }) : null) : null,
        result.warnings.map(w => h('p', { class: 'adm-hint', text: w })),
        h('div', { class: 'adm-add-row' }, applyBtn, button('Cancel', () => { box.replaceChildren(); fileInput.value = ''; say('', false); }, 'ghost'))].flat().filter(Boolean));
    }

    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      box.replaceChildren();
      if (file.size > 2 * 1024 * 1024) { say('That file is too large for a contact list (limit 2 MB).', true); return; }
      const reader = new FileReader();
      reader.onload = () => {
        const result = KioskStore.contactsFromCSV(String(reader.result), codes);
        if (!result.contacts.length) {
          const why = result.warnings[0] || (result.skipped.length ? `No rows could be used. First problem: row ${result.skipped[0].line}, ${result.skipped[0].reason}. Use the blank template, or make sure the first row names the columns.` : 'The file looks empty.');
          say(why, true);
          return;
        }
        say('', false);
        mode = 'add';
        showPreview(result, file.name);
      };
      reader.onerror = () => say('That file could not be read.', true);
      reader.readAsText(file);
    });

    return section('Import contacts from a CSV file',
      'Fill in a spreadsheet with the columns Room Number, Name, Title, Program + Classes, Email and Phone Number (leave any cell blank), save it as CSV, and upload it here. In Excel or Google Sheets use File → Save as / Download → CSV. You will see a preview before anything changes.',
      h('div', { class: 'adm-add-row' }, button('Download blank template', () => {
        const url = URL.createObjectURL(new Blob(['﻿' + KioskStore.contactsTemplateCSV()], { type: 'text/csv' }));
        const link = h('a', { href: url, download: 'directory-contacts-template.csv' });
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, 'ghost')),
      fileInput, box, messageEl);
  }

  function peopleTab() {
    const rooms = window.KioskApp.getRooms();
    const roomOptions = rooms.map(r => ({ value: r.room, label: `${r.room} · Floor ${r.floor}` }));

    const searchInput = h('input', { class: 'adm-input', type: 'text', placeholder: 'Search name, room, email or phone' });
    searchInput.setAttribute('autocomplete', 'off');
    searchInput.value = contactQuery;

    const contactList = listEditor(draft.contacts, {
      movable: false,
      filter: c => !contactQuery || `${c.room} ${c.name} ${c.title} ${c.program} ${c.email} ${c.phone}`.toLowerCase().includes(contactQuery),
      titleOf: c => `${c.room} · ${c.name || '(new contact — enter a name)'}`,
      renderItem: (c, i, refresh) => [
        selectField('Room number', roomOptions, () => c.room, v => { c.room = v; }, { onChange: refresh }),
        textField('Name', c, 'name', { onInput: refresh }),
        textField('Title', c, 'title', { placeholder: 'e.g. Lecturer, Advisor' }),
        textField('Program + Classes', c, 'program', { placeholder: 'e.g. Business · BUS 120, BUS 150' }),
        textField('Email', c, 'email', { placeholder: 'name@hawaii.edu' }),
        textField('Phone number', c, 'phone', { placeholder: '808-984-0000' })
      ],
      adds: [{
        label: '+ Add contact',
        make: () => Object.assign({}, KioskStore.CONTACT_TEMPLATE, { room: rooms.length ? rooms[0].room : 'KL-101' })
      }]
    });
    searchInput.addEventListener('input', () => {
      contactQuery = searchInput.value.trim().toLowerCase();
      contactList.redraw();
    });

    const advisorCards = Object.keys(draft.programs).map(key => {
      const prog = draft.programs[key];
      return h('div', { class: 'adm-card' },
        h('div', { class: 'adm-card-head' }, h('span', { class: 'adm-card-title', text: prog.title })),
        h('div', { class: 'adm-card-body' },
          textField('Advisor line (shown on the program screen)', prog, 'advisor'),
          textField('Advisor email', prog, 'email', { placeholder: 'name@hawaii.edu' })));
    });

    return h('div', null,
      section('Program advisors', 'Name and email shown on each Business Programs screen.', advisorCards),
      csvImportSection(rooms),
      section('Directory contacts', 'Faculty and staff shown in the Building Directory. Title, program, email and phone appear under the name, and all of them are searchable.',
        h('label', { class: 'adm-field' }, h('span', { class: 'adm-label', text: 'Find a contact' }), searchInput),
        contactList));
  }

  function layoutTab() {
    const screenOptions = KioskStore.VIEWS.map(v => ({ value: v.id, label: v.label }))
      .concat([{ value: 'custom', label: 'Custom info page (you write the text)' }]);

    const unusedView = () => {
      const used = new Set(draft.menuTiles.filter(t => t.type === 'view').map(t => t.view));
      const free = KioskStore.VIEWS.find(v => !used.has(v.id)) || KioskStore.VIEWS[0];
      return free;
    };

    return h('div', null,
      section('Main Menu tiles', 'Add, remove, hide and reorder the tiles on the Main Menu. Use ▲ ▼ to change the order.',
        listEditor(draft.menuTiles, {
          titleOf: t => `${t.title}${t.hidden ? ' (hidden)' : ''}`,
          renderItem: (t, i, refresh, redraw) => [
            checkField('Show on the Main Menu', t, 'hidden', { invert: true }),
            textField('Tile title', t, 'title', { onInput: refresh }),
            imageField('Tile photo', t, 'image', redraw),
            selectField('Opens', screenOptions,
              () => (t.type === 'custom' ? 'custom' : t.view),
              v => {
                if (v === 'custom') { t.type = 'custom'; t.view = 'view-custom'; }
                else { t.type = 'view'; t.view = v; }
              },
              { onChange: () => redraw() }),
            t.type === 'custom'
              ? textField('Page text (blank line = new paragraph)', t, 'body', { multiline: true, rows: 6 })
              : null
          ],
          adds: [
            {
              label: '+ Add screen shortcut',
              make: () => {
                const view = unusedView();
                return { id: KioskStore.uniqueId('tile'), type: 'view', view: view.id, title: view.label, subtitle: '', icon: 'info', body: '', hidden: false, image: '' };
              }
            },
            {
              label: '+ Add info page',
              make: () => ({ id: KioskStore.uniqueId('tile'), type: 'custom', view: 'view-custom', title: 'New page', subtitle: 'Tap to read more', icon: 'info', body: 'Write your information here.', hidden: false, image: '' })
            }
          ]
        })));
  }

  function backupTab() {
    const meta = draft.meta && draft.meta.updatedAt
      ? `Last edited by ${draft.meta.updatedBy || 'unknown'} on ${new Date(draft.meta.updatedAt).toLocaleString()}.`
      : 'No edits saved yet — the kiosk is showing its built-in defaults.';

    const messageEl = h('p', { class: 'adm-msg', role: 'status' });
    const showMessage = (text, isError) => {
      messageEl.textContent = text;
      messageEl.className = `adm-msg${isError ? ' error' : ' ok'}`;
    };

    const fileInput = h('input', { type: 'file', accept: 'application/json,.json', class: 'adm-file' });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const imported = KioskStore.importJSON(String(reader.result), window.KioskApp.getDefaults());
          draft = imported;
          commitNow();
          renderBody('Backup imported and applied to the kiosk.');
          return;
        } catch (err) {
          showMessage(err.message || 'That file could not be imported.', true);
        }
        fileInput.value = '';
      };
      reader.onerror = () => showMessage('That file could not be read.', true);
      reader.readAsText(file);
    });

    return h('div', null,
      section('Where your edits live', cloudOn()
        ? 'Edits are saved online (Firebase), so every kiosk and device that opens this page shows the same content within a few seconds. Each browser also keeps a copy so the kiosk still works if the internet drops. Download a backup after big changes.'
        : 'Edits are saved in this kiosk browser and are shown the next time it opens. They are lost if the browser\'s site data is cleared, if it runs in private mode, or on a different browser/device. Download a backup after big changes.',
        h('p', { class: 'adm-hint strong', text: meta })),
      section('Download a backup', 'Saves all of your edits to a .json file.',
        button('Download backup file', () => {
          commitNow();
          const text = KioskStore.exportJSON(window.KioskApp.getContent());
          const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
          const link = h('a', { href: url, download: `kiosk-backup-${new Date().toISOString().slice(0, 10)}.json` });
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          showMessage('Backup downloaded.', false);
        }, 'primary')),
      section('Restore from a backup', 'Choose a .json file you downloaded earlier. This replaces the current edits.',
        fileInput),
      section('Start over', 'Removes every edit and goes back to the built-in defaults.',
        confirmButton('Reset everything to defaults', 'Tap again to erase all edits', () => {
          window.KioskApp.resetToDefaults();
          draft = window.KioskApp.getContent();
          if (cloudOn()) pushToCloud(draft);
          else setStatus('ok', 'Reset to defaults');
          showMessage('Everything was reset to the defaults.', false);
          renderBody(messageEl.textContent);
        }, 'danger')),
      messageEl);
  }

  // ------------------------------------------------------------- panel shell
  function renderBody(message) {
    bodyEl.replaceChildren();
    const builders = {
      events: eventsTab, flyers: flyersTab,
      classes: classesTab, people: peopleTab, layout: layoutTab, backup: backupTab
    };
    bodyEl.append(builders[activeTab]());
    if (message) {
      const note = bodyEl.querySelector('.adm-msg');
      if (note) { note.textContent = message; note.className = 'adm-msg ok'; }
    }
    tabBar.querySelectorAll('.adm-tab').forEach(tab => {
      tab.classList.toggle('active', tab.dataset.tab === activeTab);
    });
    bodyEl.scrollTop = 0;
    applyInputMode();
  }

  function buildPanel() {
    statusEl = h('span', { class: 'adm-status ok', role: 'status', text: 'Ready' });
    kbdToggleBtn = h('button', {
      type: 'button', class: 'adm-btn small', text: '⌨ Keyboard', 'aria-pressed': String(kbdVisible),
      onclick: () => setKeyboardVisible(!kbdVisible)
    });
    panelHeader = h('div', { class: 'adm-panel-head' },
      h('div', { class: 'adm-head-top' },
        h('h2', { class: 'adm-title', text: 'Kiosk Admin' }),
        button('Sign out', () => closeAdmin(), 'small danger-outline')),
      h('div', { class: 'adm-head-sub' },
        h('span', { class: 'adm-who', text: session.email }),
        statusEl,
        kbdToggleBtn));
    tabBar = h('div', { class: 'adm-tabs', role: 'tablist' }, TABS.map(tab =>
      h('button', {
        type: 'button', class: 'adm-tab', role: 'tab', text: tab.label, 'data-tab': tab.id,
        onclick: () => { activeTab = tab.id; renderBody(); }
      })));
    bodyEl = h('div', { class: 'adm-body' });
    panelBox.replaceChildren(panelHeader, tabBar, bodyEl);
  }

  // -------------------------------------------------------------- keyboard
  function buildKeyboard() {
    kbdDock = h('div', { class: 'adm-kbd', 'aria-label': 'On-screen keyboard' });
    KEYBOARD_ROWS.forEach(keys => {
      kbdDock.append(h('div', { class: 'adm-kbd-row' }, keys.map(key => {
        const cls = ['adm-key'];
        if (key === 'SPACE') cls.push('space');
        if (['⌫', '⇧', '↵', '.com', '.edu'].includes(key)) cls.push('wide');
        const btn = h('button', { type: 'button', class: cls.join(' '), 'data-key': key, text: key === 'SPACE' ? 'space' : key });
        // Keep focus in the text field when a key is tapped
        btn.addEventListener('mousedown', e => e.preventDefault());
        btn.addEventListener('click', () => typeKey(key));
        return btn;
      })));
    });
  }

  function refreshKeyLabels() {
    kbdDock.querySelectorAll('.adm-key').forEach(btn => {
      const key = btn.dataset.key;
      if (key.length === 1 && /[a-z]/.test(key)) btn.textContent = shiftOn ? key.toUpperCase() : key;
      if (key === '⇧') btn.classList.toggle('active', shiftOn);
    });
  }

  function typeKey(key) {
    if (key === '⇧') {
      shiftOn = !shiftOn;
      refreshKeyLabels();
      return;
    }
    const el = lastField && document.contains(lastField) ? lastField : null;
    if (!el) return;
    el.focus({ preventScroll: true });

    if (key === '↵' && el.tagName !== 'TEXTAREA') {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return;
    }

    const start = el.selectionStart === null ? el.value.length : el.selectionStart;
    const end = el.selectionEnd === null ? el.value.length : el.selectionEnd;
    if (key === '⌫') {
      if (start !== end) el.setRangeText('', start, end, 'end');
      else if (start > 0) el.setRangeText('', start - 1, start, 'end');
    } else {
      let text = key;
      if (key === 'SPACE') text = ' ';
      else if (key === '↵') text = '\n';
      else if (shiftOn && key.length === 1) text = key.toUpperCase();
      el.setRangeText(text, start, end, 'end');
      if (shiftOn) {
        shiftOn = false;
        refreshKeyLabels();
      }
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function setKeyboardVisible(visible) {
    kbdVisible = visible;
    overlay.classList.toggle('kbd-open', visible);
    if (kbdToggleBtn) kbdToggleBtn.setAttribute('aria-pressed', String(visible));
    applyInputMode();
  }

  // On a touch kiosk the OS keyboard would cover the panel, so while our own
  // keyboard is showing we ask the browser not to open its keyboard.
  function applyInputMode() {
    if (!overlay) return;
    overlay.querySelectorAll('input[type="text"], input[type="password"], textarea').forEach(el => {
      el.setAttribute('inputmode', kbdVisible ? 'none' : 'text');
    });
  }

  // ------------------------------------------------------------------ login
  function approvedEmails() {
    const raw = Array.isArray(window.KIOSK_APPROVED_EMAILS) ? window.KIOSK_APPROVED_EMAILS : [];
    // example.com is the placeholder in approved-emails.js, never a real login
    return raw
      .map(email => String(email).trim().toLowerCase())
      .filter(email => email && !email.endsWith('@example.com'));
  }

  function adminPassword() {
    return typeof window.KIOSK_ADMIN_PASSWORD === 'string' ? window.KIOSK_ADMIN_PASSWORD : '';
  }

  function showLoginError(message) {
    loginErrorEl.textContent = message;
  }

  function attemptLogin() {
    if (cloudOn()) { cloudLogin(); return; }
    const now = Date.now();
    if (now < lockedUntil) {
      showLoginError(`Too many attempts. Please wait ${Math.ceil((lockedUntil - now) / 1000)} seconds.`);
      return;
    }
    const approved = approvedEmails();
    const password = adminPassword();
    if (approved.length === 0 || !password) {
      showLoginError('Admin sign-in is not set up yet. Add emails and a password to approved-emails.js in the GitHub repo.');
      return;
    }
    const email = emailInput.value.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      showLoginError('Please enter a valid email address.');
      return;
    }
    if (!passwordInput.value) {
      showLoginError('Please enter the admin password.');
      return;
    }
    // Same message for a wrong email or a wrong password, so neither is revealed
    if (!approved.includes(email) || passwordInput.value !== password) {
      failedLogins++;
      passwordInput.value = '';
      if (failedLogins >= MAX_FAILED_LOGINS) {
        failedLogins = 0;
        lockedUntil = now + LOCKOUT_MS;
        showLoginError('Too many attempts. Locked for 60 seconds.');
      } else {
        showLoginError('Email or password is incorrect.');
      }
      return;
    }

    failedLogins = 0;
    passwordInput.value = '';
    enterPanel(email);
  }

  // ---- online accounts: email + password (Firebase)
  function refreshLoginUI() {
    const online = cloudOn();
    passwordInput.placeholder = online ? 'Your password' : 'Admin password';
    loginHintEl.textContent = online
      ? 'Sign in with your approved staff email and your password.'
      : 'Enter your approved staff email and the admin password.';
  }

  function onApprovedList(email) {
    return approvedEmails().includes(email);
  }

  async function cloudLogin() {
    const email = emailInput.value.trim().toLowerCase();
    const password = passwordInput.value;
    loginErrorEl.textContent = '';
    loginNoteEl.textContent = '';
    const now = Date.now();
    if (now < lockedUntil) {
      showLoginError(`Too many attempts. Please wait ${Math.ceil((lockedUntil - now) / 1000)} seconds.`);
      return;
    }
    if (!EMAIL_RE.test(email)) { showLoginError('Please enter a valid email address.'); return; }
    if (!onApprovedList(email)) { showLoginError('That email is not on the approved list.'); return; }
    if (!password) { showLoginError('Please enter your password.'); return; }
    submitBtn.disabled = true;
    try {
      const user = await window.KioskCloud.signInPassword(email, password);
      const signedEmail = String(user.email || '').trim().toLowerCase();
      if (!onApprovedList(signedEmail)) {
        await window.KioskCloud.signOut();
        showLoginError('That email is not on the approved list.');
        return;
      }
      failedLogins = 0;
      passwordInput.value = '';
      enterPanel(signedEmail);
    } catch (err) {
      passwordInput.value = '';
      const code = (err && err.code) || '';
      if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
        failedLogins++;
        if (failedLogins >= MAX_FAILED_LOGINS) {
          failedLogins = 0;
          lockedUntil = Date.now() + LOCKOUT_MS;
          showLoginError('Too many attempts. Locked for 60 seconds.');
          return;
        }
      }
      showLoginError(cloudErrorText(err, false));
    } finally {
      submitBtn.disabled = false;
    }
  }

  function enterPanel(email) {
    session = { email };
    draft = window.KioskApp.getContent();
    activeTab = 'events';
    resetCalendar();
    loginBox.hidden = true;
    panelBox.hidden = false;
    buildPanel();
    renderBody();
    touchSession();
  }

  function showLogin() {
    session = null;
    draft = null;
    panelBox.hidden = true;
    loginBox.hidden = false;
    emailInput.value = '';
    passwordInput.value = '';
    passwordInput.type = 'password';
    showLoginError('');
    loginNoteEl.textContent = '';
    refreshLoginUI();
    applyInputMode();
    setTimeout(() => emailInput.focus({ preventScroll: true }), 50);
  }

  // ---------------------------------------------------------- open / close
  function openAdmin() {
    if (overlay.classList.contains('open')) return;
    window.KioskApp.setAdminOpen(true);
    overlay.classList.add('open');
    setKeyboardVisible(window.matchMedia('(pointer: coarse)').matches);
    showLogin();
  }

  function closeAdmin() {
    const wasSignedIn = !!session;
    if (wasSignedIn && saveTimer) commitNow(); // don't lose the last keystrokes
    clearTimeout(sessionTimer);
    session = null;
    draft = null;
    lastField = null;
    if (cloudOn()) window.KioskCloud.signOut();
    overlay.classList.remove('open');
    panelBox.replaceChildren();
    window.KioskApp.setAdminOpen(false);
    // After editing, land on the Main Menu so the changes are easy to check.
    // (Cancelling the sign-in leaves the kiosk exactly where it was.)
    if (wasSignedIn) window.KioskApp.goToMenu();
  }

  // Sign out automatically after 5 minutes without a touch or keypress
  function touchSession() {
    clearTimeout(sessionTimer);
    if (!session) return;
    sessionTimer = setTimeout(() => closeAdmin(), SESSION_MS);
  }

  // ------------------------------------------------------------------ setup
  function buildOverlay() {
    emailInput = h('input', { class: 'adm-input big', type: 'text', placeholder: 'you@hawaii.edu', id: 'adm-email' });
    emailInput.setAttribute('autocomplete', 'off');
    emailInput.setAttribute('autocapitalize', 'none');
    emailInput.setAttribute('spellcheck', 'false');
    passwordInput = h('input', { class: 'adm-input big', type: 'password', placeholder: 'Admin password', id: 'adm-password' });
    passwordInput.setAttribute('autocomplete', 'off');
    passwordInput.setAttribute('autocapitalize', 'none');
    passwordInput.setAttribute('spellcheck', 'false');
    // Enter on the email moves to the password; Enter on the password signs in
    emailInput.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      if (passwordInput.value) attemptLogin();
      else passwordInput.focus({ preventScroll: true });
    });
    passwordInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') attemptLogin();
    });
    const showPasswordBtn = h('button', { type: 'button', class: 'adm-btn small ghost', text: 'Show', 'aria-pressed': 'false' });
    showPasswordBtn.addEventListener('mousedown', e => e.preventDefault());
    showPasswordBtn.addEventListener('click', () => {
      const reveal = passwordInput.type === 'password';
      passwordInput.type = reveal ? 'text' : 'password';
      showPasswordBtn.textContent = reveal ? 'Hide' : 'Show';
      showPasswordBtn.setAttribute('aria-pressed', String(reveal));
    });
    loginErrorEl = h('p', { class: 'adm-error', role: 'alert' });

    loginHintEl = h('p', { class: 'adm-hint', text: '' });
    const emailLabel = h('label', { class: 'adm-field' }, h('span', { class: 'adm-label', text: 'Email' }), emailInput);
    const pwField = h('div', { class: 'adm-field' },
      h('label', { class: 'adm-label', for: 'adm-password', text: 'Password' }),
      h('div', { class: 'adm-pw-row' }, passwordInput, showPasswordBtn));
    loginNoteEl = h('p', { class: 'adm-login-note', role: 'status' });
    submitBtn = button('Sign in', attemptLogin, 'primary');
    submitBtn.id = 'adm-submit';
    const actions = h('div', { class: 'adm-login-actions' }, button('Cancel', () => closeAdmin(), 'ghost'), submitBtn);
    loginBox = h('div', { class: 'adm-login' },
      h('h2', { class: 'adm-title', text: 'Admin sign-in' }),
      loginHintEl,
      emailLabel, pwField,
      loginErrorEl, loginNoteEl,
      actions);

    panelBox = h('div', { class: 'adm-panel' });
    panelBox.hidden = true;

    buildKeyboard();

    overlay = h('div', { id: 'admin-overlay', class: 'adm-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Kiosk admin' },
      h('div', { class: 'adm-main' }, loginBox, panelBox),
      kbdDock);

    overlay.addEventListener('focusin', e => {
      if (e.target.matches('input[type="text"], input[type="password"], textarea')) lastField = e.target;
    });
    ['pointerdown', 'keydown'].forEach(evt => overlay.addEventListener(evt, touchSession, true));

    document.getElementById('kiosk-app').append(overlay);
  }

  function setupTriggers() {
    // Press and hold the UHMC badge to open the admin panel
    const logo = document.getElementById('header-logo-badge');
    if (logo) {
      const start = () => {
        clearTimeout(pressTimer);
        pressTimer = setTimeout(openAdmin, LONG_PRESS_MS);
      };
      const cancel = () => clearTimeout(pressTimer);
      logo.addEventListener('pointerdown', start);
      ['pointerup', 'pointerleave', 'pointercancel'].forEach(evt => logo.addEventListener(evt, cancel));
      logo.addEventListener('contextmenu', e => e.preventDefault());
    }
    // Desktop shortcut
    window.addEventListener('keydown', e => {
      if (e.ctrlKey && e.shiftKey && (e.key === 'A' || e.key === 'a')) {
        e.preventDefault();
        openAdmin();
      }
    });
  }

  // app.js defines window.KioskApp inside its own DOMContentLoaded handler,
  // which runs before this one because it was registered first.
  document.addEventListener('DOMContentLoaded', () => {
    if (!window.KioskApp) {
      console.warn('Admin panel not started: KioskApp is missing.');
      return;
    }
    buildOverlay();
    setupTriggers();
    window.KioskAdmin = { open: openAdmin, close: closeAdmin };
  });
})();
