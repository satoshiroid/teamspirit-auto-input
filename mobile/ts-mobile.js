/*
 * TeamSpirit 勤怠・工数 自動入力（スマホ版）
 * 勤務表ページ（*.vf.force.com/apex/TimeAttendance）上で動作する。サーバー不要・端末内で完結。
 * 設定はこの端末のブラウザ(localStorage)にのみ保存。パスワード等の認証情報は扱わない。
 * 申請のうち「月次勤務確定」は行わない（日次の勤務時間変更申請のみ）。
 */
(function () {
  'use strict';
  const VERSION = '0.2.2';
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
  // 日次申請は「勤務時間入力」画面の「申請」ボタン（未申請バッジの帯の右側）。
  // 取り消しに手間がかかるため、日付と未申請の状態を確かめてから1回だけ押す
  const SUBMIT_LABELS = ['日次申請', '申請'];
  const isTimeDlg = m => txt(m).startsWith('勤務時間入力');
  async function openTimeDlg(day) {
    const row = findRow(day);
    if (!row) throw new Error('行が見つかりません');
    await waitSpinner();
    click(row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time button') || row.querySelector('.timesheet-pc-main-content-timesheet-daily-row__col-start-time'));
    if (!await waitFor(() => modal('勤務時間入力'), 8000)) throw new Error('勤務時間入力が開きません');
    await sleep(800); await waitSpinner();
    const dlg = modal('勤務時間入力');
    if (!dlg) throw new Error('勤務時間入力が閉じました');
    if (!new RegExp(`/0?${day}\\s*[(（]`).test(txt(dlg))) { const t = txt(dlg).slice(0, 40); await cleanup(); throw new Error(`開いた画面の日付が違います（${t}）`); }
    return dlg;
  }
  // 勤務表の行には不就労が出ないため、画面の休憩・不就労をすべて引いた時間で工数と照合する
  async function kousuOkByDialog(day) {
    const dlg = await openTimeDlg(day);
    const t = $$('input.commons-fields-att-time-field', dlg).map(i => toMin(i.value));
    await cleanup(); await sleep(500);
    if (t.length < 2 || t[0] == null || t[1] == null) return false;
    let work = t[1] - t[0];
    for (let i = 2; i + 1 < t.length; i += 2) if (t[i] != null && t[i + 1] != null) work -= t[i + 1] - t[i];
    const total = toMin(txt(findRow(day).querySelector('[data-testid="timesheet-pc__daily-summary-button__task-time"]')));
    return total != null && total === work;
  }
  // TeamSpiritのエラー表示（他の画面と作りが違うため、「エラー」の見出しとOKボタンの組で探す）
  function tsError() {
    for (const b of $$('button').filter(vis).filter(x => txt(x) === 'OK' && !x.closest('#tsm-root'))) {
      for (let e = b.parentElement, i = 0; e && e !== document.body && i < 8; e = e.parentElement, i++) {
        const t = txt(e);
        if (/^[×✕\s]*エラー/.test(t)) return { text: t.replace(/^[×✕\s]*エラー\s*/, '').replace(/\s*OK$/, '').slice(0, 160), ok: b };
      }
    }
    return null;
  }
  async function submitDay(day, log) {
    const dlg = await openTimeDlg(day);
    const abort = async msg => { await cleanup(); throw new Error(msg); };
    if (!txt(dlg).includes('未申請')) await abort('未申請の状態ではありません');
    const b = await waitFor(() => $$('button', dlg).filter(vis).find(x => !x.disabled && SUBMIT_LABELS.includes(txt(x))), 5000);
    if (!b) { log('    画面のボタン: ' + $$('button', dlg).filter(vis).map(txt).filter(Boolean).join(' / ')); await abort('申請ボタンが見つかりません'); }
    click(b); await sleep(1500);
    // 確認・コメント入力の画面が出たら進める。エラー表示は閉じずに中断できるよう内容を残す
    const failOnError = async () => {
      const er = tsError(); if (!er) return;
      click(er.ok); await sleep(600); await cleanup();
      const e = new Error(er.text); e.pending = er.text.includes('承認待ち'); throw e;
    };
    for (let i = 0; i < 3; i++) {
      await waitSpinner(); await failOnError();
      const c = $$('[class*="ModalDialog__Dialog"]').filter(vis).filter(m => !isTimeDlg(m)).pop();
      if (!c) break;
      const t = txt(c);
      if (/エラー|できません|失敗/.test(t)) await abort('TeamSpirit: ' + t.slice(0, 120));
      const go = $$('button', c).filter(vis).find(x => ['日次申請', '申請', 'OK', 'はい'].includes(txt(x)));
      if (!go) { log('    確認画面: ' + t.slice(0, 120)); break; }
      click(go); await sleep(1500);
    }
    await waitSpinner();
    const done = await waitFor(() => { if (tsError()) return true; const m = modal('勤務時間入力'); return isSubmitted(findRow(day)) || (m && !txt(m).includes('未申請') && /申請中|承認待ち|承認済み|申請取消|承認取消/.test(txt(m))); }, 6000);
    await failOnError();
    if (modal('勤務時間入力')) await cleanup();
    await sleep(800);
    return !!done;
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

  // ---------- 入力パネル（iOS風） ----------
  const scale = Math.max(1, window.innerWidth / (screen.width || window.innerWidth));
  const root = document.createElement('div');
  root.id = 'tsm-root';
  root.innerHTML = `
<style>
#tsm-root{position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.3);font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;font-size:${17 * scale}px;color:#000;-webkit-font-smoothing:antialiased;line-height:1.3}
#tsm-root *{box-sizing:border-box;font-family:inherit;font-size:inherit;margin:0}
#tsm-p{position:absolute;left:0;right:0;bottom:0;max-height:94%;overflow:auto;background:#f2f2f7;border-radius:.65em .65em 0 0;padding:0 1em 2em;-webkit-overflow-scrolling:touch}
#tsm-p .grab{width:2.2em;height:.3em;border-radius:.15em;background:#c7c7cc;margin:.45em auto .2em}
#tsm-p .nav{display:flex;align-items:center;justify-content:space-between;padding:.3em 0 .6em}
#tsm-p .nav b{font-weight:600}
#tsm-p .lnk{background:none;border:0;color:#007aff;padding:.3em 0}
#tsm-p .seg{display:flex;background:#e3e3e8;border-radius:.55em;padding:.12em;margin-bottom:1em}
#tsm-p .seg button{flex:1;border:0;background:none;border-radius:.45em;padding:.3em 0;font-size:.82em;font-weight:500;color:#000}
#tsm-p .seg button.on{background:#fff;box-shadow:0 .1em .3em rgba(0,0,0,.15)}
#tsm-p .hd{font-size:.76em;color:#6d6d72;text-transform:uppercase;margin:1.3em 1em .4em}
#tsm-p .grp{background:#fff;border-radius:.6em;overflow:hidden}
#tsm-p .row{display:flex;align-items:center;gap:.5em;min-height:2.6em;padding:0 1em;position:relative}
#tsm-p .row+.row:before{content:"";position:absolute;top:0;left:1em;right:0;border-top:1px solid #d1d1d6}
#tsm-p .row .lb{flex:1;white-space:nowrap}
#tsm-p .act{color:#007aff;cursor:pointer}
#tsm-p input,#tsm-p select{border:0;background:none;color:#000;padding:.4em 0;outline:none;-webkit-appearance:none;appearance:none}
#tsm-p .row input[type=text],#tsm-p .row .val{text-align:right;color:#8e8e93;flex:1;min-width:0}
#tsm-p select.val{direction:rtl}
#tsm-p input[type=time]{background:#eeeef0;border-radius:.4em;padding:.25em .3em;color:#000;text-align:center;width:4.3em;flex:none}
#tsm-p input[type=time]::-webkit-calendar-picker-indicator{display:none}
#tsm-p .row{gap:.4em}
#tsm-p select.wt{min-width:3.2em;font-size:.9em}
#tsm-p select.pill{background:#eeeef0;border-radius:.4em;padding:.25em .5em;text-align:center}
#tsm-p .del{border:0;background:#ff3b30;color:#fff;width:1.3em;height:1.3em;border-radius:50%;line-height:1.3em;padding:0;font-size:.8em;flex:none}
#tsm-p .big{display:block;width:100%;border:0;border-radius:.75em;padding:.8em;background:#007aff;color:#fff;font-weight:600;margin-top:1.4em}
#tsm-p .big.green{background:#34c759}
#tsm-p .big:disabled{opacity:.4}
#tsm-p .sw{position:relative;width:2.9em;height:1.75em;flex:none}
#tsm-p .sw input{position:absolute;opacity:0;inset:0;margin:0;z-index:1}
#tsm-p .sw span{position:absolute;inset:0;background:#e9e9eb;border-radius:1em;transition:.2s}
#tsm-p .sw span:after{content:"";position:absolute;width:1.5em;height:1.5em;left:.125em;top:.125em;background:#fff;border-radius:50%;box-shadow:0 .1em .25em rgba(0,0,0,.25);transition:.2s}
#tsm-p .sw input:checked+span{background:#34c759}
#tsm-p .sw input:checked+span:after{transform:translateX(1.15em)}
#tsm-p details{margin-top:.2em}
#tsm-p summary{list-style:none;color:#6d6d72;font-size:.8em;padding:.3em 1em}
#tsm-p summary::-webkit-details-marker{display:none}
#tsm-log{font-family:ui-monospace,Menlo,monospace;font-size:.68em!important;white-space:pre-wrap;color:#3a3a3c;background:#fff;border-radius:.6em;padding:.8em 1em;max-height:14em;overflow:auto}
#tsm-p .note{font-size:.76em;color:#6d6d72;margin:.45em 1em 0}
</style>
<div id="tsm-p">
  <div class="grab"></div>
  <div class="nav"><button class="lnk" id="tsm-x">閉じる</button><b>勤怠入力</b><span style="width:3em"></span></div>
  <div class="seg"><button id="tsm-t1">入力</button><button id="tsm-t3">月末</button><button id="tsm-t2">設定</button></div>
  <details id="tsm-ld"><summary id="tsm-ls"></summary><div id="tsm-log"></div></details>
  <div id="tsm-v1">
    <div class="hd" id="tsm-mon"></div>
    <div class="grp" id="tsm-days"></div>
    <div class="grp" style="margin-top:.8em">
      <div class="row act" id="tsm-add">＋ 日を追加</div>
      <label class="row act" id="tsm-ocr"><span id="tsm-ocr-t">写真から読み取る</span><input type="file" accept="image/*" id="tsm-ocr-f" style="display:none"></label>
    </div>
    <div class="hd">社内業務</div>
    <div class="grp" id="tsm-sh"></div>
    <div class="grp" style="margin-top:.8em"><div class="row act" id="tsm-addsh">＋ 社内業務を追加</div></div>
    <button class="big" id="tsm-go">入力する</button>
  </div>
  <div id="tsm-v3" style="display:none">
    <div class="hd">日次申請</div>
    <div class="grp">
      <div class="row"><span class="lb">申請できる日</span><span class="val" id="tsm-sub-ok"></span></div>
      <div class="row"><span class="lb">要確認</span><span class="val" id="tsm-sub-ng"></span></div>
    </div>
    <button class="big green" id="tsm-sub">まとめて日次申請</button>
    <div class="note">就業報告と月次勤務確定は TeamSpirit で行ってください。</div>
  </div>
  <div id="tsm-v2" style="display:none">
    <div class="grp" style="margin-top:.2em"><div class="row act" id="tsm-fetch">入力済みの日から読み込む</div></div>
    <div class="hd">主ジョブ</div>
    <div class="grp"><div class="row"><input type="text" id="c-job" style="text-align:left;color:#000" placeholder="12345678_受注伝票"></div></div>
    <div class="hd">コード</div>
    <div class="grp" id="c-fav"></div>
    <div class="hd">評価</div>
    <div class="grp">
      <div class="row"><span class="lb">知識</span><select class="val" id="c-k"></select></div>
      <div class="row"><span class="lb">技能</span><select class="val" id="c-g"></select></div>
    </div>
    <div class="hd">勤務</div>
    <div class="grp">
      <div class="row"><span class="lb">勤務形態</span><select class="val" id="c-w"></select></div>
      <div class="row"><span class="lb">業務内容</span><input type="text" id="c-n"></div>
      <div class="row"><span class="lb">マイカー通勤</span><label class="sw"><input type="checkbox" id="c-car"><span></span></label></div>
      <div class="row"><span class="lb">勤務時間変更申請</span><label class="sw"><input type="checkbox" id="c-req"><span></span></label></div>
    </div>
    <button class="big" id="tsm-save">保存</button>
    <div class="note" style="text-align:center">v${VERSION}</div>
  </div>
</div>`;
  document.body.appendChild(root);
  const q = s => root.querySelector(s);
  // 実行中の進行状況（画面上部の小さなカード。勤務表の動きを隠さない）
  const hud = document.createElement('div');
  hud.id = 'tsm-hud';
  hud.style.cssText = `position:fixed;left:${10 * scale}px;right:${10 * scale}px;top:${10 * scale}px;z-index:2147483647;display:none;` +
    `background:rgba(255,255,255,.88);-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px);color:#000;border-radius:${16 * scale}px;padding:${12 * scale}px ${14 * scale}px;` +
    `font:${15 * scale}px -apple-system,"Hiragino Sans",sans-serif;box-shadow:0 ${6 * scale}px ${24 * scale}px rgba(0,0,0,.18)`;
  hud.innerHTML = `<div style="display:flex;align-items:center;gap:.6em"><b id="tsm-h-t" style="flex:1;font-weight:600">入力中</b>` +
    `<button id="tsm-h-stop" style="font:inherit;border:0;background:none;color:#ff3b30;padding:0">停止</button></div>` +
    `<div id="tsm-h-steps" style="display:flex;gap:.8em;margin:.5em 0;font-size:.8em;color:#8e8e93"></div>` +
    `<div style="height:.25em;background:#e5e5ea;border-radius:.2em;overflow:hidden"><div id="tsm-h-bar" style="height:100%;width:0;background:#007aff;transition:width .3s"></div></div>` +
    `<div id="tsm-h-msg" style="margin-top:.4em;font-size:.78em;color:#8e8e93;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>`;
  document.body.appendChild(hud);
  const STEPS = ['申請', '出退勤', '行入力', '工数'];
  const STEP_LABEL = { 申請: '申請', 出退勤: '出退勤', 工数: '工数', 行入力: '勤務場所' };
  let stepState = {}, hudDays = [1, 1];
  function drawSteps() {
    hud.querySelector('#tsm-h-steps').innerHTML = STEPS.map(k => {
      const st = stepState[k] || '';
      const c = st === 'run' ? '#007aff' : st === 'done' ? '#34c759' : st === 'err' ? '#ff3b30' : '#c7c7cc';
      const mark = st === 'done' ? '✓' : st === 'err' ? '!' : '●';
      return `<span style="color:${st ? c : '#8e8e93'}"><span style="color:${c}">${mark}</span> ${STEP_LABEL[k]}</span>`;
    }).join('');
    const done = STEPS.filter(k => stepState[k] === 'done' || stepState[k] === 'err').length;
    hud.querySelector('#tsm-h-bar').style.width = ((hudDays[0] - 1) + done / STEPS.length) / hudDays[1] * 100 + '%';
  }
  progress.day = (day, i, n) => { stepState = {}; hudDays = [i, n]; hud.querySelector('#tsm-h-t').textContent = `${day}日を入力中` + (n > 1 ? `  ${i}/${n}` : ''); drawSteps(); };
  progress.step = (name, st) => { stepState[name] = st; drawSteps(); };
  hud.querySelector('#tsm-h-stop').onclick = () => { progress.stop = true; hud.querySelector('#tsm-h-t').textContent = 'この日の処理後に停止します'; };

  // ログ（折りたたみ。見出しに要約）
  const logEl = q('#tsm-log'), logSum = q('#tsm-ls');
  const LOG_KEY = 'tsm.lastlog';
  const summarize = t => { const l = String(t).trim().split('\n').reverse().find(x => /^(完了|日次申請|読み取り|停止|中断|ERROR)/.test(x)) || ''; return l ? l + '  ›' : '前回の記録  ›'; };
  const log = m => {
    if (logEl.dataset.prev) { logEl.textContent = ''; delete logEl.dataset.prev; }
    logEl.textContent += m + '\n'; logEl.scrollTop = logEl.scrollHeight; console.log('[TSM] ' + m);
    logSum.textContent = summarize(logEl.textContent);
    const hm = hud.querySelector('#tsm-h-msg'); if (hm) hm.textContent = m.trim();
    try { localStorage.setItem(LOG_KEY, logEl.textContent.slice(-8000)); } catch (e) {}
  };
  const opts = (arr, v) => arr.map(o => `<option${o === v ? ' selected' : ''}>${o}</option>`).join('');

  function tab(n) { [1, 2, 3].forEach(k => { q('#tsm-v' + k).style.display = n === k ? '' : 'none'; q('#tsm-t' + k).className = n === k ? 'on' : ''; }); if (n === 3) updSubmit(); }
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
  const updMonth = () => { q('#tsm-mon').textContent = shownMonthLabel() || '勤務表の月を表示してください'; };
  const showPanel = () => { root.style.display = ''; updMonth(); lockZoom(true); };
  const hidePanel = () => { root.style.display = 'none'; lockZoom(false); };
  q('#tsm-x').onclick = hidePanel;
  root.addEventListener('click', e => { if (e.target === root) hidePanel(); });
  window.__TSM_SHOW = showPanel;

  // 日付の既定値：表示中の月が今月なら今日。時刻は前回入力した値
  const LAST_KEY = 'tsm.lasttimes';
  const lastTimes = () => { try { return JSON.parse(localStorage.getItem(LAST_KEY) || '{}'); } catch (e) { return {}; } };
  const daysInMonth = () => { const ym = shownMonth(); if (!ym) return 31; const [y, m] = ym.split('-').map(Number); return new Date(y, m, 0).getDate(); };
  function defaultDay() {
    const now = new Date(), ym = shownMonth();
    const used = $$('.dd', q('#tsm-days')).map(s => +s.value);
    let d = ym === `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}` ? now.getDate() : 1;
    while (used.includes(d) && d < daysInMonth()) d++;
    return d;
  }
  const dayOpts = sel => Array.from({ length: daysInMonth() }, (_, i) => `<option value="${i + 1}"${i + 1 === +sel ? ' selected' : ''}>${i + 1}日</option>`).join('');
  function addDay(day, s, e) {
    const lt = lastTimes();
    day = day || defaultDay(); s = s || lt.s || '08:30'; e = e || lt.e || '17:30';
    const r = document.createElement('div'); r.className = 'row';
    const wt = loadCfg().workType;
    r.innerHTML = `<button class="del">−</button><select class="dd pill">${dayOpts(day)}</select>` +
      `<input type="time" class="s1" value="${normTime(s)}"><span style="color:#8e8e93">–</span><input type="time" class="e1" value="${normTime(e)}">` +
      `<select class="wt val" style="flex:1">${WORK_TYPES.map(w => `<option value="${w.id}"${w.id === wt ? ' selected' : ''}>${w.short}</option>`).join('')}</select>`;
    r.querySelector('.del').onclick = () => r.remove();
    q('#tsm-days').appendChild(r);
  }
  function addSh() {
    const first = q('#tsm-days .dd');
    const r = document.createElement('div'); r.className = 'row'; r.style.flexWrap = 'wrap'; r.style.padding = '.4em 1em';
    r.innerHTML = `<button class="del">−</button><select class="dd pill">${dayOpts(first ? first.value : defaultDay())}</select>` +
      `<select class="job val" style="flex:1">${SHANAI_JOBS.map(j => `<option value="${j.match}">${j.label}</option>`).join('')}</select>` +
      `<span style="flex-basis:100%;height:0"></span><span style="width:1.8em"></span><input type="time" class="s1" value="18:00"><span style="color:#8e8e93">–</span><input type="time" class="e1" value="19:00">`;
    r.querySelector('.del').onclick = () => r.remove();
    q('#tsm-sh').appendChild(r);
  }
  q('#tsm-add').onclick = () => addDay();
  q('#tsm-addsh').onclick = addSh;

  q('#tsm-ocr-f').onchange = async e => {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (!f) return;
    const t = q('#tsm-ocr-t'), t0 = t.textContent;
    t.textContent = '読み取り中…';
    try {
      const got = await ocrFile(f, m => { const p = /(\d+)%/.exec(m); t.textContent = '読み取り中…' + (p ? ` ${p[1]}%` : ''); });
      if (!got.length) { alert('読み取れませんでした'); return; }
      const skip = [], use = [];
      for (const g of got) {
        const r = findRow(g.day);
        if (!r) continue;
        const same = toMin(cellTime(r, 'start')) === toMin(g.start) && [0, 5].includes(toMin(cellTime(r, 'end')) - toMin(g.end)) && hasRealKousu(r);
        if (isSubmitted(r) || same) skip.push(g.day); else use.push(g);
      }
      q('#tsm-days').innerHTML = '';
      use.forEach(g => addDay(g.day, g.start, g.end));
      if (!use.length) addDay();
      log(`読み取り: ${use.length}日（${use.map(g => g.day).join(',') || 'なし'}）` + (skip.length ? ` / 入力済み ${skip.join(',')}` : ''));
      if (!use.length) alert('未入力の日はありませんでした');
    } catch (err) { alert('読み取りに失敗しました\n' + err.message); }
    finally { t.textContent = t0; }
  };

  function updSubmit() {
    const { ok, warn } = submitTargets();
    q('#tsm-sub-ok').textContent = ok.length ? ok.join(', ') : 'なし';
    q('#tsm-sub-ng').textContent = warn.length ? warn.join(', ') : 'なし';
    q('#tsm-sub').disabled = !ok.length && !warn.length;
  }
  q('#tsm-sub').onclick = async () => {
    const { ok, warn } = submitTargets();
    const recheck = warn.filter(d => hasRealKousu(findRow(d)));
    if (recheck.length) {
      const b = q('#tsm-sub'), label = b.textContent;
      b.disabled = true; b.textContent = '確認中…'; root.style.display = 'none';
      for (const d of recheck) {
        try { if (await kousuOkByDialog(d)) { warn.splice(warn.indexOf(d), 1); ok.push(d); } } catch (e) { await cleanup(); }
      }
      ok.sort((x, y) => x - y);
      b.disabled = false; b.textContent = label; root.style.display = '';
    }
    if (!ok.length) { alert('申請できる日がありません'); return; }
    if (!confirm(`${ok.length}日分を日次申請します（${ok.join(', ')}日）${warn.length ? `\n要確認のため除外: ${warn.join(', ')}日` : ''}\n申請後の修正には申請取消が必要です`)) return;
    q('#tsm-sub').disabled = true; logEl.textContent = '';
    root.style.display = 'none'; hud.style.display = ''; progress.stop = false;
    log(`TS自動入力 v${VERSION} 日次申請`);
    let n = 0; const wait = [];
    for (let i = 0; i < ok.length; i++) {
      if (progress.stop) { log('停止しました（残りは未申請）'); break; }
      const day = ok[i];
      hud.querySelector('#tsm-h-t').textContent = `${day}日を申請中  ${i + 1}/${ok.length}`;
      hud.querySelector('#tsm-h-steps').innerHTML = '';
      hud.querySelector('#tsm-h-bar').style.width = (i / ok.length * 100) + '%';
      try { if (await submitDay(day, log)) { n++; log(`  ${day}日 申請 ✓`); } else { log(`  ⚠ ${day}日 申請状態を確認できません（勤務表で確認してください）`); log('中断しました'); break; } }
      catch (err) {
        // 勤務時間変更などが承認待ちの日は、申請されていないことが確実なので飛ばして次へ
        if (err.pending) { wait.push(day); log(`  ${day}日 承認待ちの申請があるため見送り`); continue; }
        log(`  ${day}日 ERR ${err.message}`); log('中断しました'); break;
      }
    }
    if (wait.length) log(`${wait.join(', ')}日は、勤務時間変更などが承認された後にもう一度実行してください`);
    log(`日次申請: ${n}/${ok.length} 日` + (wait.length ? ` / 承認待ち ${wait.join(',')}日` : '') + (warn.length ? ` / 要確認 ${warn.join(',')}日` : ''));
    hud.style.display = 'none'; root.style.display = ''; q('#tsm-ld').open = true; updSubmit(); q('#tsm-p').scrollTop = 0;
  };

  function fillCfg(c) {
    q('#c-job').value = c.jobMatch || '';
    q('#c-fav').innerHTML = FAV_KEYS.map(k => `<div class="row"><span class="lb">${k.replace('業務種別_', '')}</span><input type="text" data-k="${k}" inputmode="numeric" value="${(c.favorites || {})[k] || ''}" placeholder="6桁"></div>`).join('');
    const lv = ['', 'S', 'A', 'B', 'C', 'D', 'Z'];
    q('#c-k').innerHTML = opts(lv, c.picklists.知識); q('#c-g').innerHTML = opts(lv, c.picklists.技能);
    q('#c-w').innerHTML = WORK_TYPES.map(w => `<option value="${w.id}"${w.id === c.workType ? ' selected' : ''}>${w.label}</option>`).join('');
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
    if (!c.jobMatch) miss.push('主ジョブ'); FAV_KEYS.forEach(k => { if (!c.favorites[k]) miss.push(k.replace('業務種別_', '')); });
    if (!c.picklists.知識) miss.push('知識'); if (!c.picklists.技能) miss.push('技能');
    if (!c.gyomuNaiyo) miss.push('業務内容');
    if (miss.length) { alert('未入力の項目があります\n' + miss.join('、')); return; }
    saveCfg(c); $$('.wt', q('#tsm-days')).forEach(s => { s.value = c.workType; }); tab(1);
  };
  q('#tsm-fetch').onclick = async () => {
    root.style.display = 'none';
    try { const r = await fetchSettings(log); if (r) fillCfg(Object.assign(readCfg(), r)); else alert('工数が入力済みの日がありません'); }
    catch (e) { alert('読み込みに失敗しました\n' + e.message); }
    root.style.display = '';
  };

  q('#tsm-go').onclick = async () => {
    const cfg = loadCfg();
    if (!cfg.jobMatch) { fillCfg(cfg); tab(2); return; }
    const ym = shownMonth();
    if (!ym) { alert('勤務表の月を表示してください'); return; }
    const rowDate = r => `${ym}-${String(+r.querySelector('.dd').value).padStart(2, '0')}`;
    const days = $$('.row', q('#tsm-days')).map(r => ({ date: rowDate(r), start: normTime(r.querySelector('.s1').value), end: normTime(r.querySelector('.e1').value), workType: r.querySelector('.wt').value, shanai: [] }))
      .filter(d => toMin(d.start) != null && toMin(d.end) != null);
    if (!days.length) { alert('日を追加してください'); return; }
    if (new Set(days.map(d => d.date)).size !== days.length) { alert('同じ日が2回あります'); return; }
    for (const r of $$('.row', q('#tsm-sh'))) {
      const dn = +r.querySelector('.dd').value; const d = days.find(x => +x.date.slice(8) === dn);
      if (!d) { alert(`${dn}日の出退勤がありません`); return; }
      d.shanai.push({ job: r.querySelector('.job').value, start: normTime(r.querySelector('.s1').value), end: normTime(r.querySelector('.e1').value) });
    }
    updMonth();
    if (!confirm(`${days.map(d => +d.date.slice(8)).join(', ')}日を入力します\n入力済みの出退勤は上書きされます`)) return;
    try { const l = days[days.length - 1]; localStorage.setItem(LAST_KEY, JSON.stringify({ s: l.start, e: l.end })); } catch (e) {}
    q('#tsm-go').disabled = true; logEl.textContent = '';
    root.style.display = 'none';
    progress.stop = false; hud.style.display = '';
    log(`TS自動入力 v${VERSION}`);
    try { await processDays(days, cfg, log); } catch (e) { log('ERROR ' + e.message); }
    hud.style.display = 'none';
    root.style.display = ''; q('#tsm-go').disabled = false; updMonth(); q('#tsm-ld').open = true; q('#tsm-p').scrollTop = 0;
  };

  updMonth(); lockZoom(true);
  addDay();
  try { const last = localStorage.getItem(LOG_KEY); if (last) { logEl.textContent = last.replace(/^(（前回のログ）\n)+/, ''); logEl.dataset.prev = '1'; logSum.textContent = summarize(last); } else q('#tsm-ld').style.display = 'none'; } catch (e) {}
  // ログが出たら折りたたみ欄を表示
  new MutationObserver(() => { q('#tsm-ld').style.display = ''; }).observe(logEl, { childList: true, characterData: true, subtree: true });
  tab(1);
  if (!loadCfg().jobMatch) { tab(2); fillCfg(loadCfg()); }
  window.TSM = { processDays, fetchSettings, loadCfg, saveCfg, findRow, VERSION };
})();
