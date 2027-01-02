// The whole table, to choose what single cells are: first select cells, then say what they are.
import { el, plural } from './shared.js';

const HEADERS = { '': 'Ordinary cell', Column: 'Column header', Row: 'Row header', Both: 'Header of both', '?': 'Header, unclear of what' };

export function createCells({ model, show }) {
  const headerOf = (table, r, c) => model.edits.tables[table.id]?.cells?.[`${r},${c}`] ?? table.cells[r][c].header;

  // Whether nothing tells which cells are headers, or some header doesn't say what it belongs to.
  function headersMissing(table) {
    const edit = model.edits.tables[table.id];
    if (!edit?.cells) return !edit && (!table.headers || table.unclear);
    const all = table.cells.flatMap((row, r) => row.map((cell, c) => headerOf(table, r, c)));
    return !all.some((header) => header && header !== '?') || all.includes('?');
  }

  // The quick choices, written out per cell.
  function asCells(table, mode) {
    const cells = {};
    table.cells.forEach((row, r) => row.forEach(({ header }, c) => {
      const top = r === 0 && mode !== 'column', side = c === 0 && mode !== 'row';
      const wanted = top && side ? 'Both' : top ? 'Column' : side ? 'Row' : header === '?' ? (c ? 'Column' : 'Row') : header;
      if (wanted !== header) cells[`${r},${c}`] = wanted;
    }));
    return Object.keys(cells).length ? { cells } : undefined;
  }

  function cellChoice(table) {
    const selected = new Set();
    const buttons = new Map();
    // Merged cells push the ones after them aside, so work out in which column each cell really is.
    const places = [], taken = new Set();
    table.cells.forEach((row, r) => {
      let column = 0;
      row.forEach((cell, c) => {
        while (taken.has(`${r},${column}`)) column++;
        for (let y = 0; y < Math.min(cell.rowSpan, table.cells.length - r); y++) for (let x = 0; x < Math.min(cell.colSpan, 100); x++) taken.add(`${r + y},${column + x}`);
        places.push({ key: `${r},${c}`, r, c, cell, column });
        column += cell.colSpan;
      });
    });
    const width = Math.min(Math.max(...places.map(({ column, cell }) => column + cell.colSpan)), 100);
    const refresh = () => {
      for (const { key, r, c, cell, column } of places) {
        const button = buttons.get(key), header = headerOf(table, r, c);
        button.setAttribute('aria-pressed', String(selected.has(key)));
        button.dataset.header = header;
        button.replaceChildren(cell.text || '(empty)', header ? el('small', { textContent: HEADERS[header] }) : '');
        button.setAttribute('aria-label', `${cell.text || 'Empty'}. ${HEADERS[header]}. Row ${r + 1}, column ${column + 1}`);
      }
      const boxes = places.filter(({ key, cell }) => selected.has(key) && cell.box);
      const page = boxes[0]?.cell.page;
      if (page) show(page, boxes.filter(({ cell }) => cell.page === page).map(({ cell }) => cell.box));
      status.textContent = selected.size ? `${plural(selected.size, 'cell', 'cells')} selected` : 'No cells selected';
    };
    const toggle = (keys) => {
      const on = keys.some((key) => !selected.has(key));
      for (const key of keys) selected[on ? 'add' : 'delete'](key);
      refresh();
    };
    const line = (label, wanted) => {
      const button = el('button', { type: 'button', className: 'line', textContent: label });
      button.setAttribute('aria-label', `Select ${label.toLowerCase()}`);
      button.addEventListener('click', () => toggle(places.filter(wanted).map(({ key }) => key)));
      return button;
    };
    const status = el('span', { className: 'muted' });
    status.setAttribute('role', 'status');
    const grid = el('table', { className: 'cells' },
      el('thead', {}, el('tr', {}, el('td'), ...Array.from({ length: width }, (_, x) =>
        el('td', {}, line(`Column ${x + 1}`, ({ column, cell }) => column === x || (column < x && column + cell.colSpan > x)))))),
      el('tbody', {}, ...table.cells.map((row, r) => el('tr', {}, el('td', {}, line(`Row ${r + 1}`, (place) => place.r === r)),
        ...row.map((cell, c) => {
          const button = el('button', { type: 'button' });
          buttons.set(`${r},${c}`, button);
          button.addEventListener('click', () => toggle([`${r},${c}`]));
          return el('td', { colSpan: Math.min(cell.colSpan, 100), rowSpan: cell.rowSpan }, button);
        })))));
    const apply = el('div', { className: 'choice' }, 'Selected cells are:', ...['Column', 'Row', 'Both', ''].map((header) => {
      const button = el('button', { type: 'button', className: 'quiet', textContent: HEADERS[header] });
      button.addEventListener('click', () => {
        if (!selected.size) { status.textContent = 'Select cells first'; return; }
        const cells = { ...model.edits.tables[table.id]?.cells };
        for (const key of selected) {
          const [r, c] = key.split(',').map(Number);
          if (table.cells[r][c].header === header) delete cells[key];
          else cells[key] = header;
        }
        const number = selected.size;
        selected.clear();
        model.set('tables', table.id, Object.keys(cells).length ? { cells } : undefined);
        refresh();
        status.textContent = `${plural(number, 'cell is', 'cells are')} now: ${HEADERS[header].toLowerCase()}`;
      });
      return button;
    }), status);
    refresh();
    return el('div', {}, el('p', { className: 'muted', textContent: 'Select cells, or a whole row or column, and then say what they are.' }), apply, el('div', { className: 'table-wrap' }, grid));
  }

  return { asCells, cellChoice, headersMissing };
}
