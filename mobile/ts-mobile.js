/*
 * TeamSpirit 勤怠・工数 自動入力（スマホ版）
 * 勤務表ページ（*.vf.force.com/apex/TimeAttendance）上で動作する。サーバー不要・端末内で完結。
 * 設定はこの端末のブラウザ(localStorage)にのみ保存。パスワード等の認証情報は扱わない。
 * 申請のうち「月次勤務確定」は行わない（日次の勤務時間変更申請のみ）。
 */
(function () {
  'use strict';
  const VERSION = '0.1.10';
  if (window.__TSM_LOADED) {
    // 同じ版ならパネルを再表示。古い版が読み込まれたままなら、実行中でない限り新しい版に差し替える
    const busy = document.querySelector('#tsm-go');
    if ((window.TSM && window.TSM.VERSION === VERSION) || (busy && busy.disabled)) { window.__TSM_SHOW && window.__TSM_SHOW(); return; }
    document.querySelectorAll('#tsm-root,#tsm-hud').forEach(el => el.remove());
  }
  window.__TSM_LOADED = true;

  // ---------- 汎用 ----------
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const vis = el => !!el && el.offsetParent !== null;
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const txt = el => ((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim();
  async function waitFor(fn, ms = 10000, step = 200) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { let v; try { v = fn(); } catch (e) { v = null; } if (v) return v; await sleep(step); }
    return null;
  }
  async function waitSpinner(ms = 15000) { await waitFor(() => !$$('.commons-spinner').some(vis), ms); }
  function click(el) {
    if (!el) return false;
    const o = { bubbles: true, cancelable: true, view: window };
    try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent('mousedown', o));
    try { el.dispatchEvent(new PointerEvent('pointerup', o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.click();
    return true;
  }
  function setValue(input, v) {
    input.focus();
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function commit(input) {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', keyCode: 9, bubbles: true }));
    input.blur();
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  }
  function pressEnter(input) {
    for (const t of ['keydown', 'keypress', 'keyup']) input.dispatchEvent(new KeyboardEvent(t, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  }
  function selectValue(sel, v) {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, v);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const leafByText = (text, root = document, exact = true) =>
    $$('*', root).filter(e => e.children.length === 0 && vis(e)).filter(e => exact ? txt(e) === text : txt(e).includes(text));
  const btnByText = (text, root = document, exact = true) =>
    $$('button', root).filter(vis).filter(b => exact ? txt(b) === text : txt(b).includes(text));

  function normTime(s) {
    s = String(s || '').trim().replace('：', ':');
    if (/^\d{1,2}:\d{2}$/.test(s)) { const [h, m] = s.split(':'); return String(+h).padStart(2, '0') + ':' + m; }
    const d = s.replace(/\D/g, '');
    if (d.length === 3) return '0' + d[0] + ':' + d.slice(1);
    if (d.length === 4) return d.slice(0, 2) + ':' + d.slice(2);
    return s;
  }
  const toMin = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(normTime(t)); return m ? (+m[1]) * 60 + (+m[2]) : null; };
  const fmt = m => { m = ((m % 1440) + 1440) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
  function computeWork(start, end, brk) {
    const s = toMin(start), e0 = toMin(end); if (s == null || e0 == null) return '';
    let e = e0; if (e < s) e += 1440;
    let bs = 720, be = 780;
    if (brk) { const a = toMin(brk.start), b = toMin(brk.end); if (a != null && b != null) { bs = a; be = b; } }
    return fmt(Math.max(0, (e - s) - Math.max(0, Math.min(e, be) - Math.max(s, bs))));
  }

  // ---------- 設定（この端末のlocalStorageのみ） ----------
  const FAV_KEYS = ['製品分野', '業務区分', '業務種別_技術要素１', '業務種別_技術要素２', '業務種別_技術要素3', 'アウトプット名称'];
  const SHANAI_JOBS = [
    { label: '労務懇談会（無償）', match: '労務懇談会 無償' },
    { label: '労務懇談会（有償）', match: '労務懇談会 有償' },
    { label: '定期健康診断', match: '社内業務_定期健康診断' },
    { label: '代表者連絡会', match: '社内業務_代表者連絡会' },
    { label: '客先所定内移動時間', match: '客先所定内移動時間' },
    { label: '個人面談', match: '社内業務_個人面談' },
  ];
  const KINMU = ['出社', '在宅：客先業務', '在宅：社内業務のみ', 'その他'];
  // 入力ルール（2026年12月〜）: 客先業務日は「出社」を使わない。交通費不支給はマイカー通勤者のみ
  const WORK_TYPES = [
    { id: 'office', short: '出社', label: '出社のみ', basho: '在宅：社内業務のみ', biko: '', kotsuhi: false },
    { id: 'am', short: 'AM在宅', label: '出社/在宅（AM在宅）', basho: '在宅：客先業務', biko: 'AM在宅', kotsuhi: false },
    { id: 'pm', short: 'PM在宅', label: '出社/在宅（PM在宅）', basho: '在宅：客先業務', biko: 'PM在宅', kotsuhi: false },
    { id: 'home', short: '在宅', label: '在宅のみ', basho: '在宅：客先業務', biko: '', kotsuhi: true },
    { id: 'trip', short: '出張', label: '出張', basho: '在宅：社内業務のみ', biko: '出張', kotsuhi: false },
    { id: 'tripd', short: '直行出張', label: '出張（直行）', basho: '在宅：社内業務のみ', biko: '出張', kotsuhi: true },
  ];
  const wtype = id => WORK_TYPES.find(w => w.id === id) || WORK_TYPES[0];
  const CFG_KEY = 'tsm.config.v1';
  const defCfg = () => ({ jobMatch: '', favorites: {}, picklists: { 知識: '', 技能: '' }, kinmuBasho: '', gyomuNaiyo: '', dailyRequest: true, workType: 'office', myCar: false });
  const loadCfg = () => { try { return Object.assign(defCfg(), JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); } catch (e) { return defCfg(); } };
  const saveCfg = c => { try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch (e) {} };

  // ---------- 勤務表の操作 ----------
  const ROW = 'tr.timesheet-pc-main-content-timesheet-daily-row';
  const BASE = '.timesheet-pc-main-content-timesheet-display-field-layout-item-row';
  function findRow(day) {
    return $$(ROW).find(r => { const em = r.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-date em'); return em && em.textContent.trim() === String(day); });
  }
  // 見出しの文字（例: 備考・手当）から、その日の行の同じ列のセルを返す
  function colCell(row, label) {
    const ths = $$('thead th').filter(th => txt(th) === label);
    for (const th of ths) { const c = row.cells[th.cellIndex]; if (c) return c; }
    return null;
  }
  const isSubmitted = row => { const b = row.querySelector(`${BASE}__button button`); return !!(b && b.disabled); };
  const shownMonthLabel = () => { const s = $$('select').find(s => [...s.options].some(o => /年.*月/.test(o.text))); return s ? s.options[s.selectedIndex].text : ''; };
  const shownMonth = () => { const s = $$('select').find(s => [...s.options].some(o => /年.*月/.test(o.text))); return s ? s.value.slice(0, 7) : ''; };
  const modal = title => $$('[class*="ModalDialog__Dialog"]').filter(vis).filter(d => !title || txt(d).includes(title)).pop();

  async function cleanup() {
    for (let k = 0; k < 5; k++) {
      let acted = false;
      for (const t of ['キャンセル', '閉じる']) for (const b of btnByText(t)) { click(b); acted = true; await sleep(350); }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      if (!acted) break;
      await sleep(350);
    }
  }

  async function chooseOption(text) {
    const opt = await waitFor(() => $$('[role="option"],[class*="Option"],li').filter(vis).find(o => txt(o) === text) || leafByText(text).pop(), 4000);
    if (opt) { click(opt); await sleep(500); return true; }
    return false;
  }

  // 勤務時間変更申請（申請済みならスキップ）
  async function doRequest(day, log) {
    const row = findRow(day);
    const btn = row && row.querySelector('button[class*="timesheet-request-button"]');
    if (!btn) { log('  申請: ＋ボタンなし（スキップ）'); return; }
    click(btn);
    let item = null;
    for (let i = 0; i < 8 && !item; i++) {
      await sleep(900);
      item = $$('[class*="daily-att-request-dialog-menu__item"]').find(e => txt(e).includes('勤務時間変更'));
      if (!item && i === 3) click(btn);
    }
    if (!item) { await cleanup(); log('  申請: メニューが開けません（スキップ）'); return; }
    click(item);
    const dlg = await waitFor(() => $$('[class*="daily-att-request-dialog"]').filter(vis).sort((a, b) => txt(b).length - txt(a).length)[0], 8000);
    await sleep(1500);
    if (!dlg) { log('  申請: ダイアログなし（スキップ）'); return; }
    if (txt(dlg).includes('申請済み')) {
      log('  勤務時間変更: 申請済み（保持）');
      const c = btnByText('キャンセル', dlg).pop(); c && click(c); await sleep(800); return;
    }
    const left = $$('button', dlg).find(b => txt(b) === '勤務時間変更'); left && click(left);
    await sleep(2000);
    const pat = (dlg.querySelector('input[class*="FormForPattern"]') || {}).value || '既定';
    const ap = btnByText('申請', dlg).pop();
    if (!ap) { log('  申請: 申請ボタンなし（スキップ）'); await cleanup(); return; }
    click(ap); await sleep(2000);
    for (const t of ['OK', 'はい']) { const b = btnByText(t).pop(); if (b) { click(b); await sleep(1000); } }
    await sleep(800);
    log(`  勤務時間変更を申請（パターン=${pat}）`);
    const c = $$('[class*="daily-att-request-dialog"] button').filter(vis).find(b => txt(b) === 'キャンセル'); c && click(c);
    await sleep(600);
  }

  // 必要な休憩（みなし5分を含めて6時間超→45分、8時間超→60分）に対する不足分。既定の休憩は12:00-13:00
  function breakShortage(start, clientEnd, postwork) {
    const s = toMin(start), e = toMin(clientEnd); if (s == null || e == null || e <= s) return 0;
    const lunch = Math.max(0, Math.min(e, 780) - Math.max(s, 720));
    const work = (e - s) - lunch + postwork.reduce((a, x) => a + durMin(x), 0) + 5;
    const need = work > 480 ? 60 : work > 360 ? 45 : 0;
    return Math.max(0, need - lunch);
  }

  function splitSocials(d) {
    const ce = toMin(d.end);
    const all = (d.shanai || []).filter(s => s && s.job && s.start && s.end).sort((a, b) => toMin(a.start) - toMin(b.start));
    const isPost = s => ce != null && toMin(s.start) >= ce;
    return { all, postwork: all.filter(isPost), midday: all.filter(s => !isPost(s)) };
  }
  const durMin = s => Math.max(0, (toMin(s.end) || 0) - (toMin(s.start) || 0));

  async function addFusyuro(dlg, bs, be, log, label, kind = '不就労') {
    bs = normTime(bs); be = normTime(be);
    if (toMin(be) == null || toMin(bs) == null || toMin(be) <= toMin(bs)) return;
    const ex = $$('input.commons-fields-att-time-field', dlg).map(i => i.value);
    for (let i = 2; i + 1 < ex.length; i += 2) if (ex[i] === bs && ex[i + 1] === be) { log(`    ${label} ${bs}-${be} は入力済み`); return; }
    const plusImg = $$('[class*="RestTime__IconButton"] img[src*="AAB4A"]', dlg).pop();
    if (plusImg) click(plusImg.closest('[class*="RestTime__IconButton"]'));
    await sleep(800);
    const t = $$('input.commons-fields-att-time-field', dlg);
    if (t.length >= ex.length + 2) {
      setValue(t[t.length - 2], bs); commit(t[t.length - 2]); await sleep(400);
      setValue(t[t.length - 1], be); commit(t[t.length - 1]); await sleep(400);
      const dd = $$('[class*="DropdownButton__Button"]', dlg).pop();
      if (dd && kind !== '休憩') { click(dd); await sleep(700); await chooseOption(kind); }
      log(`    ${label} ${bs}-${be} 追加`);
    } else log(`    ⚠ ${label} ${bs}-${be} の追加に失敗（手動で入れてください）`);
  }

  async function doAttendance(day, d, log) {
    const row = findRow(day);
    const st = txt(row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time'));
    const en = txt(row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-end-time'));
    const had = /\d{1,2}:\d{2}/.test(st) && /\d{1,2}:\d{2}/.test(en);
    const { postwork } = splitSocials(d);
    const start = normTime(d.start);
    const clientEnd = normTime(d.end);
    // 退勤は客先終了（業務後の社内業務があればその終了）。みなし5分はTeamSpiritが自動で付ける。
    let out = postwork.length ? normTime(postwork[postwork.length - 1].end) : clientEnd;
    // 休憩不足（入力ルール）: 退勤の後ろに不足分の休憩を入れ、その終わりを退勤にする（13:00-19:00 → 休憩19:00-19:45・退勤19:45）
    const short = breakShortage(start, clientEnd, postwork);
    if (short && postwork.length) log(`  ⚠ 休憩が${short}分不足しています。業務後の社内業務がある日は手動で休憩を入れてください`);
    else if (short) { log(`  休憩が${short}分不足 → 休憩 ${clientEnd}-${fmt(toMin(clientEnd) + short)} を追加し、そこを退勤にします`); out = fmt(toMin(clientEnd) + short); }
    d._breakShort = short && !postwork.length ? short : 0;
    if (had) {
      // 同じ値（退勤はみなし5分込みの表示も同じ扱い）なら保存し直さない
      if (!postwork.length && toMin(st) === toMin(start) && [0, 5].includes(toMin(en) - toMin(out))) { log(`  出退勤は同じ値で入力済み（${st}-${en}）`); return; }
      log(`  出退勤を上書きします（${st}-${en} → ${start}-${out}）`);
      d._attChanged = true;
    }
    await waitSpinner();
    click(row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time button') || row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time'));
    const dlg = await waitFor(() => modal('勤務時間入力'), 8000);
    if (!dlg) throw new Error('勤務時間入力が開きません');
    await sleep(500);
    let t = $$('input.commons-fields-att-time-field', dlg);
    setValue(t[0], start); commit(t[0]); await sleep(400);
    t = $$('input.commons-fields-att-time-field', dlg);
    setValue(t[1], out); commit(t[1]); await sleep(600);
    if (postwork.length) { await sleep(800); await addFusyuro(dlg, clientEnd, postwork[0].start, log, '移動(不就労)'); }
    if (d._breakShort) { await sleep(800); await addFusyuro(dlg, clientEnd, out, log, '休憩(不足分)', '休憩'); }
    const save = btnByText('保存', dlg).pop();
    click(save);
    await sleep(1500); await waitSpinner();
    await waitFor(() => !modal('勤務時間入力'), 8000);
    log(`  出退勤 ${start}-${out} 保存`);
  }

  function hasRealKousu(row) {
    const el = row.querySelector('[data-testid="timesheet-pc__daily-summary-button__task-time"]');
    if (!el) return false;
    const m = /(\d{1,3}):(\d{2})/.exec(txt(el));
    return !m || (+m[1]) * 60 + (+m[2]) > 5;
  }
  // 工数の合計が、勤務表の出退勤から計算した時間と違うか
  function kousuMismatch(row) {
    const get = sel => txt(row.querySelector(sel));
    const st = get('.timesheet-pc-main-content-timesheet-daily-row__col-start-time');
    const en = get('.timesheet-pc-main-content-timesheet-daily-row__col-end-time');
    const total = toMin(get('[data-testid="timesheet-pc__daily-summary-button__task-time"]'));
    const work = toMin(computeWork(st, en));
    return total != null && work != null && total !== work;
  }
  const jobRows = () => $$('[class*="TaskRowWrapper"]').filter(vis);
  const jobRow = key => jobRows().find(w => String(key).split(/\s+/).filter(Boolean).every(k => txt(w).includes(k)));

  async function openSummary(day) {
    await waitSpinner(); await sleep(1200);
    for (let i = 0; i < 2; i++) {
      click(findRow(day).querySelector('[data-testid="timesheet-pc__daily-summary-button"]'));
      if (await waitFor(() => jobRows().length > 0, 10000)) { await sleep(800); return true; }
    }
    throw new Error('工数画面が開きません');
  }

  async function ensureJob(cfg, log) {
    if (jobRow(cfg.jobMatch)) return cfg.jobMatch;
    log(`    ジョブ「${cfg.jobMatch || '(未設定)'}」が一覧に無いため追加します`);
    const add = leafByText('ジョブを追加').pop();
    if (!add) throw new Error('「ジョブを追加」がありません');
    click(add); await sleep(3000);
    const dlg = modal();
    const search = dlg.querySelector('input');
    const term = String(cfg.jobMatch).replace(/[\d_\-]+/g, ' ').trim().split(/\s+/)[0] || '客先業務';
    let cands = [];
    for (const q of [...new Set([term, '客先業務'])]) {
      setValue(search, q); pressEnter(search); await sleep(2000);
      const cat = leafByText(q, dlg).pop(); if (cat) { click(cat); await sleep(2000); }
      cands = [...new Set($$('*', dlg).filter(e => e.children.length === 0).map(txt).filter(t => /^\d{6,}_/.test(t)))];
      if (cands.length) break;
    }
    const nameOf = s => String(s).replace(/^[\d_\-]+/, '');
    let chosen = cands.find(c => cfg.jobMatch && (c.includes(cfg.jobMatch) || cfg.jobMatch.includes(c)))
      || (cands.filter(c => nameOf(c) === nameOf(cfg.jobMatch)).length === 1 ? cands.find(c => nameOf(c) === nameOf(cfg.jobMatch)) : null)
      || (cands.length === 1 ? cands[0] : null);
    if (!chosen) { const c = btnByText('キャンセル', dlg).pop(); c && click(c); throw new Error('主ジョブが特定できません。候補: ' + (cands.join(' / ') || 'なし')); }
    click(leafByText(chosen, dlg)[0]); await sleep(600);
    click(btnByText('決定', dlg).pop()); await sleep(2500);
    if (!(await waitFor(() => jobRow(chosen), 8000))) throw new Error('ジョブ追加に失敗');
    if (chosen !== cfg.jobMatch) { log(`    主ジョブを「${chosen}」に更新`); cfg.jobMatch = chosen; saveCfg(cfg); }
    return chosen;
  }

  const hasAll = (t, key) => String(key).split(/\s+/).filter(Boolean).every(k => t.includes(k));
  // 工数画面で「ジョブを追加」→カテゴリ（例: 社内業務）→名前に key の語をすべて含むジョブを選ぶ
  async function addJobByName(key, category, log) {
    if (jobRow(key)) return true;
    const add = leafByText('ジョブを追加').pop();
    if (!add) throw new Error('「ジョブを追加」がありません');
    click(add); await sleep(3000);
    const dlg = modal();
    const search = dlg && dlg.querySelector('input');
    if (search) { setValue(search, category); pressEnter(search); await sleep(2000); }
    const cat = leafByText(category, dlg).pop(); if (cat) { click(cat); await sleep(2000); }
    const hit = $$('*', dlg).filter(e => e.children.length === 0 && vis(e)).find(e => hasAll(txt(e), key));
    if (!hit) { const c = btnByText('キャンセル', dlg).pop(); c && click(c); await sleep(800); log(`    ⚠ ジョブ「${key.replace(' ', '・')}」が見つかりません（手動で追加してください）`); return false; }
    log(`    ジョブ「${txt(hit)}」を追加`);
    click(hit); await sleep(600);
    click(btnByText('決定', dlg).pop()); await sleep(2500);
    return !!(await waitFor(() => jobRow(key), 8000));
  }

  async function pickFavorite(key, code, log) {
    const fb = btnByText('お気に入りから検索').pop(); fb && click(fb); await sleep(900);
    const s = $$('input[placeholder*="Enter"]').filter(vis).pop();
    if (s) { setValue(s, code); pressEnter(s); await sleep(1200); }
    const hit = $$('[class*="ResultBody"] *').filter(e => e.children.length === 0 && vis(e) && txt(e).includes(code))[0]
      || leafByText(code, document, false).pop();
    if (!hit) throw new Error('お気に入りに ' + code + ' がありません');
    click(hit); await sleep(400);
    const ok = $$('[class*="ExtendedItemHierarchyDialog__Ok"]').filter(vis).pop();
    click(ok); await sleep(1000);
    log(`    ${key}=${code}`);
  }
  const hierTitle = () => (leafByText('', document, false).map(txt).find(t => /選択$/.test(t) && t.length <= 16) || '');

  async function setRange(key, start, end, log) {
    if (!jobRow(key)) await addJobByName(key, '社内業務', log);
    const w = jobRow(key); if (!w) { log(`    「${key}」の行なし（スキップ）`); return; }
    let t = $$('input.commons-fields-att-time-field', w);
    if (t.length >= 2 && /\d/.test(t[0].value) && /\d/.test(t[1].value)) { log(`    ${key} は入力済み（保持）`); return; }
    const mb = $$('[class*="ToggleSwitchTripleButton__Button"]', w)[0]; if (mb) { click(mb); await sleep(700); }
    t = $$('input.commons-fields-att-time-field', w);
    if (t.length < 2) { log(`    ⚠ ${key} の時間欄なし`); return; }
    setValue(t[0], normTime(start)); commit(t[0]); await sleep(400);
    setValue(t[1], normTime(end)); commit(t[1]); await sleep(400);
    log(`    ${key} ${normTime(start)}-${normTime(end)}`);
  }

  async function saveSummary(log) {
    for (let a = 0; a < 3; a++) {
      const b = btnByText('保存して閉じる', document, false).pop(); click(b);
      await sleep(2000);
      const body = document.body.innerText;
      if (body.includes('勤務パターンの適用')) {
        log('  勤務パターンがまだ反映されていません'); await cleanup(); return 'pattern'; }
      if (body.includes('作業時間が登録されていない')) { const c = btnByText('キャンセル').pop(); c && click(c); await sleep(900); continue; }
      await waitSpinner();
      if (!btnByText('保存して閉じる', document, false).length) return 'ok';
    }
    await cleanup(); return 'fail';
  }

  let _curDay = 0;
  async function doKousu(day, d, cfg, log) {
    _curDay = day;
    const { all, midday, postwork } = splitSocials(d);
    const middayMin = midday.reduce((s, x) => s + durMin(x), 0);
    if (hasRealKousu(findRow(day)) && (d._attChanged || kousuMismatch(findRow(day)))) {
      log('  工数が出退勤と合わないため、主ジョブの時間を更新します');
      await openSummary(day);
      const row = jobRow(cfg.jobMatch);
      const cb = row && row.querySelector('[class*="Combobox__Input"]');
      if (!cb) { await cleanup(); throw new Error('主ジョブの工数欄が見つかりません。TeamSpiritで工数を直してください'); }
      let v = computeWork(d.start, d.end);
      if (middayMin) v = fmt(Math.max(0, toMin(v) - middayMin));
      const before = cb.value;
      setValue(cb, v); commit(cb); await sleep(700);
      log(`    主ジョブの工数 ${before || '(空)'} → ${cb.value}`);
      for (const s of all) await setRange(s.job, s.start, s.end, log);
      const r0 = await saveSummary(log); if (r0 === 'ok') log('  工数 保存'); return r0;
    }
    if (hasRealKousu(findRow(day))) {
      if (!postwork.length) { log('  工数は入力済み（保持）'); if (midday.length) log('    ⚠ 業務中の社内業務は手動で調整してください'); return 'ok'; }
      log('  工数は入力済み → 業務後の社内業務のみ追記');
      await openSummary(day);
      for (const s of postwork) await setRange(s.job, s.start, s.end, log);
      const r1 = await saveSummary(log); if (r1 === 'ok') log('  工数 保存'); return r1;
    }
    await openSummary(day);
    const key = await ensureJob(cfg, log);
    const cells = () => $$('.task__extended__item-list__item.task-hierarchy .container', jobRow(key));
    const n = cells().length;
    for (let i = 0; i < n; i++) {
      click(cells()[i]); await sleep(1200);
      if (!$$('[class*="ExtendedItemHierarchyDialog"]').some(vis)) continue;
      const k = hierTitle().replace(/選択$/, '');
      const code = (cfg.favorites || {})[k];
      if (code) { try { await pickFavorite(k, code, log); } catch (e) { log(`    ${k} ERR ${e.message}`); const c = $$('[class*="ExtendedItemHierarchyDialog"] button').filter(vis).find(b => txt(b) === 'キャンセル'); c && click(c); await sleep(600); } }
      else { const c = $$('[class*="ExtendedItemHierarchyDialog"] button').filter(vis).find(b => txt(b) === 'キャンセル'); c && click(c); await sleep(600); }
    }
    const sels = $$('select', jobRow(key));
    const pk = cfg.picklists || {};
    ['知識', '技能'].forEach((k, i) => { if (pk[k] && sels[i]) { selectValue(sels[i], pk[k]); log(`    ${k}=${pk[k]}`); } });
    let kousu = computeWork(d.start, d.end);
    if (middayMin) { kousu = fmt(Math.max(0, toMin(kousu) - middayMin)); log(`    客先工数から業務中の社内業務${middayMin}分を差引`); }
    const cb = jobRow(key).querySelector('[class*="Combobox__Input"]');
    setValue(cb, kousu); commit(cb); await sleep(700);
    log(`    工数実績=${kousu}（反映=${cb.value}）`);
    for (const s of all) await setRange(s.job, s.start, s.end, log);
    const r2 = await saveSummary(log); if (r2 === 'ok') log('  工数 保存'); return r2;
  }

  // 勤務表を再読込（ヘッダの更新ボタン。無ければ月セレクトを再選択）
  async function refreshGrid() {
    const th = $$('thead th')[0];
    const btn = th && th.querySelector('button,[role="button"],svg,img');
    if (btn) click(btn.closest('button') || btn);
    else { const sel = $$('select').find(x => [...x.options].some(o => /年.*月/.test(o.text))); if (sel) selectValue(sel, sel.value); }
    await sleep(1500); await waitSpinner(); await sleep(1000);
  }

  // 工数入力。申請直後は勤務パターンの反映待ちで弾かれることがあるため、再読込して最大3回やり直す
  async function doKousuRetry(day, d, cfg, log) {
    for (let i = 0; i < 3; i++) {
      const r = await doKousu(day, d, cfg, log);
      if (r === 'ok') return;
      if (r !== 'pattern') throw new Error('工数を保存できませんでした（TeamSpiritで確認してください）');
      log(`  → ${5 * (i + 1)}秒待って勤務表を再読込し、工数入力をやり直します（${i + 1}/3）`);
      await sleep(5000 * (i + 1)); await refreshGrid();
    }
    throw new Error('勤務パターンが反映されず工数を保存できませんでした（申請状況を確認してください）');
  }

  async function doRowFields(day, d, cfg, log) {
    const w = wtype(d.workType || cfg.workType);
    const row = findRow(day);
    const gi = row.querySelector(`${BASE}__text input`);
    const dd = row.querySelector(`${BASE}__dropdown [class*="DropdownButton__Button"]`);
    const bkCell = colCell(row, '備考');
    const bk = bkCell && bkCell.querySelector('input,textarea');
    let changed = false;
    if (gi && !gi.value && cfg.gyomuNaiyo) { setValue(gi, cfg.gyomuNaiyo); commit(gi); changed = true; }
    if (dd && txt(dd) !== w.basho) { click(dd); await sleep(900); if (await chooseOption(w.basho)) { changed = true; log(`  勤務場所=${w.basho}（${w.label}）`); } else log(`  ⚠ 勤務場所「${w.basho}」を選べません`); }
    else log(`  勤務場所は ${w.basho}（${w.label}）`);
    if (bk && w.biko && !bk.value.includes(w.biko)) { setValue(bk, bk.value ? `${bk.value} ${w.biko}` : w.biko); commit(bk); changed = true; log(`  備考に「${w.biko}」`); }
    else if (!bk && w.biko) log(`  ⚠ 備考欄が見つかりません（「${w.biko}」を手動で記入）`);
    if (changed) { const sb = row.querySelector(`${BASE}__button button`); sb && click(sb); await sleep(2500); await waitSpinner(); log('  行保存'); }
    if (w.kotsuhi && cfg.myCar) await doKotsuhi(day, log);
  }

  // 手当「交通費不支給」にチェック＋数量1（マイカー通勤者の在宅のみ・直行出張）
  async function doKotsuhi(day, log) {
    const cell = colCell(findRow(day), '手当');
    const btn = cell && cell.querySelector('button');
    if (!btn) { log('  ⚠ 手当の＋が見つかりません（交通費不支給は手動で）'); return; }
    click(btn);
    const dlg = await waitFor(() => modal('手当'), 8000);
    if (!dlg) { log('  ⚠ 手当画面が開きません（交通費不支給は手動で）'); return; }
    await sleep(800);
    const tr = $$('tr,[role="row"],[class*="Row"]', dlg).filter(r => txt(r).includes('交通費不支給')).sort((x, y) => txt(x).length - txt(y).length)[0];
    const cb = tr && tr.querySelector('input[type="checkbox"]');
    const num = tr && [...tr.querySelectorAll('input')].find(i => i.type !== 'checkbox');
    if (!cb || !num) { await cleanup(); log('  ⚠ 交通費不支給の欄が見つかりません（手動で）'); return; }
    if (!cb.checked) { click(cb); await sleep(400); }
    setValue(num, '1'); commit(num); await sleep(400);
    const ok = btnByText('登録', dlg).pop();
    if (!ok) { await cleanup(); log('  ⚠ 手当の登録ボタンがありません'); return; }
    click(ok); await sleep(1500); await waitSpinner();
    log('  交通費不支給 ✓（数量1）');
  }

  // ---------- 写真から読み取り（OCR。端末内で処理。PC版 ocr-node.js と同じ抽出ロジック） ----------
  const TIME_RE = /([0-2]?\d)[:：.](\d{2})/g;
  const WEEKDAY_DAY_RE = /([0-3]?\d)\s*[（(]?\s*[月火水木金土日]/;

  function ocrNorm(h, m) { return String(+h).padStart(2, '0') + ':' + m; }

  function detectDay(txt) {
    const wd = txt.match(WEEKDAY_DAY_RE);
    if (wd) { const d = +wd[1]; if (d >= 1 && d <= 31) return d; }
    const cleaned = txt.replace(/([0-2]?\d)[:：.](\d{2})/g, ' ');
    const m = cleaned.match(/(?<!\d)([0-3]?\d)(?!\d)/);
    if (m) { const d = +m[1]; if (d >= 1 && d <= 31) return d; }
    return null;
  }

  function timesIn(txt) {
    const out = []; let m; TIME_RE.lastIndex = 0;
    while ((m = TIME_RE.exec(txt))) out.push(ocrNorm(m[1], m[2]));
    return out;
  }

  // 実労働時間の表記（例: 9h 57m）。行の最初の一致 = 実労働時間列。
  const DUR_RE = /(\d{1,2})h\s*(\d{2})m/;
  function toMinN(t) { const m = /^(\d{1,2}):(\d{2})$/.exec(t); return m ? (+m[1]) * 60 + (+m[2]) : null; }
  function fmtMin(min) { min = ((min % 1440) + 1440) % 1440; return String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0'); }
  // 実労働 = (退勤-出勤) - 休憩枠(12:00-13:00)との重なり
  function workOf(s, e, bs = 720, be = 780) { return (e - s) - Math.max(0, Math.min(e, be) - Math.max(s, bs)); }
  const ocrMedian = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

  // words: [{x,y,text}] -> [{day,start,end}]
  function extract(words) {
    const items = words.filter(w => w.text && w.text.trim()).map(w => ({ x: w.x, y: w.y, text: w.text.trim() }));
    items.sort((a, b) => a.y - b.y || a.x - b.x);
    const rows = []; let cur = []; let lastY = null; const tol = 14;
    for (const it of items) {
      if (lastY === null || Math.abs(it.y - lastY) <= tol) cur.push(it);
      else { rows.push(cur); cur = [it]; }
      lastY = it.y;
    }
    if (cur.length) rows.push(cur);

    const data = [];
    const partials = []; // 時刻が1つしか読めなかった行（出勤列の文字化け等）
    const startXs = [], endXs = [];
    for (const row of rows) {
      row.sort((a, b) => a.x - b.x);
      const txt = row.map(i => i.text).join(' ');
      // 時刻をx座標付きで収集（どの列の時刻かの判定に使う）
      const tws = [];
      for (const it of row) { let m; TIME_RE.lastIndex = 0; while ((m = TIME_RE.exec(it.text))) tws.push({ t: ocrNorm(m[1], m[2]), x: it.x }); }
      const y = row.reduce((s, i) => s + i.y, 0) / row.length;
      if (tws.length >= 2) {
        data.push({ y, ocrDay: detectDay(txt), start: tws[0].t, end: tws[1].t });
        startXs.push(tws[0].x); endXs.push(tws[1].x);
      } else if (tws.length === 1) {
        const dm = txt.match(DUR_RE);
        if (dm) partials.push({ y, ocrDay: detectDay(txt), time: tws[0].t, x: tws[0].x, dur: (+dm[1]) * 60 + (+dm[2]) });
      }
    }
    // 片方の時刻が文字化けした行を「読めた時刻 ± 実労働時間(＋休憩)」で復元する。
    // 読めた時刻が出勤か退勤かは正常行の列位置(x)で判定（正常行が無ければ退勤とみなす）。
    // 復元値は workOf での検算に一致した場合のみ採用（誤読の混入を防ぐ）。
    const sx = ocrMedian(startXs), ex = ocrMedian(endXs);
    for (const p of partials) {
      if (!p.dur || p.dur <= 0) continue;
      const t = toMinN(p.time);
      if (t == null) continue;
      const isEnd = (sx == null || ex == null) ? true : Math.abs(p.x - ex) <= Math.abs(p.x - sx);
      let start = null, end = null;
      if (isEnd) {
        for (const cand of [t - p.dur, t - p.dur - 60]) {
          if (cand >= 0 && workOf(cand, t) === p.dur) { start = fmtMin(cand); end = p.time; break; }
        }
      } else {
        for (const cand of [t + p.dur, t + p.dur + 60]) {
          if (cand < 1440 && workOf(t, cand) === p.dur) { start = p.time; end = fmtMin(cand); break; }
        }
      }
      if (start && end) data.push({ y: p.y, ocrDay: p.ocrDay, start, end });
    }
    if (!data.length) return [];
    data.sort((a, b) => a.y - b.y);
    const ys = data.map(d => d.y);
    const diffs = [];
    for (let i = 1; i < ys.length; i++) { const d = ys[i] - ys[i - 1]; if (d > 5) diffs.push(d); }
    diffs.sort((a, b) => a - b);
    const rowH = diffs.length ? diffs[0] : 1;
    const anchor = data.find(d => d.ocrDay && d.ocrDay >= 1 && d.ocrDay <= 9) || data[0];
    const aDay = anchor.ocrDay || 1, aY = anchor.y;
    const out = []; const seen = new Set();
    for (const d of data) {
      let day = aDay + Math.round((d.y - aY) / rowH);
      if (day < 1 || day > 31) day = d.ocrDay || day;
      if (seen.has(day) || day < 1 || day > 31) continue;
      seen.add(day); out.push({ day, start: d.start, end: d.end });
    }
    return out;
  }

  function collectWords(data) {
    if (data && data.words && data.words.length) return data.words;
    const ws = [];
    (data.blocks || []).forEach(b => (b.paragraphs || []).forEach(p => (p.lines || []).forEach(l => (l.words || []).forEach(w => ws.push(w)))));
    return ws;
  }

  let tessLoading = null;
  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve();
    if (!tessLoading) tessLoading = new Promise((res, rej) => {
      const sc = document.createElement('script');
      sc.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      sc.onload = res; sc.onerror = () => { tessLoading = null; rej(new Error('OCRの読み込みに失敗（通信を確認）')); };
      document.head.appendChild(sc);
    });
    return tessLoading;
  }
  // 大きな写真は縮小・グレー化してから読む（iPhoneのメモリ対策）
  async function prepImage(file) {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const g = c.getContext('2d'); g.filter = 'grayscale(1) contrast(1.3)'; g.drawImage(bmp, 0, 0, c.width, c.height);
    return c;
  }
  async function ocrFile(file, onProgress) {
    await loadTesseract();
    const worker = await window.Tesseract.createWorker(['jpn', 'eng'], 1, { logger: m => m && m.status && onProgress(`${m.status} ${Math.round((m.progress || 0) * 100)}%`) });
    try {
      const { data } = await worker.recognize(await prepImage(file), {}, { blocks: true });
      const raw = collectWords(data);
      return extract(raw.map(w => ({ x: (w.bbox.x0 + w.bbox.x1) / 2, y: (w.bbox.y0 + w.bbox.y1) / 2, text: w.text })));
    } finally { await worker.terminate(); }
  }

  // ---------- 月末：まとめて日次申請（1日ずつ） ----------
  const cellTime = (row, c) => txt(row.querySelector(`.timesheet-pc-main-content-timesheet-daily-row__col-${c}-time`));
  function submitTargets() {
    const ym = shownMonth(), now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const ok = [], warn = [];
    for (const r of $$(ROW)) {
      const day = +txt(r.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-date em'));
      if (!day || isSubmitted(r)) continue;
      if (!/\d:\d\d/.test(cellTime(r, 'start')) || !/\d:\d\d/.test(cellTime(r, 'end'))) continue;
      if (ym === todayKey && day > now.getDate()) continue;
      if (!hasRealKousu(r) || kousuMismatch(r)) warn.push(day); else ok.push(day);
    }
    return { ok, warn };
  }
  async function submitDay(day, log) {
    const row = findRow(day);
    await waitSpinner();
    click(row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time button') || row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time'));
    const dlg = await waitFor(() => modal('勤務時間入力'), 8000);
    if (!dlg) throw new Error('勤務時間入力が開きません');
    await sleep(800);
    const b = $$('button', dlg).filter(vis).find(x => txt(x) === '日次申請');
    if (!b) { log('    画面のボタン: ' + $$('button', dlg).filter(vis).map(txt).filter(Boolean).join(' / ')); await cleanup(); throw new Error('「日次申請」ボタンが見つかりません'); }
    click(b); await sleep(1500);
    // コメント入力などの確認画面が出たら申請・OK
    for (let i = 0; i < 3; i++) {
      const c = $$('[class*="ModalDialog__Dialog"]').filter(vis).filter(m => m !== dlg).pop();
      const go = c && ($$('button', c).filter(vis).find(x => ['申請', 'OK', 'はい'].includes(txt(x))));
      if (!go) break; click(go); await sleep(1500);
    }
    await waitSpinner(); await sleep(800);
    if (modal('勤務時間入力')) await cleanup();
    await sleep(800);
    return isSubmitted(findRow(day));
  }

  // 進捗表示フック（パネル側で差し替え）。stop が true になったら次の日の前で止める
  const progress = { day: () => {}, step: () => {}, stop: false };
  async function processDays(days, cfg, log) {
    await cleanup();
    const res = [];
    for (let di = 0; di < days.length; di++) {
      const d = days[di];
      if (progress.stop) { log('停止しました（残りは未処理）'); break; }
      const day = +d.date.slice(8, 10);
      progress.day(day, di + 1, days.length);
      log(`== ${d.date} ==`);
      if (!findRow(day)) { log('  行が見つかりません（表示中の月を確認）'); res.push(false); continue; }
      if (isSubmitted(findRow(day))) { log('  日次申請済みのため変更しません（直す場合は申請取消をしてから）'); res.push(false); continue; }
      let ok = true;
      const step = async (name, fn) => { progress.step(name, 'run'); try { await fn(); progress.step(name, 'done'); } catch (e) { ok = false; progress.step(name, 'err'); log(`  ${name}ERR ${e.message}`); await cleanup(); } };
      if (cfg.dailyRequest !== false) await step('申請', () => doRequest(day, log));
      await step('出退勤', () => doAttendance(day, d, log));
      await step('行入力', () => doRowFields(day, d, cfg, log));
      await step('工数', () => doKousuRetry(day, d, cfg, log));
      res.push(ok);
    }
    log(`完了: ${res.filter(Boolean).length}/${res.length} 日 成功`);
    if (res.some(Boolean)) log('※ 内容を確認し、出退勤時間の欄から「日次申請」をしてください（1日ずつ）');
    return res;
  }

  // 入力済みの日から設定を取得
  async function fetchSettings(log) {
    await cleanup();
    for (const r of $$(ROW)) {
      if (!hasRealKousu(r)) continue;
      const day = +txt(r.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-date em'));
      await openSummary(day);
      const w = jobRows().find(j => $$('.task__extended__item-list__item.task-hierarchy .container', j).some(c => /\d{6}/.test(txt(c))));
      if (!w) { await cleanup(); continue; }
      const codes = $$('.task__extended__item-list__item.task-hierarchy .container', w).map(c => (txt(c).match(/(\d{6})/) || [])[1] || '');
      const job = (txt(w).match(/\d{6,}_\S+/) || [''])[0];
      const sels = $$('select', w).map(s => s.value);
      const g = (findRow(day).querySelector(`${BASE}__text input`) || {}).value || '';
      const b = txt(findRow(day).querySelector(`${BASE}__dropdown [class*="DropdownButton__Button"]`));
      await cleanup();
      const fav = {}; FAV_KEYS.forEach((k, i) => { if (codes[i]) fav[k] = codes[i]; });
      log(`取得: ${job} / ${codes.filter(Boolean).join(',')} / ${b} / ${g}`);
      return { jobMatch: job, favorites: fav, picklists: { 知識: sels[0] || '', 技能: sels[1] || '' }, kinmuBasho: b, gyomuNaiyo: g };
    }
    return null;
  }

  // ---------- 入力パネル ----------
  const scale = Math.max(1, window.innerWidth / (screen.width || window.innerWidth));
  const root = document.createElement('div');
  root.id = 'tsm-root';
  root.innerHTML = `
<style>
#tsm-root{position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.35);font-family:-apple-system,"Hiragino Sans",sans-serif;font-size:${16 * scale}px;color:#1f2328}
#tsm-root *{box-sizing:border-box;font-size:inherit}
#tsm-p{position:absolute;left:0;right:0;bottom:0;max-height:92%;overflow:auto;background:#fff;border-radius:1em 1em 0 0;padding:1em;-webkit-overflow-scrolling:touch}
#tsm-p h3{margin:.2em 0 .6em;font-size:1.15em}
#tsm-p h4{margin:1em 0 .4em;font-size:1em;color:#57606a}
#tsm-p .r{display:flex;gap:.5em;align-items:center;margin:.35em 0;flex-wrap:wrap}
#tsm-p input,#tsm-p select{border:1px solid #d0d7de;border-radius:.4em;padding:.45em .5em;background:#fff;color:#1f2328}
#tsm-p button{border:0;border-radius:.5em;padding:.6em 1em;background:#0b66c3;color:#fff}
#tsm-p button.s{background:#eef1f4;color:#1f2328;border:1px solid #d0d7de}
#tsm-p .w{width:4.2em;text-align:center;padding-left:.2em;padding-right:.2em}#tsm-p .d{width:2.6em;text-align:center;padding-left:.2em;padding-right:.2em}
#tsm-log:empty{display:none}#tsm-log{background:#0d1117;color:#c9d1d9;font-family:ui-monospace,monospace;font-size:.75em!important;white-space:pre-wrap;border-radius:.5em;padding:.6em;max-height:16em;overflow:auto;margin-top:.6em}
#tsm-p .hint{font-size:.8em;color:#57606a}
#tsm-p .tabs button{flex:1}
</style>
<div id="tsm-p">
  <div class="r" style="justify-content:space-between"><h3>TS自動入力 <span class="hint">v${VERSION}</span></h3><button class="s" id="tsm-x">閉じる</button></div>
  <div class="r tabs"><button id="tsm-t1">入力</button><button class="s" id="tsm-t3">月末</button><button class="s" id="tsm-t2">設定</button></div>
  <div id="tsm-log"></div>
  <div id="tsm-v1">
    <div class="hint" id="tsm-mon"></div>
    <h4>出勤・退勤（客先の時刻。みなし5分はTeamSpiritが自動付与）</h4>
    <div class="r"><label id="tsm-ocr" style="flex:1;text-align:center;border-radius:.5em;padding:.6em 1em;background:#eef1f4;border:1px solid #d0d7de">📷 写真・スクショから読み取り<input type="file" accept="image/*" id="tsm-ocr-f" style="display:none"></label></div>
    <div class="hint">客先勤怠（日付・出勤・退勤の一覧）の画面を撮影するかスクショを選ぶと、未入力の日を下に並べます。読み取り結果は必ず確認してください。</div>
    <div id="tsm-days"></div>
    <div class="r"><button class="s" id="tsm-add">＋日を追加</button></div>
    <h4>社内業務（任意）</h4>
    <div id="tsm-sh"></div>
    <div class="r"><button class="s" id="tsm-addsh">＋社内業務</button></div>
    <div class="r" style="margin-top:.8em"><button id="tsm-go" style="flex:1">入力開始</button></div>
  </div>
  <div id="tsm-v3" style="display:none">
    <h4>月末の処理</h4>
    <div class="r"><button id="tsm-sub" style="flex:1;background:#1a7f37">今月分をまとめて日次申請</button></div>
    <div class="hint">出退勤と工数が入っていて、まだ申請していない日を1日ずつ日次申請します。就業報告の申請と月次勤務確定は、この後にTeamSpiritで手動で行ってください。</div>
  </div>
  <div id="tsm-v2" style="display:none">
    <div class="r"><button class="s" id="tsm-fetch" style="flex:1">TeamSpiritの入力済みの日から取得</button></div>
    <div class="hint">コードはTeamSpiritの「お気に入り」に登録済みのものを使います。</div>
    <h4>主ジョブ</h4><div class="r"><input id="c-job" style="flex:1" placeholder="例: 12345678_受注伝票"></div>
    <div id="c-fav"></div>
    <div class="r">知識<select id="c-k"></select>技能<select id="c-g"></select></div>
    <h4>いつもの勤務形態</h4><div class="r"><select id="c-w" style="flex:1"></select></div>
    <div class="r"><label><input type="checkbox" id="c-car"> マイカー通勤（在宅のみ・直行出張の日に交通費不支給を付ける）</label></div>
    <h4>業務内容</h4><div class="r"><input id="c-n" style="flex:1"></div>
    <div class="r"><label><input type="checkbox" id="c-req"> 勤務時間変更申請も行う</label></div>
    <div class="r"><button id="tsm-save" style="flex:1">設定を保存</button></div>
  </div>
</div>`;
  document.body.appendChild(root);
  const q = s => root.querySelector(s);
  // 実行中の進行状況バー（画面上部の小さなバー。勤務表の動きを隠さない）
  const hud = document.createElement('div');
  hud.id = 'tsm-hud';
  hud.style.cssText = `position:fixed;left:${8 * scale}px;right:${8 * scale}px;top:${8 * scale}px;z-index:2147483647;display:none;` +
    `background:rgba(13,17,23,.92);color:#fff;border-radius:${12 * scale}px;padding:${10 * scale}px ${12 * scale}px;` +
    `font:${15 * scale}px -apple-system,"Hiragino Sans",sans-serif;box-shadow:0 ${4 * scale}px ${16 * scale}px rgba(0,0,0,.35)`;
  hud.innerHTML = `<div style="display:flex;align-items:center;gap:.6em"><b id="tsm-h-t" style="flex:1">入力中</b>` +
    `<button id="tsm-h-stop" style="font:inherit;border:0;border-radius:.4em;padding:.25em .8em;background:#d1242f;color:#fff">停止</button></div>` +
    `<div id="tsm-h-steps" style="display:flex;gap:.35em;margin:.45em 0 .35em"></div>` +
    `<div style="height:.3em;background:#30363d;border-radius:.2em;overflow:hidden"><div id="tsm-h-bar" style="height:100%;width:0;background:#2f81f7;transition:width .3s"></div></div>` +
    `<div id="tsm-h-msg" style="margin-top:.35em;font-size:.85em;color:#c9d1d9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>`;
  document.body.appendChild(hud);
  const STEPS = ['申請', '出退勤', '行入力', '工数'];
  const STEP_LABEL = { 申請: '申請', 出退勤: '出退勤', 工数: '工数', 行入力: '勤務場所' };
  let stepState = {}, hudDays = [1, 1];
  function drawSteps() {
    hud.querySelector('#tsm-h-steps').innerHTML = STEPS.map(k => {
      const st = stepState[k] || '';
      const bg = st === 'run' ? '#2f81f7' : st === 'done' ? '#238636' : st === 'err' ? '#d1242f' : '#30363d';
      const mark = st === 'done' ? '✓ ' : st === 'err' ? '× ' : st === 'run' ? '▶ ' : '';
      return `<span style="flex:1;text-align:center;background:${bg};border-radius:.4em;padding:.2em 0;font-size:.85em">${mark}${STEP_LABEL[k]}</span>`;
    }).join('');
    const done = STEPS.filter(k => stepState[k] === 'done' || stepState[k] === 'err').length;
    const pct = ((hudDays[0] - 1) + done / STEPS.length) / hudDays[1] * 100;
    hud.querySelector('#tsm-h-bar').style.width = pct + '%';
  }
  progress.day = (day, i, n) => { stepState = {}; hudDays = [i, n]; hud.querySelector('#tsm-h-t').textContent = `${day}日を入力中（${i}/${n}日）`; drawSteps(); };
  progress.step = (name, st) => { stepState[name] = st; drawSteps(); };
  hud.querySelector('#tsm-h-stop').onclick = () => { progress.stop = true; hud.querySelector('#tsm-h-t').textContent = '停止します（この日の処理が終わり次第）'; };
  const logEl = q('#tsm-log');
  const LOG_KEY = 'tsm.lastlog';
  const log = m => {
    if (logEl.dataset.prev) { logEl.textContent = ''; delete logEl.dataset.prev; }
    logEl.textContent += m + '\n'; logEl.scrollTop = logEl.scrollHeight; console.log('[TSM] ' + m);
    const hm = hud.querySelector('#tsm-h-msg'); if (hm) hm.textContent = m.trim();
    try { localStorage.setItem(LOG_KEY, logEl.textContent.slice(-8000)); } catch (e) {}
  };
  const opts = (arr, v) => arr.map(o => `<option${o === v ? ' selected' : ''}>${o}</option>`).join('');

  function tab(n) { [1, 2, 3].forEach(k => { q('#tsm-v' + k).style.display = n === k ? '' : 'none'; q('#tsm-t' + k).className = n === k ? '' : 's'; }); }
  q('#tsm-t1').onclick = () => tab(1); q('#tsm-t3').onclick = () => tab(3); q('#tsm-t2').onclick = () => { fillCfg(loadCfg()); tab(2); };
  // 入力欄タップ時にiPhoneが画面を拡大しないよう、パネル表示中は現在の倍率で固定する
  let vpMeta = null, vpOrig = null;
  function lockZoom(on) {
    try {
      if (on) {
        vpMeta = document.querySelector('meta[name="viewport"]');
        vpOrig = vpMeta ? vpMeta.getAttribute('content') : null;
        if (!vpMeta) { vpMeta = document.createElement('meta'); vpMeta.name = 'viewport'; document.head.appendChild(vpMeta); }
        const W = document.documentElement.clientWidth, sc = (screen.width || W) / W;
        vpMeta.setAttribute('content', `width=${W}, initial-scale=${sc}, maximum-scale=${sc}, user-scalable=no`);
      } else if (vpMeta) {
        if (vpOrig === null) vpMeta.remove(); else vpMeta.setAttribute('content', vpOrig);
      }
    } catch (e) {}
  }
  const updMonth = () => { q('#tsm-mon').textContent = '対象月: ' + (shownMonthLabel() || '(勤務表の月を表示してください)') + '（勤務表で表示中の月）'; };
  const showPanel = () => { root.style.display = ''; updMonth(); lockZoom(true); };
  const hidePanel = () => { root.style.display = 'none'; lockZoom(false); };
  q('#tsm-x').onclick = hidePanel;
  window.__TSM_SHOW = showPanel;

  function addDay(day = '', s = '', e = '') {
    const r = document.createElement('div'); r.className = 'r';
    const wt = loadCfg().workType;
    r.style.cssText = 'display:grid;grid-template-columns:2.4em 1fr auto 1fr 1.4fr 2.2em;gap:.3em;align-items:center';
    r.innerHTML = `<input class="d" style="width:100%" inputmode="numeric" placeholder="日" value="${day}"><input class="w s1" style="width:100%" inputmode="numeric" placeholder="出勤" value="${s}">〜<input class="w e1" style="width:100%" inputmode="numeric" placeholder="退勤" value="${e}">` +
      `<select class="wt" style="width:100%;min-width:0;padding-left:.2em;padding-right:0;font-size:.85em!important">${WORK_TYPES.map(w => `<option value="${w.id}"${w.id === wt ? ' selected' : ''}>${w.short}</option>`).join('')}</select><button class="s" style="padding:.45em 0;width:100%">×</button>`;
    r.querySelector('button').onclick = () => r.remove();
    $$('.s1,.e1', r).forEach(i => i.addEventListener('blur', () => { i.value = normTime(i.value); }));
    q('#tsm-days').appendChild(r);
  }
  function addSh() {
    const r = document.createElement('div'); r.className = 'r';
    r.innerHTML = `<input class="d" inputmode="numeric" placeholder="日">日 <select>${SHANAI_JOBS.map(j => `<option value="${j.match}">${j.label}</option>`).join('')}</select><input class="w" inputmode="numeric" placeholder="開始">〜<input class="w" inputmode="numeric" placeholder="終了"><button class="s">×</button>`;
    r.querySelector('button').onclick = () => r.remove();
    $$('input.w', r).forEach(i => i.addEventListener('blur', () => { i.value = normTime(i.value); }));
    q('#tsm-sh').appendChild(r);
  }
  q('#tsm-add').onclick = () => addDay();
  q('#tsm-ocr-f').onchange = async e => {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (!f) return;
    const lab = q('#tsm-ocr'), lab0 = lab.firstChild.textContent;
    lab.firstChild.textContent = '読み取り中…（初回は数十秒）';
    try {
      const got = await ocrFile(f, m => { lab.firstChild.textContent = '読み取り中… ' + m; });
      if (!got.length) { alert('日付と時刻を読み取れませんでした。画面全体がまっすぐ写るように撮り直してください'); return; }
      const skip = [], use = [];
      for (const g of got) {
        const r = findRow(g.day);
        if (!r) continue;
        const same = toMin(cellTime(r, 'start')) === toMin(g.start) && [0, 5].includes(toMin(cellTime(r, 'end')) - toMin(g.end)) && hasRealKousu(r);
        if (isSubmitted(r) || same) skip.push(g.day); else use.push(g);
      }
      $$('.r', q('#tsm-days')).forEach(r => { if (!$$('input', r).some(i => i.value)) r.remove(); });
      use.forEach(g => addDay(g.day, g.start, g.end));
      if (!$$('.r', q('#tsm-days')).length) addDay();
      log(`読み取り: ${got.length}日分 → 入力対象 ${use.length}日（${use.map(g => g.day).join(',') || 'なし'}）` + (skip.length ? ` / 入力済み・申請済みで除外 ${skip.join(',')}` : ''));
      alert(`${use.length}日分を読み取りました。日付と時刻を確認してから「入力開始」を押してください。`);
    } catch (err) { alert('読み取りに失敗: ' + err.message); }
    finally { lab.firstChild.textContent = lab0; }
  };
  q('#tsm-sub').onclick = async () => {
    const { ok, warn } = submitTargets();
    if (!ok.length) { alert('日次申請できる日がありません' + (warn.length ? `\n（工数が未入力か出退勤と合わない日: ${warn.join(',')}）` : '')); return; }
    if (!confirm(`${shownMonthLabel()} の ${ok.join(',')}日 を日次申請します。` + (warn.length ? `\n\n工数が未入力か出退勤と合わないため除外: ${warn.join(',')}日` : '') + '\n\n申請後に直すには「申請取消」が必要です。よろしいですか？')) return;
    q('#tsm-sub').disabled = true; logEl.textContent = '';
    root.style.display = 'none'; hud.style.display = ''; progress.stop = false;
    log(`TS自動入力 v${VERSION} 日次申請`);
    let n = 0;
    for (let i = 0; i < ok.length; i++) {
      if (progress.stop) { log('停止しました（残りは未申請）'); break; }
      const day = ok[i];
      hud.querySelector('#tsm-h-t').textContent = `${day}日を日次申請中（${i + 1}/${ok.length}日）`;
      hud.querySelector('#tsm-h-steps').innerHTML = '';
      hud.querySelector('#tsm-h-bar').style.width = (i / ok.length * 100) + '%';
      try { if (await submitDay(day, log)) { n++; log(`  ${day}日 申請 ✓`); } else log(`  ⚠ ${day}日 申請状態を確認できません（勤務表で確認してください）`); }
      catch (err) { log(`  ${day}日 ERR ${err.message}`); log('中断しました'); break; }
    }
    log(`日次申請: ${n}/${ok.length} 日` + (warn.length ? ` / 除外 ${warn.join(',')}日` : ''));
    if (n) log('※ 続けて就業報告タブで「集計」→「申請」、その後「月次勤務確定」を手動で行ってください');
    hud.style.display = 'none'; root.style.display = ''; q('#tsm-sub').disabled = false; q('#tsm-p').scrollTop = 0;
  };
  q('#tsm-addsh').onclick = addSh;

  function fillCfg(c) {
    q('#c-job').value = c.jobMatch || '';
    q('#c-fav').innerHTML = FAV_KEYS.map(k => `<div class="r"><span style="width:9em">${k}</span><input data-k="${k}" class="w" style="width:6em" inputmode="numeric" value="${(c.favorites || {})[k] || ''}" placeholder="6桁"></div>`).join('');
    const lv = ['', 'S', 'A', 'B', 'C', 'D', 'Z'];
    q('#c-k').innerHTML = opts(lv, c.picklists.知識); q('#c-g').innerHTML = opts(lv, c.picklists.技能);
    q('#c-w').innerHTML = WORK_TYPES.map(w => `<option value="${w.id}"${w.id === c.workType ? ' selected' : ''}>${w.label} → ${w.basho}${w.biko ? '／備考「' + w.biko + '」' : ''}</option>`).join('');
    q('#c-car').checked = !!c.myCar;
    q('#c-n').value = c.gyomuNaiyo || '';
    q('#c-req').checked = c.dailyRequest !== false;
  }
  function readCfg() {
    const fav = {}; $$('[data-k]', root).forEach(i => { if (i.value.trim()) fav[i.dataset.k] = i.value.trim(); });
    return { jobMatch: q('#c-job').value.trim(), favorites: fav, picklists: { 知識: q('#c-k').value, 技能: q('#c-g').value }, kinmuBasho: wtype(q('#c-w').value).basho, workType: q('#c-w').value, myCar: q('#c-car').checked, gyomuNaiyo: q('#c-n').value.trim(), dailyRequest: q('#c-req').checked };
  }
  q('#tsm-save').onclick = () => {
    const c = readCfg(); const miss = [];
    if (!c.jobMatch) miss.push('主ジョブ'); FAV_KEYS.forEach(k => { if (!c.favorites[k]) miss.push(k); });
    if (!c.picklists.知識) miss.push('知識'); if (!c.picklists.技能) miss.push('技能');
    if (!c.gyomuNaiyo) miss.push('業務内容');
    if (miss.length) { alert('未入力: ' + miss.join('、')); return; }
    saveCfg(c); alert('保存しました'); tab(1);
  };
  q('#tsm-fetch').onclick = async () => {
    q('#tsm-fetch').disabled = true; root.style.display = 'none';
    try { const r = await fetchSettings(log); if (r) { fillCfg(Object.assign(readCfg(), r)); alert('取得しました。確認して「設定を保存」を押してください'); } else alert('工数入力済みの日が見つかりません'); }
    catch (e) { alert('取得失敗: ' + e.message); }
    root.style.display = ''; q('#tsm-fetch').disabled = false;
  };

  q('#tsm-go').onclick = async () => {
    const cfg = loadCfg();
    if (!cfg.jobMatch) { alert('先に「設定」を保存してください'); tab(2); fillCfg(cfg); return; }
    const ym = shownMonth();
    if (!ym) { alert('勤務表の月が読み取れません'); return; }
    const days = $$('.r', q('#tsm-days')).map(r => { const i = $$('input', r); return { date: `${ym}-${String(+i[0].value).padStart(2, '0')}`, start: normTime(i[1].value), end: normTime(i[2].value), workType: r.querySelector('select.wt').value, shanai: [] }; })
      .filter(d => +d.date.slice(8) >= 1 && toMin(d.start) != null && toMin(d.end) != null);
    if (!days.length) { alert('有効な行がありません'); return; }
    for (const r of $$('.r', q('#tsm-sh'))) {
      const i = $$('input', r); const dn = +i[0].value; const d = days.find(x => +x.date.slice(8) === dn);
      if (!dn) continue; if (!d) { alert(dn + '日の出退勤がありません'); return; }
      d.shanai.push({ job: r.querySelector('select').value, start: normTime(i[1].value), end: normTime(i[2].value) });
    }
    updMonth();
    if (!confirm(`${shownMonthLabel() || ym} の ${days.map(d => +d.date.slice(8)).join(',')}日 を入力します。\n入力済みの出退勤は上書きします。よろしいですか？`)) return;
    q('#tsm-go').disabled = true; logEl.textContent = '';
    root.style.display = 'none'; // 操作中は勤務表を表示し、上部に進行状況バー
    progress.stop = false; hud.style.display = '';
    log(`TS自動入力 v${VERSION}`);
    try { await processDays(days, cfg, log); } catch (e) { log('ERROR ' + e.message); }
    hud.style.display = 'none';
    root.style.display = ''; q('#tsm-go').disabled = false; updMonth(); q('#tsm-p').scrollTop = 0;
  };

  updMonth(); lockZoom(true);
  addDay();
  try { const last = localStorage.getItem(LOG_KEY); if (last) { logEl.textContent = '（前回のログ）\n' + last.replace(/^(（前回のログ）\n)+/, ''); logEl.dataset.prev = '1'; } } catch (e) {}
  if (!loadCfg().jobMatch) { tab(2); fillCfg(loadCfg()); }
  window.TSM = { processDays, fetchSettings, loadCfg, saveCfg, findRow, VERSION };
})();
