// TeamSpirit 勤務表ページ（meitecgroup--tex.vf.force.com/apex/TimeAttendance）上で動く
// ページ内自動入力コア。Playwright を使わず DOM 操作だけで入力・保存する（スマホSafari用）。
(function () {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const vis = el => !!el && el.offsetParent !== null;
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  async function waitFor(fn, ms = 10000, step = 200) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(step); }
    return null;
  }
  async function waitSpinner(ms = 15000) {
    await waitFor(() => !$$('.commons-spinner').some(vis), ms);
  }
  // React 制御の input に値を入れる（ネイティブ setter → input/change → blur）
  function setValue(input, v) {
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    input.blur();
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  }
  const byText = (sel, text, root = document) => $$(sel, root).filter(vis).find(e => (e.innerText || '').trim() === text);

  function findRow(day) {
    return $$('tr.timesheet-pc-main-content-timesheet-daily-row').find(r => {
      const em = r.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-date em');
      return em && em.textContent.trim() === String(day);
    });
  }
  function dialog(title) {
    return $$('[class*="ModalDialog__Dialog"]').filter(vis).filter(d => !title || d.innerText.includes(title)).pop();
  }

  // 出退勤を入力して保存
  async function setAttendance(day, start, end, log) {
    await waitSpinner();
    const row = findRow(day); if (!row) throw new Error(day + '日の行がありません');
    (row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time button') || row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time')).click();
    const dlg = await waitFor(() => dialog('勤務時間入力'));
    if (!dlg) throw new Error('勤務時間入力が開きません');
    await sleep(500);
    let t = $$('input.commons-fields-att-time-field', dlg);
    setValue(t[0], start); await sleep(400);
    t = $$('input.commons-fields-att-time-field', dlg);
    setValue(t[1], end); await sleep(600);
    log && log(`入力値 ${t[0].value}-${t[1].value}`);
    byText('button', '保存', dlg).click();
    await sleep(1500); await waitSpinner();
    await waitFor(() => !dialog('勤務時間入力'), 8000);
    log && log(`出退勤 ${start}-${end} 保存`);
  }

  // 工数: 主ジョブ行のコンボボックスに時間を入れて保存
  async function setKousu(day, jobMatch, hhmm, log) {
    await waitSpinner();
    await sleep(1500);
    let job = null;
    for (let i = 0; i < 2 && !job; i++) {
      findRow(day).querySelector('[data-testid="timesheet-pc__daily-summary-button"]').click();
      job = await waitFor(() => $$('[class*="TaskRowWrapper"]').find(w => w.innerText.includes(jobMatch)), 10000);
    }
    if (!job) throw new Error('ジョブ行なし: ' + jobMatch);
    const cb = job.querySelector('[class*="Combobox__Input"]');
    setValue(cb, hhmm); await sleep(700);
    log && log(`工数入力値 ${cb.value}`);
    const d = dialog();
    const saveBtn = $$('button', d).filter(vis).find(b => b.innerText.includes('保存して閉じる'));
    saveBtn.click();
    await sleep(2000);
    const warn = document.body.innerText.includes('作業時間が登録されていない');
    const pat = document.body.innerText.includes('勤務パターンの適用');
    await waitSpinner();
    log && log(`工数 保存${warn ? '（警告: 作業時間未登録）' : ''}${pat ? '（勤務パターン未適用）' : ''}`);
    return !warn && !pat;
  }

  function readRow(day) {
    const r = findRow(day);
    return r ? [...r.querySelectorAll('td')].map(td => (td.innerText || '').trim()).slice(3, 8).join(' | ') : null;
  }

  window.TSCore = { sleep, waitFor, waitSpinner, setValue, findRow, dialog, setAttendance, setKousu, readRow };
})();
