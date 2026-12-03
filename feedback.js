/* CalendarAutomation feedback add-on
 * Loads after app.js. Stores only corrected OCR text -> shift mappings locally.
 * No screenshots, image crops, or event data are uploaded.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'calendarautomation.feedback.v1';
  const SHIFT_OPTIONS = ['Nappalos', 'Éjszakás', 'Délelőtt'];
  let store = { version: 1, corrections: [] };
  let currentResult = null;
  let storageAvailable = true;

  function loadStore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.corrections)) store = parsed;
      }
    } catch (error) {
      storageAvailable = false;
      console.warn('A helyi visszajelzési tárhely nem érhető el.', error);
    }
  }

  function saveStore() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
      storageAvailable = true;
      return true;
    } catch (error) {
      storageAvailable = false;
      alert('A böngésző nem tudta tartósan elmenteni a javítást. Ellenőrizd a tárhelybeállításokat.');
      console.warn(error);
      return false;
    }
  }

  function normalizeRaw(value) {
    return String(value || '')
      .toLocaleLowerCase('hu')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '');
  }

  function learnedShift(raw) {
    const key = normalizeRaw(raw);
    if (!key) return null;
    const matches = [...new Set(
      store.corrections.filter(item => item.key === key).map(item => item.shift)
    )];
    // Conflicting human corrections are deliberately not auto-applied.
    return matches.length === 1 ? matches[0] : null;
  }

  function addStyles() {
    if (document.getElementById('feedbackStyles')) return;
    const style = document.createElement('style');
    style.id = 'feedbackStyles';
    style.textContent = `
      .feedback-cell { min-width: 190px; }
      .feedback-controls { display:flex; flex-direction:column; gap:6px; }
      .feedback-controls select, .feedback-controls button {
        min-height:38px; width:100%; border-radius:8px; padding:6px 9px;
        border:1px solid #cbd5e1; background:#fff; color:#172554; font:inherit;
      }
      .feedback-controls button { background:#e0e7ff; font-weight:600; }
      .feedback-note { color:#475569; font-size:.85rem; margin:10px 0; }
      .feedback-tools { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
      .feedback-tools button { min-height:38px; border-radius:8px; padding:7px 12px; }
      @media (max-width:640px) {
        .feedback-cell { min-width:150px; }
      }
    `;
    document.head.appendChild(style);
  }

  function ensureHeader() {
    const headerRow = document.querySelector('#resultPanel table thead tr');
    if (headerRow && !headerRow.querySelector('[data-feedback-heading]')) {
      const th = document.createElement('th');
      th.textContent = 'Javítás / visszajelzés';
      th.dataset.feedbackHeading = '1';
      headerRow.appendChild(th);
    }
  }

  function getItemForRow(row, result) {
    const date = row.cells[0]?.textContent?.trim();
    return {
      event: result.events.find(item => item.date === date),
      review: result.review.find(item => item.date === date)
    };
  }

  function decorateRows(result) {
    ensureHeader();
    const rows = document.querySelectorAll('#eventsBody tr');
    rows.forEach(row => {
      if (row.dataset.feedbackReady === '1') return;
      row.dataset.feedbackReady = '1';
      const date = row.cells[0]?.textContent?.trim() || '';
      const raw = row.cells[2]?.textContent?.trim() || '';
      const { event, review } = getItemForRow(row, result);
      const current = event?.shift || '';
      const cell = document.createElement('td');
      cell.className = 'feedback-cell';

      const wrapper = document.createElement('div');
      wrapper.className = 'feedback-controls';

      const select = document.createElement('select');
      select.setAttribute('aria-label', `${date} műszak javítása`);
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = 'Válassz műszakot…';
      select.appendChild(empty);
      SHIFT_OPTIONS.forEach(label => {
        const option = document.createElement('option');
        option.value = label;
        option.textContent = label;
        select.appendChild(option);
      });
      select.value = current;

      const save = document.createElement('button');
      save.type = 'button';
      save.textContent = 'Javítás mentése';
      save.addEventListener('click', () => {
        const shift = select.value;
        if (!shift) {
          alert('Előbb válassz ki egy műszaktípust.');
          return;
        }
        if (!raw) {
          alert('Ehhez a sorhoz nincs eltárolt OCR-szöveg, ezért nem készíthető szöveges tanítópélda.');
          return;
        }

        const key = normalizeRaw(raw);
        store.corrections.push({
          date,
          raw,
          key,
          shift,
          confidence: event?.ocrConfidence ?? review?.ocrConfidence ?? 0,
          updatedAt: new Date().toISOString()
        });
        if (!saveStore()) return;

        if (event) {
          event.shift = shift;
          event.correctedByUser = true;
        } else if (review) {
          result.review = result.review.filter(item => item.date !== date);
          result.events.push({
            date,
            shift,
            raw,
            ocrConfidence: review.ocrConfidence || 0,
            matchScore: review.matchScore || 0,
            correctedByUser: true
          });
        }
        result.events.sort((a, b) => a.date.localeCompare(b.date));
        recognizedEvents = result.events;
        feedbackRenderResults(result);
        const status = document.getElementById('feedbackStatus');
        if (status) status.textContent = `Javítás elmentve. ${store.corrections.length} visszajelzés van ezen az eszközön.`;
      });

      wrapper.append(select, save);
      cell.appendChild(wrapper);
      row.appendChild(cell);
    });
  }

  function ensureTools() {
    const actions = document.querySelector('#resultPanel .actions');
    if (!actions || document.getElementById('exportFeedback')) return;

    const exportButton = document.createElement('button');
    exportButton.id = 'exportFeedback';
    exportButton.type = 'button';
    exportButton.className = 'secondary';
    exportButton.textContent = 'Visszajelzések exportálása';
    exportButton.addEventListener('click', exportStore);

    const importLabel = document.createElement('label');
    importLabel.className = 'secondary';
    importLabel.style.cssText = 'display:inline-flex;align-items:center;padding:8px 12px;border:1px solid #cbd5e1;border-radius:8px;cursor:pointer;';
    importLabel.textContent = 'Visszajelzések importálása';
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.hidden = true;
    input.addEventListener('change', importStore);
    importLabel.appendChild(input);

    actions.append(exportButton, importLabel);

    const note = document.createElement('p');
    note.className = 'feedback-note';
    note.id = 'feedbackStatus';
    note.textContent = storageAvailable
      ? `A javítások csak ebben a böngészőben tárolódnak. ${store.corrections.length} korábbi visszajelzés.`
      : 'A böngésző helyi tárhelye nem érhető el; a javítások nem biztos, hogy megmaradnak.';
    actions.insertAdjacentElement('afterend', note);
  }

  function exportStore() {
    const blob = new Blob([JSON.stringify(store, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'calendarautomation-feedback.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function importStore(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const imported = JSON.parse(await file.text());
      if (!imported || !Array.isArray(imported.corrections)) {
        throw new Error('A fájl nem megfelelő visszajelzés-mentés.');
      }
      const valid = imported.corrections.filter(item =>
        item && typeof item.raw === 'string' &&
        SHIFT_OPTIONS.includes(item.shift)
      ).map(item => ({
        date: String(item.date || ''),
        raw: item.raw,
        key: normalizeRaw(item.raw),
        shift: item.shift,
        confidence: Number(item.confidence || 0),
        updatedAt: item.updatedAt || new Date().toISOString()
      }));
      store.corrections.push(...valid);
      saveStore();
      alert(`${valid.length} visszajelzés importálva. A következő felismerésnél használhatók.`);
      const status = document.getElementById('feedbackStatus');
      if (status) status.textContent = `${store.corrections.length} visszajelzés van ezen az eszközön.`;
    } catch (error) {
      alert(`Nem sikerült importálni: ${error.message}`);
    } finally {
      event.target.value = '';
    }
  }

  loadStore();
  addStyles();

  // Exact OCR-text matches can reuse an earlier human correction.
  const originalReadShiftCell = readShiftCell;
  readShiftCell = async function (...args) {
    const result = await originalReadShiftCell(...args);
    const correction = learnedShift(result.raw);
    if (correction) {
      result.label = correction;
      result.learnedFromFeedback = true;
    }
    return result;
  };

  const originalRenderResults = renderResults;
  function feedbackRenderResults(result) {
    currentResult = result;
    originalRenderResults(result);
    ensureTools();
    decorateRows(result);
    const status = document.getElementById('feedbackStatus');
    if (status) status.textContent = `A javítások csak ebben a böngészőben tárolódnak. ${store.corrections.length} visszajelzés.`;
  }
  renderResults = feedbackRenderResults;
})();
