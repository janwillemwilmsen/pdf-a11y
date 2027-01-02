// The other checks: what WCAG asks and veraPDF doesn't check. That is the title and language, links, contrast,
// other languages and the checklist. Made again for every version of the PDF; the choices are in the model.
import { channels, contrast, formatRatio } from './contrast.js';
import { api, el, languageName, languageSelect, plural } from './shared.js';
import { setCurrent } from './tagging.js';

let counter = 0;
const newId = () => `check-${++counter}`;
const paragraph = (className, ...content) => el('p', { className }, ...content);

// ---- Colours ----

const toHex = (parts) => `#${parts.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const isColour = (text) => /^#[\da-f]{6}$/i.test(text);

const mix = (a, b, part) => toHex(channels(a).map((v, i) => v + (channels(b)[i] - v) * part));

// The colour closest to `colour` that has enough contrast: a darker or a lighter shade of it. `alpha` is how opaque the text is.
export function nearestPass(colour, background, needed, alpha = 1) {
  const enough = (candidate) => contrast(mix(background, candidate, alpha), background) >= needed;
  const found = ['#000000', '#ffffff'].flatMap((end) => {
    for (let part = 0; part <= 100; part++) {
      const candidate = mix(colour, end, part / 100);
      if (enough(candidate)) return [{ candidate, change: channels(candidate).reduce((sum, v, i) => sum + Math.abs(v - channels(colour)[i]), 0) }];
    }
    return [];
  });
  return found.sort((a, b) => a.change - b.change)[0]?.candidate ?? null;
}

// ---- Links ----

// Words that say nothing about where a link goes, in Dutch, English, German and French.
const VAGUE = /^(klik( hier)?|hier|lees (meer|verder)|meer( info(rmatie)?| lezen)?|bekijk( hier)?|link|download(en)?|website|ga naar|click( here)?|here|(read|learn|find out|see) more|more( info(rmation)?)?|details|this( link| page)?|hier klicken|mehr( erfahren| lesen| infos?)?|weiterlesen|(cliquez )?ici|en savoir plus|lire la suite|plus)$/i;

export function linkProblem({ description }) {
  const text = description.replace(/[\s.:…>»→]+$/g, '').trim();
  if (!text || text === 'Link in this document') return 'It has no description yet.';
  if (/^(https?:|www\.|mailto:)/i.test(text)) return 'The description is only an address.';
  return VAGUE.test(text) ? 'The description doesn’t say where the link goes.' : '';
}

const ADDRESS = /^(https?:\/\/[^\s/]\S*|mailto:[^\s@]+@\S+|tel:[+\d]\S*)$/i;

// Adds what people usually leave out: https:// or mailto:.
export function completeAddress(value) {
  const text = value.trim();
  if (/^[^\s@/:]+@[^\s@/]+\.[^\s@/]+$/.test(text)) return `mailto:${text}`;
  return /^[^\s/:@]+\.[^\s/:@.]{2,}([/?#:]\S*)?$/.test(text) ? `https://${text}` : text;
}

const measurements = new Map(); // by version, because measuring is slow
const keyOfColour = ({ colour, background, large }) => `${colour} ${background} ${large}`;

export function createWcagPanels({ model, show, reload, say, openTab, criteria, currentPage, facts, changed }) {
  const { items, scan, edits, set } = model;
  const id = scan.id;
  let measured = null; // contrast and forgotten links; null while the PDF is being measured
  let measureError = '';
  const redraw = new Set(); // panels that wait for the measurement

  async function measure() {
    if (measured) return;
    try {
      if (!measurements.has(id)) measurements.set(id, api(`/api/scans/${id}/measure`));
      measured = await measurements.get(id);
    } catch (error) {
      measurements.delete(id);
      measureError = error.message;
    }
    changed();
    for (const draw of redraw) draw();
  }

  // One thing to look at. Working in it shows its place on the page.
  function entry(item, title, ...content) {
    const go = el('button', { type: 'button', className: 'words', textContent: title });
    const label = () => go.setAttribute('aria-label', `Show on page ${item.page}: ${title}`);
    const node = el('li', { className: 'item touched' }, item.page ? go : el('strong', { textContent: title }), ...content);
    node.showPlace = () => {
      for (const other of node.parentElement?.children ?? []) setCurrent(other, other === node);
      label();
      if (item.page) show(item.page, item.boxes ?? [item.box].filter(Boolean));
    };
    label();
    go.addEventListener('click', node.showPlace);
    node.addEventListener('focusin', () => { if (!node.hasAttribute('aria-current')) node.showPlace(); });
    return node;
  }

  // ---- Title and language ----

  const suggested = (name) => Boolean(scan.repair?.[name].suggested && edits[name] === undefined && scan.repair[name].value === items[name]);

  function detailsPanel() {
    const title = el('input', { type: 'text', id: newId(), maxLength: 500, value: edits.title ?? items.title });
    title.addEventListener('input', () => {
      const text = title.value.trim();
      edits.title = text && text !== items.title ? text : undefined;
      changed();
    });
    const lang = languageSelect(edits.lang ?? items.lang);
    lang.id = newId();
    lang.addEventListener('change', () => { edits.lang = lang.value && lang.value !== items.lang ? lang.value : undefined; changed(); });
    // A guess stays a guess until a person agrees.
    const agree = (name, from, control) => {
      if (!scan.repair?.[name].suggested || scan.repair[name].value !== items[name]) return null;
      const box = el('input', { type: 'checkbox', id: newId(), checked: edits[name] === items[name] });
      box.addEventListener('change', () => { if (box.checked) control.value = items[name]; edits[name] = box.checked ? items[name] : undefined; changed(); });
      control.addEventListener('input', () => { box.checked = false; });
      return el('div', { className: 'check' }, box, el('label', { htmlFor: box.id, textContent: `Guessed from ${from}. Yes, this is right` }));
    };
    return [
      el('div', { className: 'field' }, el('label', { htmlFor: title.id, textContent: 'Document title' }), title, agree('title', 'the file name', title)),
      el('div', { className: 'field' }, el('label', { htmlFor: lang.id, textContent: 'Language' }), lang, agree('lang', 'the text', lang)),
    ];
  }

  // Shows `make()` once the PDF has been measured.
  function whenMeasured(busy, make) {
    const box = el('div');
    box.setAttribute('aria-live', 'polite');
    const draw = () => {
      if (measured) box.removeAttribute('aria-live'); // from here on, changes would be read out all the time
      box.replaceChildren(...(measured ? make() : [paragraph(measureError ? 'error' : 'muted', measureError || busy)]));
    };
    redraw.clear();
    redraw.add(draw);
    draw();
    return box;
  }

  const labelled = (text, field, ...rest) => el('div', { className: 'field small' }, el('label', { htmlFor: field.id, textContent: text }), field, ...rest);

  function smallButton(textContent, action, label) {
    const node = el('button', { type: 'button', className: 'quiet', textContent });
    if (label) node.setAttribute('aria-label', label);
    node.addEventListener('click', action);
    return node;
  }

  // ---- Contrast ----

  // A colour as a swatch and as text, so it can be chosen, typed and copied.
  function colourField(label, value, onChange) {
    const text = el('input', { type: 'text', id: newId(), value, maxLength: 7, spellcheck: false, autocomplete: 'off' });
    const swatch = el('input', { type: 'color', value });
    swatch.setAttribute('aria-label', `${label}: choose from a palette`);
    const put = (colour) => { text.value = swatch.value = colour.toLowerCase(); text.removeAttribute('aria-invalid'); onChange(text.value); };
    swatch.addEventListener('input', () => put(swatch.value));
    text.addEventListener('input', () => {
      const typed = `#${text.value.trim().replace(/^#/, '')}`;
      if (isColour(typed)) { swatch.value = typed; text.removeAttribute('aria-invalid'); onChange(typed.toLowerCase()); } else text.setAttribute('aria-invalid', 'true');
    });
    const node = labelled(label, text);
    node.classList.add('colour');
    text.before(swatch);
    return { node, put };
  }

  // The next click anywhere on the screen gives its colour. Chrome and Edge can do that; elsewhere the palette often can.
  async function pickColour(what, put) {
    say('Click on the page to pick the colour, or press Escape to stop.');
    try {
      const { sRGBHex } = await new globalThis.EyeDropper().open();
      put(sRGBHex);
      say(`${what}: ${sRGBHex}.`);
    } catch {
      say('Stopped picking a colour.');
    }
  }

  const calculator = { text: '#767676', background: '#ffffff' };

  function calculatorBox() {
    const result = el('p', { className: 'verdict' });
    result.setAttribute('role', 'status');
    const sample = el('span', { className: 'sample', textContent: 'Sample text' });
    sample.setAttribute('aria-hidden', 'true');
    const update = () => {
      const value = contrast(calculator.text, calculator.background);
      const verdict = (needed) => (value >= needed ? 'enough' : 'too low');
      sample.style.color = calculator.text;
      sample.style.background = calculator.background;
      result.replaceChildren(el('strong', { textContent: `Contrast ${formatRatio(value)}. ` }),
        `Normal text: ${verdict(4.5)} (needs 4.5). Large text, icons and lines: ${verdict(3)} (needs 3).`);
    };
    const part = (key, label) => {
      const { node, put } = colourField(label, calculator[key], (colour) => { calculator[key] = colour; update(); });
      if (globalThis.EyeDropper) node.append(smallButton('Pick from the page', () => pickColour(label, put), `Pick from the page: ${label.toLowerCase()}`));
      return node;
    };
    update();
    return el('details', { className: 'calculator', open: true }, el('summary', { textContent: 'Contrast calculator' }),
      el('div', { className: 'form-row' }, part('text', 'Text or icon colour'), part('background', 'Background colour')),
      el('div', { className: 'choice' }, sample, result));
  }

  const openColours = () => (measured?.colours ?? []).filter((group) => edits.colours[keyOfColour(group)] === undefined).length;

  // One combination of colours that is used too low somewhere, with all its places.
  function colourEntry(group) {
    const place = { page: group.places[0].page, boxes: [group.places[0].box] };
    const name = group.colour ? `${group.colour} on ${group.background ?? 'a varying background'}` : 'Text with a pattern or gradient';
    const sample = el('span', { className: 'sample', textContent: 'Sample text' });
    sample.setAttribute('aria-hidden', 'true');
    const where = el('select', { id: newId() }, ...group.places.map(({ page, text }, i) => el('option', { value: i, textContent: `Page ${page}: ${text}` })));
    const node = entry(place, name,
      paragraph('', group.ratio ? el('strong', { textContent: `Contrast ${formatRatio(group.ratio)}. ` }) : el('strong', { textContent: 'Judge this yourself. ' }),
        group.ratio ? `${group.large ? 'Large text' : 'This text'} needs ${group.needed} to 1.` : `Parts of the background give too little contrast; it needs ${group.needed} to 1. Try the calculator on the worst part.`),
      group.count > 1 ? el('div', { className: 'choice' }, el('label', { htmlFor: where.id, textContent: plural(group.count, 'place', 'places') }), where) : paragraph('muted', `“${group.places[0].text}”`));
    where.addEventListener('change', () => {
      const { page, box } = group.places[where.value];
      Object.assign(place, { page, boxes: [box] });
      node.showPlace();
    });
    if (!group.colour) return node;

    const suggestion = group.background ? nearestPass(group.colour, group.background, group.needed, group.alpha) : null;
    let chosen = edits.colours[keyOfColour(group)] ?? suggestion ?? group.colour;
    const verdict = el('p', { className: 'verdict' });
    const use = smallButton('', () => {
      const undo = edits.colours[keyOfColour(group)] !== undefined;
      set('colours', keyOfColour(group), undo ? undefined : chosen);
      update();
      reload();
      say(undo ? 'The old colour is back.' : 'The page now shows the new colour. It is saved when you apply your changes.');
    });
    const update = () => {
      sample.style.color = chosen;
      sample.style.background = group.background ?? 'transparent';
      if (group.background) {
        const value = contrast(mix(group.background, chosen, group.alpha), group.background);
        verdict.textContent = `${formatRatio(value)}: ${value >= group.needed ? 'enough' : 'too low'}`;
      }
      const active = edits.colours[keyOfColour(group)] !== undefined;
      use.textContent = active ? 'Undo the new colour' : 'Use this colour';
      use.setAttribute('aria-label', `${use.textContent}: ${name}`);
    };
    let waiting;
    const { node: field } = colourField('New text colour', chosen, (colour) => {
      chosen = colour;
      if (edits.colours[keyOfColour(group)] !== undefined) {
        set('colours', keyOfColour(group), chosen);
        clearTimeout(waiting);
        waiting = setTimeout(reload, 400);
      }
      update();
    });
    update();
    field.append(use);
    node.append(field, el('div', { className: 'choice' }, group.background ? sample : '', verdict));
    return node;
  }

  function contrastPanel() {
    return [
      paragraph('', 'People with low vision, and anyone in bright sunlight, need enough difference between text and background. Changing a colour changes how the PDF looks.'),
      calculatorBox(),
      whenMeasured('Measuring the contrast of all text…', () => [
        paragraph('', measured.colours.length
          ? `${plural(measured.colours.length, 'combination', 'combinations')} of colours found with too little contrast. A new colour is used in all its places at once.`
          : 'All text has enough contrast.'),
        el('ul', { className: 'items' }, ...measured.colours.map((group) => colourEntry(group))),
        paragraph('muted', 'Text inside pictures isn’t measured, and neither are icons and charts. Logos and decoration don’t need contrast.'),
      ]),
    ];
  }

  // ---- Finding words ----

  // A small form to look for words on the page that is shown. `onPick` gets the words and their place.
  function wordFinder(wants, action, onPick) {
    const field = el('input', { type: 'text', id: newId(), maxLength: 500 });
    const list = el('ul', { className: 'items' });
    const button = el('button', { type: 'submit', className: 'quiet', textContent: 'Find on this page' });
    const form = el('form', { noValidate: true, className: 'finder' }, el('div', { className: 'form-row' },
      el('div', { className: 'field grow' }, el('label', { htmlFor: field.id, textContent: 'Words as they are on the page' }), field), button));
    const search = async () => {
      if (!field.value.trim()) return say('Enter the words to look for.');
      const page = currentPage();
      say('Looking…');
      try {
        const { found } = await api(`/api/scans/${id}/find`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page, text: field.value }) });
        say(found.length ? `Found in ${plural(found.length, 'place', 'places')} on page ${page}.` : `Not found on page ${page}. Go to the right page, or try fewer words: they have to be next to each other.`);
        list.replaceChildren(...found.map((words, i) => {
          const usable = words.can === 'all' || words.can === wants;
          const title = `“${words.text}”${found.length > 1 ? `, place ${i + 1}` : ''}`;
          return entry(words, title, usable
            ? smallButton(action, () => { list.replaceChildren(); field.value = ''; onPick(words); }, `${action}: ${title}`)
            : paragraph('muted', why(words.can, wants)));
        }));
        if (found.length) show(page, found.flatMap((words) => words.boxes));
      } catch (error) {
        say(error.message);
      }
    };
    form.addEventListener('submit', (event) => { event.preventDefault(); search(); });
    return el('div', {}, form, list);
  }

  const why = (can, wants) => (wants === 'link' && can === 'language' ? 'This is already a link.'
    : can === 'nothing' && wants === 'link' ? 'This text isn’t tagged. Say what it is under Content, apply that, and then make the link.'
      : 'These words are stored as one whole with other text, or aren’t tagged. Set the language of the whole text above instead.');
  const keyOf = ({ page, start, count }) => `${page}-${start}-${count}`;
  const bare = ({ page, start, count, text }) => ({ page, start, count, text });

  // ---- Links ----

  const addressError = (address) => (ADDRESS.test(address) ? '' : 'Enter a complete address, such as https://example.com or name@example.com.');

  // Where a link goes: a web address or a page. `put` gets { address } or { page }.
  function targetFields({ goes, address, toPage }, put, extra = []) {
    const kind = el('select', { id: newId() }, ...extra, el('option', { value: 'address', textContent: 'A web or email address' }), el('option', { value: 'page', textContent: 'A page in this PDF' }));
    kind.value = goes;
    const url = el('input', { type: 'text', inputMode: 'url', id: newId(), maxLength: 2000, value: address ?? '', autocomplete: 'off', spellcheck: false });
    const page = el('input', { type: 'number', id: newId(), min: 1, max: items.pages, value: toPage ?? '' });
    const error = el('p', { className: 'error', id: newId() });
    url.setAttribute('aria-describedby', error.id);
    const addressField = labelled('Address', url), pageField = labelled('Page', page);
    const update = (leaving) => {
      addressField.hidden = kind.value !== 'address';
      pageField.hidden = kind.value !== 'page';
      error.textContent = '';
      if (kind.value === 'address') {
        const text = completeAddress(url.value);
        if (leaving && text) {
          url.value = text;
          error.textContent = addressError(text);
        }
        put({ address: text });
      } else if (kind.value === 'page') {
        const number = Number(page.value);
        const right = Number.isInteger(number) && number >= 1 && number <= items.pages;
        if (leaving && page.value && !right) error.textContent = `Enter a page from 1 to ${items.pages}.`;
        put({ page: right ? number : 0 });
      } else put({});
    };
    kind.addEventListener('change', () => update(false));
    url.addEventListener('input', () => update(false));
    url.addEventListener('change', () => update(true));
    page.addEventListener('input', () => update(false));
    page.addEventListener('change', () => update(true));
    addressField.hidden = goes !== 'address';
    pageField.hidden = goes !== 'page';
    return el('div', { className: 'target' }, labelled('Goes to', kind), addressField, pageField, error);
  }

  const problemOf = (link) => {
    const edit = edits.links[link.id] ?? {};
    if (edit.remove) return '';
    if (link.goes === 'nowhere' && edit.address === undefined && edit.page === undefined) return 'This link leads nowhere. Enter an address or remove it.';
    return linkProblem({ description: edit.description ?? link.description });
  };

  function linkEntry(link, i) {
    const change = (values) => {
      const next = { ...edits.links[link.id], ...values };
      for (const key of Object.keys(next)) if (next[key] === undefined || next[key] === false) delete next[key];
      set('links', link.id, Object.keys(next).length ? next : undefined);
      note.textContent = problemOf(link);
    };
    const edit = edits.links[link.id] ?? {};
    const note = el('p', { className: 'error', textContent: problemOf(link) });
    const field = el('input', { type: 'text', id: newId(), maxLength: 500, value: edit.description ?? link.description });
    field.addEventListener('input', () => {
      const text = field.value.trim();
      change({ description: text && text !== link.description ? text : undefined });
    });
    const now = edit.address !== undefined ? { goes: 'address', address: edit.address } : edit.page !== undefined ? { goes: 'page', toPage: edit.page || '' } : link;
    const target = targetFields(now, ({ address, page }) => change({
      address: address !== undefined && (link.goes !== 'address' || address !== link.address) ? address : undefined,
      page: page !== undefined && (link.goes !== 'page' || page !== link.toPage) ? page : undefined,
    }), link.goes === 'other' ? [el('option', { value: 'other', textContent: 'Something else, such as a file' })] : link.goes === 'nowhere' ? [el('option', { value: 'nowhere', textContent: 'Nowhere' })] : []);
    const fields = el('div', {}, target, labelled('Description', field));
    const remove = el('input', { type: 'checkbox', id: newId(), checked: Boolean(edit.remove) });
    fields.hidden = remove.checked;
    remove.addEventListener('change', () => { fields.hidden = remove.checked; change({ remove: remove.checked }); });
    return entry(link, link.text || `Link ${i + 1}`, note, fields,
      el('div', { className: 'check' }, remove, el('label', { htmlFor: remove.id, textContent: 'Remove this link; the text stays' })));
  }

  function newLinkEntry(link, refresh) {
    const field = el('input', { type: 'text', id: newId(), maxLength: 500, value: link.description });
    field.addEventListener('input', () => { link.description = field.value.trim(); changed(); });
    return entry(link, link.text, targetFields({ goes: link.to === undefined ? 'address' : 'page', address: link.address, toPage: link.to || '' }, ({ address, page }) => {
      link.address = address;
      link.to = page;
      changed();
    }), labelled('Description', field), smallButton('Don’t make this a link', () => { set('newLinks', keyOf(link), undefined); refresh(); }, `Don’t make this a link: ${link.text}`));
  }

  function linksPanel() {
    const all = el('option', { value: 'all', textContent: `All links (${items.links.length})` });
    const open = items.links.filter(problemOf);
    const which = el('select', { id: newId() }, el('option', { value: 'open', textContent: `Links that need attention (${open.length})` }), all);
    which.value = open.length ? 'open' : 'all';
    const list = el('ul', { className: 'items' });
    const draw = () => list.replaceChildren(...items.links.map((link, i) => [link, i]).filter(([link]) => which.value === 'all' || open.includes(link)).map(([link, i]) => linkEntry(link, i)));
    which.addEventListener('change', draw);
    draw();

    const made = el('ul', { className: 'items' });
    const forgotten = el('div');
    const add = (words) => {
      const link = { ...bare(words), boxes: words.boxes, address: words.address ?? '', to: undefined, description: words.text };
      set('newLinks', keyOf(words), link);
      refresh();
      made.lastElementChild.querySelector(link.address ? 'input[type=text][maxlength="500"]' : 'input[inputmode=url]').focus();
      say('Say where the link goes and what the reader will find there.');
    };
    const refresh = () => {
      made.replaceChildren(...Object.values(edits.newLinks).map((link) => newLinkEntry(link, refresh)));
      const left = forgottenLinks();
      forgotten.replaceChildren(...(left.length ? [el('h4', { textContent: 'Addresses in the text that aren’t links' }), el('ul', { className: 'items' }, ...left.map((words) => entry(words, words.text,
        words.can === 'all' || words.can === 'link' ? smallButton('Make this a link', () => add(words), `Make this a link: ${words.text}`) : paragraph('muted', why(words.can, 'link')))))] : []));
    };
    refresh();
    return [
      paragraph('', 'Say where each link goes, in words that make sense on their own. A bare web address or “click here” doesn’t.'),
      items.links.length ? el('div', { className: 'choice' }, el('label', { htmlFor: which.id, textContent: 'Show' }), which) : paragraph('', 'This PDF has no links.'),
      list,
      el('h3', { textContent: 'Add a link' }),
      items.hasTags ? el('div', {}, made, whenMeasured('Looking for addresses that aren’t links…', () => { refresh(); return [forgotten]; }), wordFinder('link', 'Make this a link', add))
        : paragraph('muted', 'This PDF has no tags, so links can’t be added.'),
    ];
  }

  const forgottenLinks = () => (measured?.forgottenLinks ?? []).filter((words) => !edits.newLinks[keyOf(words)]);

  // ---- Language ----

  const dismissed = new Set(); // suggestions that a person turned down
  const languageOf = (item) => edits.langs[item.id] ?? item.lang;
  const openGuess = (item) => item.guess && !languageOf(item) && !dismissed.has(item.id);
  const documentLanguage = () => edits.lang ?? items.lang;

  function languagePanel() {
    const texts = items.tagged.filter((item) => item.text);
    const which = el('select', { id: newId() });
    const list = el('ul', { className: 'items' });
    const bulk = el('div', { className: 'choice' });
    const same = () => `Same as the document${documentLanguage() ? ` (${languageName(documentLanguage())})` : ''}`;
    let shown = [];

    const choose = (item, lang) => {
      if (lang) dismissed.delete(item.id);
      else dismissed.add(item.id);
      set('langs', item.id, lang === item.lang ? undefined : lang);
    };
    const draw = () => {
      shown = texts.filter({ guess: openGuess, marked: languageOf, page: (item) => item.page === currentPage() }[which.value]);
      list.replaceChildren(...shown.map((item) => {
        const select = languageSelect(languageOf(item));
        select.id = newId();
        // The language of the document goes first, and means that nothing is marked.
        for (const option of select.options) if (!option.value) option.textContent = same();
        if (![...select.options].some((option) => !option.value)) select.prepend(el('option', { value: '', textContent: same() }));
        select.value = languageOf(item);
        select.addEventListener('change', () => { choose(item, select.value); totals(); });
        return entry(item, item.text, el('div', { className: 'choice' }, el('label', { htmlFor: select.id, textContent: 'Language' }), select,
          openGuess(item) ? smallButton(`Mark as ${languageName(item.guess)}`, (event) => { choose(item, item.guess); select.value = item.guess; event.target.remove(); select.focus(); totals(); }, `Mark as ${languageName(item.guess)}: ${item.text.slice(0, 60)}`) : ''));
      }));
      if (!shown.length) list.append(el('li', { textContent: which.value === 'page' ? 'This page has no tagged text.' : 'Nothing here.' }));
      totals();
    };
    const totals = () => {
      const count = (test) => texts.filter(test).length;
      const value = which.value;
      which.replaceChildren(
        el('option', { value: 'guess', textContent: `Probably another language (${count(openGuess)})` }),
        el('option', { value: 'marked', textContent: `Marked as another language (${count(languageOf)})` }),
        el('option', { value: 'page', textContent: 'Everything on this page' }));
      which.value = value || (count(openGuess) ? 'guess' : 'page');
      const guesses = which.value === 'guess' ? [...Map.groupBy(shown.filter(openGuess), (item) => item.guess)].filter(([, found]) => found.length > 1) : [];
      bulk.replaceChildren(...guesses.map(([lang, found]) => smallButton(`Mark all ${found.length} as ${languageName(lang)}`, () => {
        for (const item of found) choose(item, lang);
        draw();
        which.focus();
        say(`${plural(found.length, 'text', 'texts')} marked as ${languageName(lang)}.`);
      })));
    };
    which.addEventListener('change', draw);
    totals();
    draw();

    const marked = el('ul', { className: 'items' });
    const refresh = () => marked.replaceChildren(...Object.values(edits.phrases).map((words) => {
      const select = languageSelect(words.lang);
      select.id = newId();
      select.addEventListener('change', () => { words.lang = select.value; changed(); });
      return entry(words, `“${words.text}”`, el('div', { className: 'choice' }, el('label', { htmlFor: select.id, textContent: 'Language' }), select,
        smallButton('Remove', () => { set('phrases', keyOf(words), undefined); refresh(); }, `Remove: “${words.text}”`)));
    }));
    refresh();
    return [
      paragraph('', 'A screen reader needs to know when the language changes, or it reads English with a Dutch voice. Names, technical terms and common loanwords don’t need it.'),
      el('div', { className: 'choice' }, el('label', { htmlFor: which.id, textContent: 'Show' }), which),
      bulk, list,
      paragraph('muted', 'Dutch, English, German and French are recognised, in texts of at least a sentence. You can mark any language.'),
      ...(items.hasTags ? [el('h3', { textContent: 'Only a few words' }), marked,
        wordFinder('language', 'Mark the language', (words) => {
          set('phrases', keyOf(words), { ...bare(words), boxes: words.boxes, lang: documentLanguage().startsWith('en') ? 'nl' : 'en' });
          refresh();
          marked.lastElementChild.querySelector('select').focus();
          say('Choose the language of these words.');
        })] : []),
    ];
  }

  // ---- Checklist ----

  const RESULTS = [['', 'Not judged yet'], ['pass', 'Pass'], ['fail', 'Fail'], ['na', 'Doesn’t apply']];
  const answers = scan.checklist ??= {};
  let saving = Promise.resolve(), timer;
  const save = () => {
    clearTimeout(timer);
    timer = undefined;
    const body = JSON.stringify(answers);
    saving = saving.catch(() => {}).then(() => api(`/api/scans/${id}/checklist`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body }));
    saving.then(() => say('Checklist saved.'), (error) => say(`The checklist wasn’t saved. ${error.message}`));
  };
  const later = () => { clearTimeout(timer); timer = setTimeout(save, 800); };

  function checklistPanel() {
    const total = el('p');
    const update = () => {
      const count = (wanted) => criteria.filter((item) => (answers[item.id]?.result ?? '') === wanted).length;
      total.textContent = `${criteria.length - count('')} of ${criteria.length} judged: ${count('pass')} pass, ${count('fail')} fail, ${plural(count('na'), 'doesn’t', 'don’t')} apply.`;
      changed();
    };
    const known = { ...facts(),
      '2.4.2': !items.title && !edits.title ? 'There is no title yet.' : suggested('title') ? `The title “${items.title}” was guessed from the file name.` : `The title is “${edits.title ?? items.title}”.`,
      '3.1.1': !items.lang && !edits.lang ? 'No language is set.' : suggested('lang') ? 'The language was guessed from the text.' : '',
      ...(measured && {
      '1.4.3': openColours() ? `${plural(openColours(), 'combination', 'combinations')} of colours with too little contrast found.`
        : measured.colours.length ? 'All text with too little contrast has a new colour that isn’t saved yet.' : 'All text that could be measured has enough contrast.',
      '1.4.5': measured.withoutText.length ? `Pages that are only a picture: ${measured.withoutText.slice(0, 20).join(', ')}${measured.withoutText.length > 20 ? ' and more' : ''}. They need text recognition (OCR).` : '',
    }),
    '2.4.4': items.links.some(problemOf) ? `${plural(items.links.filter(problemOf).length, 'link needs', 'links need')} attention.` : items.links.length ? '' : 'This PDF has no links.',
    '3.1.2': items.tagged.some(openGuess) ? `${plural(items.tagged.filter(openGuess).length, 'text is', 'texts are')} probably in another language and not marked.` : '' };
    const rows = criteria.map(({ id: key, level, title, question, tab }) => {
      const group = `check-${key}`;
      const put = (values) => {
        answers[key] = { ...answers[key], ...values };
        if (!answers[key].result) delete answers[key].result;
        if (!answers[key].note) delete answers[key].note;
        if (!Object.keys(answers[key]).length) delete answers[key];
      };
      const note = el('textarea', { id: newId(), rows: 1, maxLength: 1000, value: answers[key]?.note ?? '' });
      note.addEventListener('input', () => { put({ note: note.value.trim() }); later(); });
      return el('li', { className: 'item touched' }, el('fieldset', {},
        el('legend', {}, title, ' ', el('span', { className: 'muted', textContent: `${key}, level ${level}` })),
        paragraph('', question),
        known[key] ? paragraph('advice', known[key]) : null,
        el('div', { className: 'choice results' }, ...RESULTS.map(([value, label]) => {
          const radio = el('input', { type: 'radio', name: group, id: newId(), value, checked: (answers[key]?.result ?? '') === value });
          radio.addEventListener('change', () => { put({ result: value }); update(); later(); });
          return el('span', {}, radio, el('label', { htmlFor: radio.id, textContent: label }));
        }), tab ? smallButton(`Go to: ${tab}`, () => openTab(tab)) : ''),
        el('label', { htmlFor: note.id, textContent: 'Note (optional)' }), note));
    });
    update();
    return [
      paragraph('', 'Software can’t judge these. The answers are saved straight away with this scan, and new versions take them along, so check them again after big changes.'),
      total,
      el('ul', { className: 'items checklist' }, ...rows),
      paragraph('muted', 'This isn’t all of WCAG, only what usually matters in a PDF. A complete checklist doesn’t prove that a file meets WCAG.'),
    ];
  }

  return {
    measure,
    // By the names in PLACES: what to show, and how much still needs attention.
    panels: {
      'Title and language': [detailsPanel, () => ['title', 'lang'].filter((name) => suggested(name) || !(edits[name] ?? items[name])).length],
      Links: [linksPanel, () => items.links.filter(problemOf).length + forgottenLinks().length],
      Contrast: [contrastPanel, openColours],
      'Other languages': [languagePanel, () => items.tagged.filter(openGuess).length],
      Checklist: [checklistPanel, () => criteria.filter((item) => !answers[item.id]?.result).length],
    },
    // New colours as the repair service wants them.
    colours: () => (measured?.colours ?? []).flatMap((group) => (edits.colours[keyOfColour(group)] ? [{ to: edits.colours[keyOfColour(group)], texts: group.texts }] : [])),
    // What still stands in the way of saving.
    problem() {
      const wrong = (link) => (link.address !== undefined && addressError(link.address)) || (link.page === 0 || link.to === 0 ? 'Enter a page of this PDF.' : '');
      for (const link of items.links) {
        const edit = edits.links[link.id];
        if (edit && !edit.remove && wrong(edit)) return `Link “${link.text || link.description}”: ${wrong(edit)}`;
      }
      for (const link of Object.values(edits.newLinks)) {
        if (wrong(link)) return `New link “${link.text}”: ${wrong(link)}`;
        if (!link.description) return `New link “${link.text}”: enter a description.`;
      }
      const phrase = Object.values(edits.phrases).find((words) => !words.lang);
      return phrase ? `Choose the language of “${phrase.text}”.` : '';
    },
    // Saves the last answers of the checklist, so that a new version gets them too.
    async finish() {
      if (Object.keys(edits.colours).length) await measure();
      if (timer) save();
      await saving;
    },
  };
}
