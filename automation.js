// TeamSpirit 自動入力コアモジュール（Electronから利用）
const { chromium } = require('playwright');
const path = require('path');

const URL = 'https://meitecgroup.lightning.force.com/lightning/n/tex__TimeAttendance';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function normTime(s) {
  s = String(s || '').trim().replace('：', ':');
  if (/^\d{1,2}:\d{2}$/.test(s)) { const [h, m] = s.split(':'); return String(+h).padStart(2, '0') + ':' + m; }
  const d = s.replace(/\D/g, '');
  if (d.length === 3) return '0' + d[0] + ':' + d.slice(1);
  if (d.length === 4) return d.slice(0, 2) + ':' + d.slice(2);
  return s;
}
function toMin(t) { const m = /^(\d{1,2}):(\d{2})$/.exec(normTime(t)); return m ? (+m[1]) * 60 + (+m[2]) : null; }
function computeWork(start, end, brk) {
  const s = toMin(start), e0 = toMin(end);
  if (s == null || e0 == null) return '';
  let e = e0; if (e < s) e += 24 * 60;
  // 休憩は「勤務時間と休憩枠(既定12:00-13:00)の重なり分」だけ控除する。
  // TeamSpiritの実労働時間と一致（半日勤務で休憩枠に一部しか掛からない場合も正しく算出）。
  let bs = 12 * 60, be = 13 * 60;
  if (brk) { const a = toMin(brk.start), b = toMin(brk.end); if (a != null && b != null) { bs = a; be = b; } }
  const overlap = Math.max(0, Math.min(e, be) - Math.max(s, bs));
  const work = Math.max(0, (e - s) - overlap);
  return String(Math.floor(work / 60)).padStart(2, '0') + ':' + String(work % 60).padStart(2, '0');
}

// ブラウザを起動する。Edge優先→Chromeにフォールバック（どちらもChromium系でPlaywrightが操作可能）。
// Windowsには Edge が標準搭載なので、配布先で別途インストール不要。
// プロファイルはブラウザごとに分ける（Chromeで暗号化したCookieはEdgeで復号できない等を避ける）。
async function launchBrowser(userDataRoot, opts = {}) {
  const channels = (opts.channels && opts.channels.length) ? opts.channels : ['msedge', 'chrome'];
  const labels = { msedge: 'Microsoft Edge', chrome: 'Google Chrome' };
  const tried = [];
  let lastErr;
  for (const channel of channels) {
    try {
      const profileDir = path.join(userDataRoot, channel + '-profile');
      const context = await chromium.launchPersistentContext(profileDir, {
        headless: false,
        channel,
        viewport: null,
        args: ['--start-maximized'],
      });
      const page = context.pages()[0] || (await context.newPage());
      await page.goto(URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
      return { context, page, channel, browserName: labels[channel] || channel };
    } catch (e) {
      tried.push(labels[channel] || channel);
      lastErr = e;
    }
  }
  throw new Error(`ブラウザを起動できませんでした（試行: ${tried.join(' → ')}）。Microsoft Edge または Google Chrome が必要です。 ${lastErr && lastErr.message ? '詳細: ' + lastErr.message : ''}`);
}

async function isLoggedIn(page) {
  const url = page.url();
  const title = await page.title().catch(() => '');
  const onLogin = /login|auth/i.test(url) || /ログイン/.test(title);
  const hasFrame = page.frames().some(f => /vf|visual/i.test(f.name() + f.url()));
  return !onLogin && hasFrame;
}

async function getFrame(page) {
  for (let i = 0; i < 20; i++) {
    for (const f of page.frames()) {
      try { if (await f.locator('tr.timesheet-pc-main-content-timesheet-daily-row').count() > 0) return f; } catch (e) {}
    }
    await sleep(1000);
  }
  throw new Error('勤務表が見つかりません（ログイン状態を確認してください）');
}

async function findRow(frame, dayNum) {
  const rows = await frame.locator('tr.timesheet-pc-main-content-timesheet-daily-row').all();
  for (const r of rows) {
    const em = await r.locator('.timesheet-pc-main-content-timesheet-daily-row__col-date em').textContent().catch(() => null);
    if (em && em.trim() === String(dayNum)) return r;
  }
  return null;
}

async function cleanupAll(frame, page) {
  for (let k = 0; k < 5; k++) {
    let acted = false;
    for (const t of ['キャンセル', '閉じる']) {
      const b = frame.locator(`button:has-text("${t}")`);
      const c = await b.count();
      for (let i = 0; i < c; i++) {
        if (await b.nth(i).isVisible().catch(() => false)) { await b.nth(i).click({ timeout: 1500 }).catch(() => {}); acted = true; await sleep(350); }
      }
    }
    await page.keyboard.press('Escape').catch(() => {});
    if (!acted) break;
    await sleep(350);
  }
}

async function cancelHierModal(frame) {
  const c = frame.locator('[class*="ExtendedItemHierarchyDialog"] button:has-text("キャンセル")');
  if (await c.count()) await c.last().click({ timeout: 2000 }).catch(() => {});
  await sleep(600);
}

async function hierTitle(frame) {
  return await frame.evaluate(() => {
    const els = [...document.querySelectorAll('*')];
    const t = els.find(e => e.children.length === 0 && /選択$/.test((e.textContent || '').trim()) && (e.textContent || '').trim().length <= 16);
    return t ? t.textContent.trim() : '';
  }).catch(() => '');
}

// 休憩種別ドロップダウンを指定の種別（不就労 等）にする
async function setBreakType(dlg, frame, ddIndex, typeText) {
  const dds = dlg.locator('[class*="DropdownButton__Button"]');
  if (await dds.count() <= ddIndex) return;
  await dds.nth(ddIndex).click({ timeout: 3000 }).catch(() => {});
  await sleep(700);
  let opt = frame.locator('[class*="Option"], [role="option"], li').filter({ hasText: new RegExp('^' + typeText + '$') });
  if (!(await opt.count())) opt = frame.getByText(typeText, { exact: true });
  await opt.last().click({ timeout: 3000 }).catch(() => {});
  await sleep(500);
}

// 勤務時間変更申請（＋ボタン→メニュー「勤務時間変更」→新規申請→申請）。申請済みならスキップ。
// 勤務パターンはフォームの既定値（例: 6517_SFLEX）をそのまま使う。
async function doRequest(frame, page, row, log) {
  const btn = row.locator('button[class*="timesheet-request-button"]').first();
  if (!(await btn.count())) { log('  申請: ＋ボタンが見つかりません（スキップ）'); return; }
  await btn.evaluate(el => el.click());
  // メニュー表示をポーリング（初回は描画が遅いことがある）
  let menuItem = null;
  for (let i = 0; i < 8; i++) {
    await sleep(900);
    const mi = frame.locator('[class*="daily-att-request-dialog-menu__item"]', { hasText: '勤務時間変更' });
    if (await mi.count()) { menuItem = mi; break; }
    if (i === 3) await btn.evaluate(el => el.click()).catch(() => {}); // 1回だけ再クリック
  }
  if (!menuItem) {
    await page.keyboard.press('Escape').catch(() => {});
    log('  申請: メニューが開けません（スキップ）');
    return;
  }
  await menuItem.first().evaluate(el => el.click());
  await sleep(2500);
  const dlg = frame.locator('[class*="daily-att-request-dialog"]').first();
  await dlg.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  const txt = await dlg.innerText().catch(() => '');
  if (/申請済み/.test(txt)) {
    log('  勤務時間変更: 申請済み（保持）');
    await dlg.locator('button:has-text("キャンセル")').last().click({ timeout: 3000 }).catch(() => {});
    await sleep(800);
    return;
  }
  // 新規申請 → 左リストの「勤務時間変更」を選択してフォームを表示
  await dlg.locator('button', { hasText: '勤務時間変更' }).first().evaluate(el => el.click()).catch(() => {});
  await sleep(2000);
  const patVal = await dlg.locator('input[class*="FormForPattern"]').first().inputValue().catch(() => '');
  // 申請ボタン（text完全一致で「新規申請」等を除外）
  await dlg.locator('button:text-is("申請")').last().click({ timeout: 6000 });
  await sleep(2000);
  // 確認ポップアップが出た場合は OK/はい
  for (const t of ['OK', 'はい']) {
    const c = frame.locator(`button:text-is("${t}")`);
    if (await c.count()) {
      const v = c.last();
      if (await v.isVisible().catch(() => false)) { await v.click({ timeout: 2000 }).catch(() => {}); await sleep(1000); }
    }
  }
  await sleep(1000);
  log(`  勤務時間変更を申請（パターン=${patVal || '既定'}）`);
  // 開いたままのダイアログがあれば閉じる（キャンセル/閉じるのみ。「取消し」は押さない）
  if (await frame.locator('[class*="daily-att-request-dialog"]').count()) {
    await frame.locator('[class*="daily-att-request-dialog"] button:has-text("キャンセル")').last().click({ timeout: 2000 }).catch(() => {});
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(600);
  }
}

// 社内業務を「業務後(postwork)」と「業務中(midday)」に分ける。
//  postwork = 開始が客先退勤以降 → 労懇/代連/移動。退勤を延長し不就労(移動)を挟む。工数は客先に上乗せ。
//  midday   = 開始が客先退勤より前 → 個人面談など。退勤は変えず、客先工数から面談分を差し引く。
function splitSocials(day) {
  const clientEndMin = toMin(normTime(day.end));
  const all = (Array.isArray(day.shanai) ? [...day.shanai] : [])
    .filter(s => s && s.job && s.start && s.end)
    .sort((a, b) => toMin(a.start) - toMin(b.start));
  const isPost = s => clientEndMin != null && toMin(s.start) != null && toMin(s.start) >= clientEndMin;
  return { all, postwork: all.filter(isPost), midday: all.filter(s => !isPost(s)) };
}
// みなし時間（勤務報告または旅費交通費精算を行う業務）: 最後の業務終了の直後に day.__minashi 分を計上する。
function fmtHM(m) { m = ((m % 1440) + 1440) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); }
function minashiRange(day) {
  const { postwork } = splitSocials(day);
  const lastEnd = postwork.length ? normTime(postwork[postwork.length - 1].end) : normTime(day.end);
  const mm = Number(day.__minashi) || 0;
  const le = toMin(lastEnd);
  return { lastEnd, minEnd: (mm > 0 && le != null) ? fmtHM(le + mm) : null };
}
const MINASHI_JOB = '勤務報告または旅費交通費精算';

function durMin(s) { const a = toMin(s.start), b = toMin(s.end); return (a != null && b != null) ? Math.max(0, b - a) : 0; }

// 勤務時間入力ダイアログに「不就労」休憩を1つ追加する。既に同じ時間帯があればスキップ。
async function addFusyuroBreak(dlg, frame, bStart, bEnd, log, label) {
  bStart = normTime(bStart); bEnd = normTime(bEnd);
  if (toMin(bStart) == null || toMin(bEnd) == null || toMin(bEnd) <= toMin(bStart)) return;
  // 既存の休憩に同じ開始-終了があれば重複追加しない
  const existing = await dlg.locator('input.commons-fields-att-time-field').evaluateAll(els => els.map(e => e.value)).catch(() => []);
  for (let i = 2; i + 1 < existing.length; i += 2) {
    if (existing[i] === bStart && existing[i + 1] === bEnd) { log(`    ${label || '不就労'} ${bStart}-${bEnd} は既に入力済み（スキップ）`); return; }
  }
  const before = existing.length;
  const plusBtn = dlg.locator('[class*="RestTime__IconButton"]:has(img[src*="AAB4A"])').last();
  if (await plusBtn.count()) await plusBtn.click({ timeout: 4000 }).catch(() => {});
  await sleep(800);
  const times = dlg.locator('input.commons-fields-att-time-field');
  const tn = await times.count();
  if (tn >= before + 2) {
    await times.nth(tn - 2).click().catch(() => {}); await times.nth(tn - 2).fill(bStart).catch(() => {}); await times.nth(tn - 2).press('Tab').catch(() => {}); await sleep(400);
    await times.nth(tn - 1).click().catch(() => {}); await times.nth(tn - 1).fill(bEnd).catch(() => {}); await times.nth(tn - 1).press('Tab').catch(() => {}); await sleep(400);
    const dn = await dlg.locator('[class*="DropdownButton__Button"]').count();
    await setBreakType(dlg, frame, dn - 1, '不就労');
    log(`    ${label || '不就労'} ${bStart}-${bEnd} 追加`);
  } else {
    log(`    ⚠ ${label || '不就労'} ${bStart}-${bEnd} の追加に失敗（手動で入れてください）`);
  }
}

// 工数が実際に入っているか。TeamSpiritが退勤保存時に勤務報告(みなし)5分を自動で付けるため、
// 工数表示が5分以下＝みなし分のみの日は「未入力」とみなす。
async function hasRealKousu(row) {
  const el = row.locator('[data-testid="timesheet-pc__daily-summary-button__task-time"]');
  if (!(await el.count())) return false;
  const t = (await el.first().innerText().catch(() => '')).trim();
  const m = /(\d{1,3}):(\d{2})/.exec(t);
  if (!m) return true;
  return (+m[1]) * 60 + (+m[2]) > 5;
}

// 工数(デイリーサマリー)を開く。読込スピナーや固定ヘッダーにクリックが遮られるため、
// スピナー消失を待ってからJSクリックする。
async function waitSpinner(frame, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const n = await frame.locator('.commons-spinner').evaluateAll(els => els.filter(e => e.offsetParent !== null).length).catch(() => 0);
    if (!n) return;
    await sleep(400);
  }
}
async function openSummary(frame, row) {
  await waitSpinner(frame);
  await row.locator('[data-testid="timesheet-pc__daily-summary-button"]').first().evaluate(el => el.click());
}

async function doAttendance(frame, row, day, log) {
  // 既入力の保持: 出勤・退勤とも時刻が入っていれば触らない
  const stCell = (await row.locator('.timesheet-pc-main-content-timesheet-daily-row__col-start-time').innerText().catch(() => '')).trim();
  const enCell = (await row.locator('.timesheet-pc-main-content-timesheet-daily-row__col-end-time').innerText().catch(() => '')).trim();
  if (/\d{1,2}:\d{2}/.test(stCell) && /\d{1,2}:\d{2}/.test(enCell)) {
    log(`  出退勤は入力済み（保持: ${stCell}-${enCell}）`);
    if (Array.isArray(day.shanai) && day.shanai.length) log('    ⚠ 社内業務指定がありますが退勤・不就労は変更しません（必要なら手動調整）');
    return;
  }
  await row.locator('.timesheet-pc-main-content-timesheet-daily-row__col-start-time').click({ timeout: 6000 });
  const dlg = frame.locator('[class*="ModalDialog__Dialog"]').filter({ hasText: '勤務時間入力' }).last();
  await dlg.waitFor({ state: 'visible', timeout: 8000 });
  const st = normTime(day.start);
  const clientEnd = normTime(day.end); // 客先退勤（OCR値）
  // 業務後の社内業務(postwork)だけが退勤・不就労に影響する。業務中(個人面談等)は退勤を変えない。
  const { postwork } = splitSocials(day);
  // 退勤 = 最後の業務終了（業務後の社内業務があればその終了）＋ みなし時間（勤務報告。既定5分）
  const { lastEnd, minEnd } = minashiRange(day);
  const en = minEnd || lastEnd;
  // 出勤→Tab、退勤→Tab（最後の欄が未確定で保存される問題を防ぐ）
  let times = dlg.locator('input.commons-fields-att-time-field');
  await times.nth(0).click({ timeout: 5000 });
  await times.nth(0).fill(st);
  await times.nth(0).press('Tab');
  await sleep(400);
  times = dlg.locator('input.commons-fields-att-time-field');
  await times.nth(1).click({ timeout: 5000 });
  await times.nth(1).fill(en);
  await times.nth(1).press('Tab');
  await sleep(500);
  const v1 = await dlg.locator('input.commons-fields-att-time-field').nth(1).inputValue().catch(() => '');
  if (!/\d/.test(v1)) {
    await dlg.locator('input.commons-fields-att-time-field').nth(1).fill(en).catch(() => {});
    await dlg.locator('input.commons-fields-att-time-field').nth(1).press('Tab').catch(() => {});
    await sleep(400);
  }
  // 業務後の社内業務あり → 客先退勤〜社内開始(移動)を「不就労」で追加。
  // 業務中(個人面談等)は退勤も不就労も変えず、工数側で「客先から差し引き＋個人面談ジョブに計上」する。
  if (postwork.length) {
    await sleep(800); // 自動の昼休憩が入るのを待つ
    await addFusyuroBreak(dlg, frame, clientEnd, normTime(postwork[0].start), log, '移動(不就労)');
  }
  await dlg.locator('button:text-is("保存")').click({ timeout: 6000 });
  await sleep(2500);
  log(`  出退勤 ${st}-${en} 保存${postwork.length ? '（業務後の社内業務あり）' : ''}`);
}

async function pickFavorite(frame, key, code, log) {
  await frame.locator('button:has-text("お気に入りから検索")').last().click({ timeout: 4000 }).catch(() => {});
  await sleep(900);
  const search = frame.locator('input[placeholder*="Enter"]');
  if (await search.count()) { await search.last().fill(code).catch(() => {}); await search.last().press('Enter').catch(() => {}); await sleep(1000); }
  let result = frame.locator('[class*="ResultBody"]').getByText(code, { exact: false }).first();
  if (!(await result.count())) result = frame.getByText(code, { exact: false }).last();
  await result.click({ timeout: 5000 });
  await sleep(400);
  await frame.locator('[class*="ExtendedItemHierarchyDialog__Ok"]').last().click({ timeout: 5000 });
  await sleep(1000);
  log(`    ${key}=${code}`);
}

// 主ジョブが工数一覧に無い場合「ジョブを追加」で追加する。月替わりで受注伝票（ジョブ番号）が
// 変わった場合は、カテゴリ内の唯一の候補を自動選択して使う（実際に使ったジョブ名を返す）。
async function ensureJobRow(frame, jobMatch, log) {
  const row = frame.locator('[class*="TaskRowWrapper"]', { hasText: jobMatch }).first();
  try { await row.waitFor({ state: 'visible', timeout: 8000 }); return jobMatch; } catch (e) {}
  log(`    ジョブ「${jobMatch}」が一覧に無いため「ジョブを追加」から追加します`);
  await frame.getByText('ジョブを追加', { exact: true }).last().click({ timeout: 5000 });
  await sleep(3000);
  const dlg = frame.locator('[class*="ModalDialog__Dialog"]').last();
  const search = dlg.locator('input').first();
  // 検索はカテゴリ名単位（例: 44866719_客先業務 → 「客先業務」）。ヒットしなければ既定カテゴリで再検索。
  const term = String(jobMatch).replace(/[\d_\-]+/g, ' ').trim().split(/\s+/)[0] || String(jobMatch);
  const searchTerms = [...new Set([term, '客先業務'])];
  let cands = [];
  for (const q of searchTerms) {
    await search.fill('').catch(() => {});
    await search.fill(q).catch(() => {});
    await search.press('Enter').catch(() => {});
    await sleep(2000);
    await dlg.getByText(q, { exact: true }).last().click({ timeout: 4000 }).catch(() => {}); // カテゴリ展開
    await sleep(2000);
    cands = await dlg.evaluate(el => {
      const out = []; el.querySelectorAll('*').forEach(n => { if (n.children.length === 0) { const t = (n.textContent || '').replace(/\s+/g, ' ').trim(); if (/^\d{6,}_/.test(t)) out.push(t); } }); return [...new Set(out)];
    }).catch(() => []);
    if (cands.length) break;
  }
  // 照合は多段階: ①完全/部分一致 → ②名前部分の一致（数字を除いた部分。例: 受注伝票）→ ③唯一の候補
  let chosen = cands.find(c => c.includes(jobMatch) || jobMatch.includes(c));
  if (!chosen) {
    const nameOf = s => String(s).replace(/^[\d_\-]+/, '').trim();
    const bySuffix = cands.filter(c => nameOf(jobMatch) && nameOf(c) === nameOf(jobMatch));
    if (bySuffix.length === 1) {
      chosen = bySuffix[0];
      log(`    ⚠ ジョブ番号が変わっています: 「${jobMatch}」→「${chosen}」（名前が一致するため自動選択。設定も自動更新します）`);
    } else if (cands.length === 1) {
      chosen = cands[0];
      log(`    ⚠ 設定の主ジョブと一致せず、唯一の候補「${chosen}」を使用します（設定も自動更新します）`);
    } else {
      await dlg.locator('button:has-text("キャンセル")').last().click({ timeout: 3000 }).catch(() => {});
      throw new Error(`ジョブ「${jobMatch}」が見つかりません。候補: ${cands.join(' / ') || 'なし'}（設定画面の主ジョブを更新してください）`);
    }
  }
  await dlg.getByText(chosen, { exact: true }).first().click({ timeout: 4000 });
  await sleep(600);
  await dlg.locator('button:has-text("決定")').last().click({ timeout: 4000 });
  await sleep(2500);
  await frame.locator('[class*="TaskRowWrapper"]', { hasText: chosen }).first().waitFor({ state: 'visible', timeout: 8000 });
  log(`    ジョブ「${chosen}」を追加しました`);
  return chosen;
}

// 社内業務ジョブの工数を「時間帯モード」で開始〜終了入力する（入力済みなら保持）
async function setShanaiKousu(frame, s, log) {
  const jobRow = frame.locator('[class*="TaskRowWrapper"]', { hasText: s.job }).first();
  if (!(await jobRow.count())) { log(`    社内業務「${s.job}」の行が見つかりません（スキップ）`); return; }
  await jobRow.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
  // 既入力の保持: 時間帯が両方入っていれば触らない
  const cur = jobRow.locator('input.commons-fields-att-time-field');
  if (await cur.count() >= 2) {
    const v0 = await cur.nth(0).inputValue().catch(() => '');
    const v1 = await cur.nth(1).inputValue().catch(() => '');
    if (/\d/.test(v0) && /\d/.test(v1)) { log(`    社内業務「${s.job}」は入力済み（保持: ${v0}-${v1}）`); return; }
  }
  // 時間帯モード（ToggleSwitchTripleButton の左ボタン）に切替
  const modeBtns = jobRow.locator('[class*="ToggleSwitchTripleButton__Button"]');
  if (await modeBtns.count()) { await modeBtns.nth(0).click({ timeout: 4000 }).catch(() => {}); await sleep(700); }
  const times = jobRow.locator('input.commons-fields-att-time-field');
  if (await times.count() >= 2) {
    await times.nth(0).click().catch(() => {}); await times.nth(0).fill(normTime(s.start)).catch(() => {}); await times.nth(0).press('Tab').catch(() => {}); await sleep(400);
    await times.nth(1).click().catch(() => {}); await times.nth(1).fill(normTime(s.end)).catch(() => {}); await times.nth(1).press('Tab').catch(() => {}); await sleep(400);
    log(`    社内業務「${s.job}」 ${normTime(s.start)}-${normTime(s.end)}`);
  } else {
    log(`    ⚠ 社内業務「${s.job}」の時間欄が見つかりません`);
  }
}

async function doKousu(frame, page, row, day, cfg, log) {
  const { all: socialsAll, midday, postwork } = splitSocials(day);
  // 業務中(個人面談等)の社内業務は客先工数から差し引く合計（分）
  const middayMin = midday.reduce((s, x) => s + durMin(x), 0);
  // 既入力の保持: 工数実績が既に入っている日（工数リンクに時間表示あり）は客先分に触らない。
  // ただし社内業務の指定があれば、社内業務の工数だけ確認して欠けている分を追記する。
  if (await hasRealKousu(row)) {
    if (!socialsAll.length) { log('  工数は入力済み（保持）'); return; }
    // 業務中(個人面談等)は客先工数の再計算が必要だが、既入力の客先工数は保持のため自動では下げられない。
    if (midday.length) log(`    ⚠ 個人面談等（業務中）は客先工数を手動で ${middayMin}分 減らし、面談分を追加してください（工数入力済みのため自動調整せず）`);
    if (!postwork.length) { log('  工数は入力済み（保持）'); return; }
    log('  工数は入力済み（保持）→ 業務後の社内業務のみ追記');
    await openSummary(frame, row);
    await sleep(3500);
    await frame.locator('[class*="TaskRowWrapper"]').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    for (const s of postwork) await setShanaiKousu(frame, s, log);
    let saved = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      await frame.locator('button:has-text("保存して閉じる")').last().click({ timeout: 6000 }).catch(() => {});
      await sleep(1800);
      const warn = frame.getByText('作業時間が登録されていない', { exact: false });
      if (!(await warn.count())) { saved = true; break; }
      await frame.locator('button:has-text("キャンセル")').last().click({ timeout: 3000 }).catch(() => {});
      await sleep(900);
    }
    if (!saved) { log('  工数 未保存（要手動確認）'); await cleanupAll(frame, page); }
    else { await sleep(1200); log('  工数 保存（社内業務を追記）'); }
    return;
  }
  await openSummary(frame, row);
  await sleep(3500);
  // 主ジョブ行を確保（無ければ自動追加。月替わりの受注伝票変更にも追従）
  const jobKey = await ensureJobRow(frame, cfg.kousu.jobMatch, log);
  if (jobKey !== cfg.kousu.jobMatch) {
    // 以降の日は新ジョブで直接処理（追加フローの繰り返しを防止）。実行後に設定へ保存される。
    cfg.kousu.jobMatch = jobKey;
    cfg.__jobMatchUpdated = true;
  }
  const jobSel = ['[class*="TaskRowWrapper"]', { hasText: jobKey }];
  // 全社内業務を工数入力する。業務中(個人面談等)はジョブ工数に計上し、客先工数からその分を差し引く（下でmiddayMin控除）。
  const socials = socialsAll;
  const cellSel = '.task__extended__item-list__item.task-hierarchy .container';
  const nCells = await frame.locator(...jobSel).first().locator(cellSel).count();
  const favs = cfg.kousu.favorites || {};
  for (let i = 0; i < nCells; i++) {
    await frame.locator(...jobSel).first().locator(cellSel).nth(i).click({ timeout: 5000 }).catch(() => {});
    await sleep(1200);
    if (!(await frame.locator('[class*="ExtendedItemHierarchyDialog"]').count())) continue;
    const title = await hierTitle(frame);
    const k = title.replace(/選択$/, '');
    if (favs[k]) { try { await pickFavorite(frame, k, favs[k], log); } catch (e) { log(`    ${k} ERR ${e.message}`); await cancelHierModal(frame); } }
    else { await cancelHierModal(frame); }
  }
  const pk = cfg.kousu.picklists || {};
  const pkKeys = Object.keys(pk);
  const sel = frame.locator(...jobSel).first().locator('select');
  const sc = await sel.count();
  for (let i = 0; i < sc && i < pkKeys.length; i++) {
    const v = pk[pkKeys[i]];
    if (v) { await sel.nth(i).selectOption(v).catch(() => {}); log(`    ${pkKeys[i]}=${v}`); }
  }
  // 工数実績＝実労働時間。start/endから決定的に算出（休憩枠との重なり控除）するのを主軸とする。
  // 旧来の「画面の実労働時間をbody全体からスクレイプ」は誤った値(所定08:00等)を拾う事故があったため
  // start/endが無い場合の最終フォールバックに格下げ。
  let kousu = day.kousu;
  if ((!kousu || !/\d/.test(String(kousu))) && day.start && day.end) {
    kousu = computeWork(day.start, day.end, cfg.constants && cfg.constants.breakDefault);
  }
  if (!kousu || !/\d/.test(String(kousu))) {
    const m = await frame.evaluate(() => { const w = document.body.innerText.match(/実労働時間[^\d]*(\d{1,2}:\d{2})/); return w ? w[1] : ''; }).catch(() => '');
    if (m && /\d/.test(m)) kousu = m;
  }
  // 業務中の社内業務(個人面談等)分を客先工数から差し引く（客先工数＋面談＝実労働 に合わせる）
  if (middayMin > 0 && kousu && /\d/.test(String(kousu))) {
    const km = toMin(kousu);
    if (km != null) {
      const adj = Math.max(0, km - middayMin);
      const adjStr = String(Math.floor(adj / 60)).padStart(2, '0') + ':' + String(adj % 60).padStart(2, '0');
      log(`    客先工数=${normTime(kousu)} − 業務中の社内業務${middayMin}分 → ${adjStr}`);
      kousu = adjStr;
    }
  }
  // 工数実績の入力。React制御のComboboxはfillでstateに反映されない端末があるため、
  // 1文字ずつ入力(pressSequentially)→Tab確定し、値を検証する。fillはフォールバック。
  const expected = normTime(kousu);
  const setTime = async (mode) => {
    const t = frame.locator(...jobSel).first().locator('[class*="Combobox__Input"]').first();
    await t.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    await t.click({ timeout: 5000 }).catch(() => {});
    // 既存値をクリア（全選択→削除。fill('')だけだと残る端末対策）
    await t.press('Control+a').catch(() => {});
    await t.press('Meta+a').catch(() => {});
    await t.press('Delete').catch(() => {});
    await t.fill('').catch(() => {});
    if (mode === 'type') {
      await t.pressSequentially(String(expected), { delay: 60 }).catch(() => {});
    } else {
      await t.fill(String(expected)).catch(() => {});
    }
    await t.press('Tab').catch(() => {});
    await sleep(700);
    return await t.inputValue().catch(() => '');
  };
  const isOk = v => /\d/.test(v) && v !== '00:00';
  let reflected = '';
  if (!expected || !/\d/.test(String(expected))) {
    log('    工数実績の時間を特定できずスキップ（手動で確認してください）');
  } else {
    // typeを優先し、ダメならfillで再試行（最大5回）
    for (let i = 0; i < 5; i++) {
      reflected = await setTime(i < 3 ? 'type' : 'fill');
      log(`    工数実績入力 試行${i + 1}: 期待=${expected} 反映=${reflected}`);
      if (isOk(reflected)) break;
    }
    if (!isOk(reflected)) log('    ⚠ 工数実績が反映されていません（保存時に警告が出る可能性）');
  }
  // 社内業務ジョブの工数（時間帯モードで開始〜終了を入力）
  for (const s of socials) {
    await setShanaiKousu(frame, s, log);
  }
  // みなし時間（勤務報告）: 最後の業務終了〜+N分 を勤務報告ジョブに計上
  const mr = minashiRange(day);
  if (mr.minEnd) await setShanaiKousu(frame, { job: MINASHI_JOB, start: mr.lastEnd, end: mr.minEnd }, log);
  // 保存して閉じる。「作業時間が登録されていない」警告が出たらキャンセルして時間を入れ直す。
  // 勤務パターン未適用などのエラーが出た場合はそれを検知して報告（誤った成功扱いを防ぐ）。
  let saved = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    await frame.locator('button:has-text("保存して閉じる")').last().click({ timeout: 6000 }).catch(() => {});
    await sleep(1800);
    // 勤務パターン未適用エラーの検知
    const patErr = frame.getByText('勤務パターンの適用', { exact: false });
    if (await patErr.count()) {
      const msg = (await patErr.first().innerText().catch(() => '勤務パターン未適用')).replace(/\s+/g, ' ').trim().slice(0, 80);
      log(`    ⚠ 保存不可: ${msg}（勤務時間変更申請でパターンを適用してください）`);
      break;
    }
    const warn = frame.getByText('作業時間が登録されていない', { exact: false });
    if (!(await warn.count())) {
      // ダイアログがまだ開いている＝保存されていない可能性。工数実績サマリーの表示で確認。
      const stillOpen = await frame.locator('button:has-text("保存して閉じる")').count();
      saved = !stillOpen;
      if (!saved) log('    ⚠ 保存ボタンが残っています（保存が完了していない可能性）');
      else break;
      break;
    }
    log(`    警告「作業時間未登録」(${attempt + 1}回目)→ キャンセルして工数実績を再入力`);
    await frame.locator('button:has-text("キャンセル")').last().click({ timeout: 3000 }).catch(() => {});
    await sleep(1000);
    if (expected && /\d/.test(String(expected))) {
      reflected = await setTime(attempt % 2 === 0 ? 'type' : 'fill');
      log(`      再入力 反映=${reflected}`);
    }
  }
  if (!saved) {
    log('    ⚠ 工数実績を保存できませんでした。ダイアログを閉じます（勤務パターン適用や工数を手動で確認してください）');
    await cleanupAll(frame, page);
  }
  await sleep(1500);
  log(saved ? '  工数 保存' : '  工数 未保存（要確認）');
}

async function doRowFields(frame, page, row, cfg, log) {
  const base = '.timesheet-pc-main-content-timesheet-display-field-layout-item-row';
  // 既入力の保持: 勤務場所・業務内容が両方入っていれば触らない
  const curGyomu = await row.locator(`${base}__text input`).first().inputValue().catch(() => '');
  const curBasho = (await row.locator(`${base}__dropdown [class*="DropdownButton__Button"]`).first().innerText().catch(() => '')).trim().split('\n')[0].trim();
  if (curGyomu && curBasho) {
    log(`  勤務場所/業務内容は入力済み（保持: ${curBasho} / ${curGyomu}）`);
    return;
  }
  if (!curGyomu && cfg.constants.gyomuNaiyo) {
    await row.locator(`${base}__text input`).first().fill(cfg.constants.gyomuNaiyo).catch(() => {});
  }
  if (!curBasho && cfg.constants.kinmuBasho) {
    await row.locator(`${base}__dropdown [class*="DropdownButton__Button"]`).first().click({ timeout: 5000 }).catch(() => {});
    await sleep(900);
    const kb = cfg.constants.kinmuBasho;
    let opt = frame.locator('[class*="Option"], [role="option"], li').filter({ hasText: new RegExp('^' + kb + '$') });
    if (!(await opt.count())) opt = frame.getByText(kb, { exact: true });
    await opt.last().click({ timeout: 4000 }).catch(() => {});
    await sleep(600);
  }
  await row.locator(`${base}__button button`).first().click({ timeout: 5000 }).catch(() => {});
  await sleep(2500);
  log(`  勤務場所=${cfg.constants.kinmuBasho} / 業務内容 / 行保存`);
}

async function processDays(page, days, cfg, log) {
  const frame = await getFrame(page);
  await cleanupAll(frame, page);
  await sleep(800);
  const results = [];
  for (const day of days) {
    // みなし時間（勤務報告5分）は TeamSpirit が退勤保存時に自動で付ける（退勤も+5分される）ため、
    // ツールでは加算しない。システム側が付けなくなった場合のみ config "minashiMin" で分数を指定する。
    day.__minashi = Number(cfg.minashiMin) || 0;
    const dayNum = parseInt(String(day.date).slice(8, 10), 10);
    log(`== ${day.date} ==`);
    let row = await findRow(frame, dayNum);
    if (!row) { log('  行が見つかりません（対象月か確認）'); results.push({ date: day.date, ok: false }); continue; }
    let ok = true;
    // 勤務時間変更申請（config で "dailyRequest": false にすると無効化できる）
    if (cfg.dailyRequest !== false) {
      try { await doRequest(frame, page, row, log); } catch (e) { log('  申請ERR ' + e.message); await cleanupAll(frame, page); ok = false; }
      row = await findRow(frame, dayNum);
    }
    try { await doAttendance(frame, row, day, log); } catch (e) { log('  出退勤ERR ' + e.message); await cleanupAll(frame, page); ok = false; }
    row = await findRow(frame, dayNum);
    try { await doKousu(frame, page, row, day, cfg, log); } catch (e) { log('  工数ERR ' + e.message); await cleanupAll(frame, page); ok = false; }
    row = await findRow(frame, dayNum);
    try { await doRowFields(frame, page, row, cfg, log); } catch (e) { log('  行入力ERR ' + e.message); await cleanupAll(frame, page); ok = false; }
    results.push({ date: day.date, ok });
  }
  log('完了');
  return results;
}

async function readCurrentSettings(page, cfg, log = () => {}) {
  const frame = await getFrame(page);
  await cleanupAll(frame, page);
  const rows = await frame.locator('tr.timesheet-pc-main-content-timesheet-daily-row').all();
  for (const r of rows) {
    const hasKousu = await hasRealKousu(r);
    if (!hasKousu) continue;
    await openSummary(frame, r).catch(() => {});
    await sleep(3500);
    // 先頭行は社内業務のことがある（並び順は月により変わる）ため、
    // 全ジョブ行を走査して「6桁コードが入っている行」＝主ジョブ行を探す。
    const wrappers = await frame.locator('[class*="TaskRowWrapper"]').all();
    for (const jr of wrappers) {
      const cells = await jr.locator('.task__extended__item-list__item.task-hierarchy .container').allInnerTexts().catch(() => []);
      if (!cells.some(c => /\d{6}/.test(c))) continue;
      const jobText = (await jr.locator('[class*="TaskRow__Job"]').first().innerText().catch(() => '')).replace(/\n/g, ' ').trim();
      const selects = await jr.evaluate(el => [...el.querySelectorAll('select')].map(s => s.value)).catch(() => []);
      const codes = cells.map(c => (c.match(/(\d{6})/) || [])[1] || '');
      // 行レベルの勤務場所・業務内容も取得（工数ダイアログ外＝日次行にある）
      const base = '.timesheet-pc-main-content-timesheet-display-field-layout-item-row';
      const gyomuNaiyo = await r.locator(`${base}__text input`).first().inputValue().catch(() => '');
      const kinmuBasho = (await r.locator(`${base}__dropdown [class*="DropdownButton__Button"]`).first().innerText().catch(() => '')).trim().split('\n')[0].trim();
      await cleanupAll(frame, page);
      return { jobText, codes, selects, kinmuBasho, gyomuNaiyo };
    }
    await cleanupAll(frame, page);
  }
  return null;
}

module.exports = { launchBrowser, isLoggedIn, getFrame, processDays, readCurrentSettings, doRequest, URL };
