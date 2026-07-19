/* ═══════════════════════════════════════════════
   STARSAVER v0.8 — script.js

   ARQUITECTURA — UN SOLO MOTOR:
   · Registro Diario: state.days['YYYY-MM-DD'][pid] =
       null                                → sin registro
       { spent: false }                    → sin gasto (estrella)
       { spent: true, amount, category, note } → con gasto
   · TODO lo demás (estrellas, rachas, saldos, calendario,
     estadísticas, estado de hoy) se calcula desde esos registros.
   · UN flujo de registro (wizard), UN motor de edición,
     UN motor de borrado, UN motor de cálculo.
   · Los canjes sólo restan del saldo calculado; nunca tocan
     los registros diarios.
═══════════════════════════════════════════════ */

import { createClient } from '@supabase/supabase-js';

/* ════════════════════════════════════════════
   CAPA DE ALMACENAMIENTO
   · Registros Diarios → Supabase (fuente compartida en la nube).
   · localStorage → sólo caché local + ajustes/canjes.
   · household_id fijo ('default') hoy; preparado para añadir
     autenticación más adelante sin cambiar el modelo de datos.
════════════════════════════════════════════ */
const SUPABASE_URL      = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;
const HOUSEHOLD_ID      = 'default';

const supabase = (SUPABASE_URL && SUPABASE_ANON_KEY)
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;

const Cloud = {
  available() { return supabase !== null; },

  // Descarga TODOS los Registros Diarios del hogar compartido.
  async fetchDays() {
    const { data, error } = await supabase
      .from('daily_records')
      .select('date, maria, nacho, nosotros')
      .eq('household_id', HOUSEHOLD_ID);
    if (error) throw error;
    const days = {};
    for (const row of data) {
      const clean = { maria: null, nacho: null, nosotros: null };
      let any = false;
      for (const pid of PROFILE_IDS) {
        clean[pid] = normalizeEntry(row[pid]);
        if (clean[pid]) any = true;
      }
      if (any) days[row.date] = clean;
    }
    return days;
  },

  // Sube (o borra) el Registro Diario de una fecha.
  async pushDay(dk) {
    const rec = state.days[dk];
    if (!rec) {
      const { error } = await supabase
        .from('daily_records')
        .delete()
        .eq('household_id', HOUSEHOLD_ID)
        .eq('date', dk);
      if (error) throw error;
    } else {
      const { error } = await supabase
        .from('daily_records')
        .upsert({
          household_id: HOUSEHOLD_ID,
          date: dk,
          maria:    rec.maria,
          nacho:    rec.nacho,
          nosotros: rec.nosotros,
          updated_at: new Date().toISOString()
        }, { onConflict: 'household_id,date' });
      if (error) throw error;
    }
  },

  async clearAll() {
    const { error } = await supabase
      .from('daily_records')
      .delete()
      .eq('household_id', HOUSEHOLD_ID);
    if (error) throw error;
  }
};

/* Bandeja de salida persistente: cambios pendientes de subir a la nube.
   Garantiza que un fallo de red nunca pierda una edición: se reintenta
   en el siguiente arranque. 'CLEAR_ALL' marca un borrado total pendiente. */
const Outbox = {
  KEY: 'starsaver_outbox_v1',
  load() {
    try { return JSON.parse(localStorage.getItem(this.KEY)) || []; }
    catch { return []; }
  },
  save(list) { localStorage.setItem(this.KEY, JSON.stringify([...new Set(list)])); },
  add(dk)    { const l = this.load(); if (!l.includes(dk)) { l.push(dk); this.save(l); } },
  remove(dk) { this.save(this.load().filter(x => x !== dk)); },
  clear()    { localStorage.removeItem(this.KEY); }
};

// Bandera: ya se completó al menos una sincronización con la nube.
// Distingue "datos locales aún no migrados" de "días borrados en otro dispositivo".
const SYNCED_FLAG = 'starsaver_cloud_synced';

function syncDayToCloud(dk) {
  if (!Cloud.available()) return;
  Outbox.add(dk); // se apunta ANTES de intentar la subida
  Cloud.pushDay(dk)
    .then(() => Outbox.remove(dk))
    .catch(err => {
      console.error('[Cloud] sync failed:', err);
      showToast('⚠️ Sin conexión: el cambio se reintentará automáticamente');
    });
}

const Storage = {
  KEY:  'starsaver_v8',
  KEYS_OLD: ['starsaver_v7', 'starsaver_v6', 'starsaver_v5'],

  load() {
    try {
      const raw = localStorage.getItem(this.KEY);
      if (raw) return JSON.parse(raw);

      for (const oldKey of this.KEYS_OLD) {
        const oldRaw = localStorage.getItem(oldKey);
        if (!oldRaw) continue;
        const old = JSON.parse(oldRaw);

        if (oldKey === 'starsaver_v7') {
          // v7: days[dk][pid] = 'star' | 'empty' | null → normalizado en loadState
          return old;
        }
        // v6/v5: días por perfil → un registro por día
        const days = {};
        for (const pid of ['maria', 'nacho', 'nosotros']) {
          const src = old[pid]?.days || {};
          for (const [dk, val] of Object.entries(src)) {
            if (!days[dk]) days[dk] = { maria: null, nacho: null, nosotros: null };
            days[dk][pid] = val;  // 'star' | 'empty'
          }
        }
        return {
          starValue: old.starValue || 2,
          currency:  old.currency  || '€',
          days,
          maria:    { redemptions: old.maria?.redemptions    || [] },
          nacho:    { redemptions: old.nacho?.redemptions    || [] },
          nosotros: { redemptions: old.nosotros?.redemptions || [] }
        };
      }
      return null;
    } catch { return null; }
  },

  save(data) {
    try { localStorage.setItem(this.KEY, JSON.stringify(data)); }
    catch (err) { console.warn('[Storage] save failed:', err); }
  },

  clear() {
    localStorage.removeItem(this.KEY);
    this.KEYS_OLD.forEach(k => localStorage.removeItem(k));
  }
};

/* ════════════════════════════════════════════
   MODELO DE DATOS
════════════════════════════════════════════ */
const PROFILES = {
  maria:    { id: 'maria',    name: 'María',    emoji: '👩' },
  nacho:    { id: 'nacho',    name: 'Nacho',    emoji: '👨' },
  nosotros: { id: 'nosotros', name: 'Nosotros', emoji: '❤️' }
};
const PROFILE_IDS = ['maria', 'nacho', 'nosotros'];

function buildDefaultState() {
  return {
    starValue: 2,
    currency:  '€',
    days:     {},
    maria:    { redemptions: [] },
    nacho:    { redemptions: [] },
    nosotros: { redemptions: [] }
  };
}

/* Normaliza cualquier valor legado o corrupto a un Registro Diario válido */
function normalizeEntry(v) {
  if (v === 'star')  return { spent: false };
  if (v === 'empty') return { spent: true, amount: 0, category: '', note: '' };
  if (v && typeof v === 'object' && typeof v.spent === 'boolean') {
    if (!v.spent) return { spent: false };
    const n = parseFloat(v.amount);
    return {
      spent: true,
      amount:   Number.isFinite(n) && n > 0 ? round2(n) : 0,
      category: typeof v.category === 'string' ? v.category : '',
      note:     typeof v.note     === 'string' ? v.note     : ''
    };
  }
  return null;
}

function loadState() {
  const saved = Storage.load();
  if (!saved) return buildDefaultState();
  const s = { ...buildDefaultState(), ...saved };
  if (!s.days || typeof s.days !== 'object') s.days = {};

  // Normalizar todos los registros diarios (v7 strings, v8 objetos, corruptos)
  const cleanDays = {};
  for (const [dk, rec] of Object.entries(s.days)) {
    const clean = { maria: null, nacho: null, nosotros: null };
    let any = false;
    for (const pid of PROFILE_IDS) {
      clean[pid] = normalizeEntry(rec?.[pid]);
      if (clean[pid]) any = true;
    }
    if (any) cleanDays[dk] = clean;
  }
  s.days = cleanDays;

  for (const pid of PROFILE_IDS) {
    if (!s[pid] || typeof s[pid] !== 'object') s[pid] = { redemptions: [] };
    if (!Array.isArray(s[pid].redemptions))    s[pid].redemptions = [];
    s[pid].redemptions = s[pid].redemptions
      .map(r => {
        const n = parseFloat(r.amount);
        return { ...r, amount: Number.isFinite(n) ? round2(n) : 0 };
      })
      .filter(r => r.amount > 0);
    delete s[pid].days;
    delete s[pid].starProgress;
    delete s[pid].autoStarDates;
    delete s[pid].contributedMoney;
  }
  return s;
}

function saveState() { Storage.save(state); }

/* Redondeo monetario consistente: nunca más de 2 decimales */
function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/* Escapar texto de usuario antes de interpolarlo en innerHTML */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

let state = loadState();
saveState(); // persistir migración/normalización bajo la clave v8

/* ════════════════════════════════════════════
   HELPERS DE FECHA
════════════════════════════════════════════ */
function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
}
function today()       { return dateKey(new Date()); }
function addDays(d, n) { const r = new Date(d); r.setDate(r.getDate() + n); return r; }

const MONTHS_ES = [
  'Enero','Febrero','Marzo','Abril','Mayo','Junio',
  'Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'
];

function formatDateES(key) {
  const [y, m, d] = key.split('-').map(Number);
  return `${d} de ${MONTHS_ES[m-1].toLowerCase()} de ${y}`;
}
function formatShortDate(key) {
  const [, m, d] = key.split('-').map(Number);
  return `${d} ${MONTHS_ES[m-1].substring(0,3).toLowerCase()}`;
}
function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2,6);
}

/* ════════════════════════════════════════════
   MOTOR DE REGISTRO / EDICIÓN / BORRADO
   (único punto que escribe en state.days)

   getDayRecord(pid, dk) → Registro Diario | null
   dayStatus(pid, dk)    → 'star' | 'empty' | null (derivado)
   setDayRecord(pid, dk, rec|null) → escribe y guarda
════════════════════════════════════════════ */
function getDayRecord(pid, dk) {
  return state.days[dk]?.[pid] ?? null;
}

function dayStatus(pid, dk) {
  const r = getDayRecord(pid, dk);
  return r ? (r.spent ? 'empty' : 'star') : null;
}

function setDayRecord(pid, dk, rec) {
  if (!state.days[dk]) state.days[dk] = { maria: null, nacho: null, nosotros: null };
  state.days[dk][pid] = rec;
  if (Object.values(state.days[dk]).every(v => v === null)) {
    delete state.days[dk];
  }
  saveState();
  syncDayToCloud(dk); // todo cambio en un Registro Diario se guarda en la nube
}

function deleteDayRecord(pid, dk) { setDayRecord(pid, dk, null); }

/* ════════════════════════════════════════════
   MOTOR DE CÁLCULO — NOSOTROS
   Regla: cada estrella individual aporta +0.5 de progreso.
   Cada 2 estrellas individuales = 1 estrella automática
   (fecha = la del 2.º aporte de cada par, cronológico).
════════════════════════════════════════════ */
function computeNosotrosAutoStars() {
  const allDates = [];
  for (const dk of Object.keys(state.days)) {
    if (dayStatus('maria', dk) === 'star') allDates.push(dk);
    if (dayStatus('nacho', dk) === 'star') allDates.push(dk);
  }
  allDates.sort();

  const totalIndividualStars = allDates.length;
  const autoStarDates = [];
  for (let i = 1; i < allDates.length; i += 2) {
    autoStarDates.push(allDates[i]);
  }

  const starProgress     = (totalIndividualStars % 2) * 0.5;
  // Cada día "sin gasto" individual aporta el valor completo de la estrella
  // al bote compartido.
  const contributedMoney = round2(totalIndividualStars * state.starValue);

  return { autoStarDates, starProgress, contributedMoney, totalIndividualStars };
}

// Suma de los gastos registrados en los Registros Diarios de un perfil.
// Los balances SIEMPRE se recalculan desde aquí; nunca se almacenan.
function totalDailySpending(pid) {
  let sum = 0;
  for (const dk of Object.keys(state.days)) {
    const r = getDayRecord(pid, dk);
    if (r && r.spent) sum += (parseFloat(r.amount) || 0);
  }
  return round2(sum);
}

/* ════════════════════════════════════════════
   MOTOR DE CÁLCULO — ESTADÍSTICAS
════════════════════════════════════════════ */

// { 'YYYY-MM-DD': 'star'|'empty' } para el perfil dado.
// Para Nosotros combina registros directos + auto-estrellas.
function getProfileDays(pid) {
  const days = {};
  for (const dk of Object.keys(state.days)) {
    const st = dayStatus(pid, dk);
    if (st !== null) days[dk] = st;
  }
  if (pid === 'nosotros') {
    const { autoStarDates } = computeNosotrosAutoStars();
    for (const dk of autoStarDates) {
      if (!days[dk]) days[dk] = 'star';
    }
  }
  return days;
}

function getAllNosotrosDays() { return getProfileDays('nosotros'); }

function computeProfileStats(profileId) {
  const days        = getProfileDays(profileId);
  const redemptions = state[profileId].redemptions;

  const todayKey = today();
  let totalStars = 0, currentStreak = 0, longestStreak = 0;

  for (const v of Object.values(days)) { if (v === 'star') totalStars++; }

  const starKeys = Object.keys(days).filter(k => days[k] === 'star').sort();

  if (starKeys.length > 0) {
    const firstDate = new Date(starKeys[0] + 'T00:00:00');
    const todayDate = new Date(todayKey    + 'T00:00:00');
    let d = new Date(firstDate), temp = 0;
    while (d <= todayDate) {
      const k = dateKey(d);
      if (days[k] === 'star') { temp++; if (temp > longestStreak) longestStreak = temp; }
      else temp = 0;
      d = addDays(d, 1);
    }
    let check = new Date(todayDate);
    if (days[todayKey] !== 'star') check = addDays(check, -1);
    while (true) {
      const k = dateKey(check);
      if (days[k] === 'star') { currentStreak++; check = addDays(check, -1); }
      else break;
    }
  }

  let totalGenerated;
  if (profileId === 'nosotros') {
    const nosotrosDirectStars = Object.keys(state.days)
      .filter(dk => dayStatus('nosotros', dk) === 'star').length;
    const { contributedMoney } = computeNosotrosAutoStars();
    totalGenerated = round2((nosotrosDirectStars * state.starValue) + contributedMoney);
  } else {
    totalGenerated = round2(totalStars * state.starValue);
  }

  const totalRedeemed = round2(
    redemptions.reduce((sum, r) => sum + (parseFloat(r.amount) || 0), 0)
  );
  // Balance = generado − gastos de los Registros Diarios − canjes.
  // Puede ser negativo; nunca se recorta a cero.
  const totalSpent = totalDailySpending(profileId);
  const available  = round2(totalGenerated - totalSpent - totalRedeemed);
  const redemptionCount = redemptions.length;
  const registeredDays  = Object.keys(days).length;
  const pctStar         = registeredDays > 0
    ? Math.round((totalStars / registeredDays) * 100) : null;

  return {
    totalStars, currentStreak, longestStreak,
    totalGenerated, totalRedeemed, available,
    redemptionCount, registeredDays, pctStar,
    redemptions
  };
}

/* ════════════════════════════════════════════
   ESTADO DE HOY (derivado)
════════════════════════════════════════════ */
function isRegisteredOn(pid, dk) {
  if (dayStatus(pid, dk) !== null) return true;
  if (pid === 'nosotros') {
    return computeNosotrosAutoStars().autoStarDates.includes(dk);
  }
  return false;
}
function isRegisteredToday(pid) { return isRegisteredOn(pid, today()); }

function pendingTodayCount() {
  return PROFILE_IDS.filter(pid => !isRegisteredToday(pid)).length;
}
function allRegisteredToday() { return pendingTodayCount() === 0; }

/* ════════════════════════════════════════════
   ESTADO DE VISTA
════════════════════════════════════════════ */
let calYear  = new Date().getFullYear();
let calMonth = new Date().getMonth();
let activeScreen   = 'home';
let activeStatsTab = 'maria';

// Flujo canje
let activeRedeemProfile = null;
let redeemData = { amount: 0, category: null, note: '' };

/* ════════════════════════════════════════════
   REFS DOM
════════════════════════════════════════════ */
const $ = id => document.getElementById(id);

const calGrid       = $('calGrid');
const calMonthLabel = $('calMonthLabel');
const prevMonthBtn  = $('prevMonth');
const nextMonthBtn  = $('nextMonth');
const toast         = $('toast');
const registerBtn   = $('registerBtn');

const checkinOverlay   = $('checkinOverlay');
const dayDetailOverlay = $('dayDetailOverlay');
const redeemOverlay    = $('redeemOverlay');
const resetOverlay     = $('resetOverlay');

/* ════════════════════════════════════════════
   RENDER — BOTÓN REGISTRO
════════════════════════════════════════════ */
function renderRegisterButton() {
  const pending = pendingTodayCount();
  if (pending === 0) {
    registerBtn.className = 'register-btn completed';
    registerBtn.innerHTML = `<span class="register-btn-icon">✅</span><span class="register-btn-label">Registro de hoy completado</span>`;
    registerBtn.disabled = true;
  } else {
    registerBtn.className = 'register-btn';
    const suffix = pending < 3
      ? ` (${pending} pendiente${pending > 1 ? 's' : ''})`
      : '';
    registerBtn.innerHTML = `<span class="register-btn-icon">⭐</span><span class="register-btn-label">Registrar estrellas${suffix}</span>`;
    registerBtn.disabled = false;
  }
}

/* ════════════════════════════════════════════
   RENDER — TARJETAS DE PERFIL
════════════════════════════════════════════ */
function renderProfileCards() {
  const cur = state.currency;

  for (const pid of ['maria', 'nacho']) {
    const { totalStars, currentStreak, available } = computeProfileStats(pid);
    $(`pc-stars-${pid}`).textContent   = totalStars;
    $(`pc-streak-${pid}`).textContent  = currentStreak;
    const balEl = $(`pc-balance-${pid}`);
    balEl.textContent = `${available}${cur}`;
    balEl.classList.toggle('pc-balance-negative', available < 0);
    const dot = $(`pc-dot-${pid}`);
    dot.hidden = !isRegisteredToday(pid);
  }

  const nStats = computeProfileStats('nosotros');
  $('pc-stars-nosotros').textContent  = nStats.totalStars;
  $('pc-streak-nosotros').textContent = nStats.currentStreak;
  const nosBalEl = $('pc-balance-nosotros');
  nosBalEl.textContent = `${nStats.available}${cur}`;
  nosBalEl.classList.toggle('pc-balance-negative', nStats.available < 0);
  $('pc-dot-nosotros').hidden = !isRegisteredToday('nosotros');

  const { starProgress } = computeNosotrosAutoStars();
  const pct = Math.round(starProgress * 100);
  $('nosotrosProgressPct').textContent = `${pct}%`;
  $('nosotrosProgressFill').style.width = `${pct}%`;
  $('nosotrosProgressWrap').hidden = (pct === 0 && nStats.totalStars > 0 && !isRegisteredToday('maria') && !isRegisteredToday('nacho'));

  renderRegisterButton();
}

/* ════════════════════════════════════════════
   RENDER — CALENDARIO (sólo muestra Registros Diarios)
════════════════════════════════════════════ */
function renderCalendar() {
  calMonthLabel.textContent = `${MONTHS_ES[calMonth]} ${calYear}`;

  const todayKey    = today();
  const firstDate   = new Date(calYear, calMonth, 1);
  let   startDow    = (firstDate.getDay() + 6) % 7;
  const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
  const nosotrosDays = getAllNosotrosDays();

  const cells = [];
  for (let i = 0; i < startDow; i++) {
    cells.push('<div class="cal-day is-placeholder"></div>');
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const mm  = String(calMonth + 1).padStart(2, '0');
    const dd  = String(day).padStart(2, '0');
    const key = `${calYear}-${mm}-${dd}`;

    const isToday  = key === todayKey;
    const isFuture = key > todayKey;

    const mariaStar    = dayStatus('maria', key) === 'star';
    const nachoStar    = dayStatus('nacho', key) === 'star';
    const nosotrosStar = nosotrosDays[key] === 'star';
    const anySpent     = PROFILE_IDS.some(pid => dayStatus(pid, key) === 'empty');

    // Composición de iconos: un día puede combinar varios estados
    const icons = [];
    if (mariaStar && nachoStar) icons.push('❤️');
    else {
      if (mariaStar) icons.push('👩');
      if (nachoStar) icons.push('👨');
    }
    if (nosotrosStar) icons.push('⭐');

    let stateClass;
    if (mariaStar && nachoStar) stateClass = 'state-duo';
    else if (mariaStar)         stateClass = 'state-maria';
    else if (nachoStar)         stateClass = 'state-nacho';
    else if (nosotrosStar)      stateClass = 'state-nosotros';
    else if (anySpent)          stateClass = 'state-spent';
    else                        stateClass = 'state-empty';

    if (icons.length === 0 && anySpent) icons.push('💸');
    const emoji = icons.length > 1
      ? `<span class="cal-multi">${icons.join('')}</span>`
      : (icons[0] || '');

    const spentMini = (anySpent && stateClass !== 'state-spent')
      ? '<span class="cal-spent-mini">💸</span>' : '';

    cells.push(`
      <div class="cal-day ${stateClass}${isToday ? ' is-today' : ''}${isFuture ? ' is-future' : ''}"
           data-key="${key}">
        ${emoji}${spentMini}
        <span class="cal-day-num">${day}</span>
      </div>
    `);
  }

  calGrid.innerHTML = cells.join('');
  updateMonthlyNav();
  renderMonthlySummary();
}

/* ════════════════════════════════════════════
   RENDER — RESUMEN MENSUAL
════════════════════════════════════════════ */
function renderMonthlySummary() {
  const now = new Date();
  const isCurrentMonth = (calYear === now.getFullYear() && calMonth === now.getMonth());
  const daysInMonth    = new Date(calYear, calMonth + 1, 0).getDate();
  const pastDays       = isCurrentMonth ? now.getDate() : daysInMonth;
  const mm             = String(calMonth + 1).padStart(2, '0');

  function starsForProfile(pid) {
    let n = 0;
    const src = getProfileDays(pid);
    for (let d = 1; d <= pastDays; d++) {
      const key = `${calYear}-${mm}-${String(d).padStart(2,'0')}`;
      if (src[key] === 'star') n++;
    }
    return n;
  }

  $('monthlyTitle').textContent         = `Resumen de ${MONTHS_ES[calMonth].toLowerCase()}`;
  $('monthlyStarsMaria').textContent    = starsForProfile('maria');
  $('monthlyStarsNacho').textContent    = starsForProfile('nacho');
  $('monthlyStarsNosotros').textContent = starsForProfile('nosotros');
}

/* ════════════════════════════════════════════
   RENDER — ESTADÍSTICAS
════════════════════════════════════════════ */
function renderStats() {
  const pid = activeStatsTab;
  const {
    totalStars, currentStreak, longestStreak,
    totalGenerated, totalRedeemed, available,
    redemptionCount, registeredDays, pctStar,
    redemptions
  } = computeProfileStats(pid);
  const cur = state.currency;

  $('stat-longest-streak').textContent   = longestStreak;
  $('stat-current-streak').textContent   = currentStreak;
  $('stat-total-stars').textContent      = totalStars;
  $('stat-redemption-count').textContent = redemptionCount;
  $('stat-available').textContent        = available;
  $('stat-available-cur').textContent    = cur;
  $('stat-available').closest('.stat-card').classList.toggle('stat-card-negative', available < 0);
  $('stat-pct-star').textContent         = pctStar !== null ? pctStar : '—';
  $('stat-pct-unit').textContent         = pctStar !== null ? '%' : '';

  const progressLabel = pid === 'nosotros' ? '❤️ Estrellas compartidas' : '⭐ Días sin gasto';
  $('progressLabel').textContent     = progressLabel;
  $('progressPct').textContent       = pctStar !== null ? `${pctStar}%` : '—';
  $('progressFill').style.width      = `${pctStar ?? 0}%`;
  $('progressStarCount').textContent = `${totalStars} ${pid === 'nosotros' ? 'estrellas' : 'días con estrella'}`;
  $('progressTotalCount').textContent = `${registeredDays} días registrados`;

  const moneyRows = [
    { elId: 'stat-total-money',     val: totalGenerated, spanId: 'stat-currency',          cls: 'green' },
    { elId: 'stat-total-redeemed',  val: totalRedeemed,  spanId: 'stat-currency-redeemed', cls: null },
    { elId: 'stat-total-available', val: available,      spanId: 'stat-currency-avail',    cls: available < 0 ? 'negative' : 'green' }
  ];
  for (const { elId, val, spanId, cls } of moneyRows) {
    const el   = $(elId);
    const span = $(spanId);
    el.innerHTML = '';
    el.appendChild(document.createTextNode(val));
    span.textContent = cur;
    el.appendChild(span);
    el.className = 'stats-money-val' + (cls ? ` ${cls}` : '');
  }

  renderRedemptionHistory(pid, redemptions);
}

/* ════════════════════════════════════════════
   RENDER — HISTORIAL DE CANJES
════════════════════════════════════════════ */
function renderRedemptionHistory(pid, redemptions) {
  const list = $('redemptionHistoryList');
  const cur  = state.currency;

  if (!redemptions || redemptions.length === 0) {
    list.innerHTML = `<div class="history-empty">Aún no hay canjes en este perfil.<br>¡Seguid ganando estrellas! ⭐</div>`;
    return;
  }

  list.innerHTML = [...redemptions].reverse().map(r => {
    const parts    = (r.category || '🎁 Recompensa').split(' ');
    const catEmoji = escapeHtml(parts[0]);
    const catLabel = escapeHtml(parts.slice(1).join(' ') || 'Recompensa');
    return `
      <div class="history-item">
        <div class="history-cat-icon">${catEmoji}</div>
        <div class="history-meta">
          <div class="history-cat-label">${catLabel}</div>
          ${r.note ? `<div class="history-note">${escapeHtml(r.note)}</div>` : ''}
          <div class="history-date">${escapeHtml(formatShortDate(r.date))}</div>
        </div>
        <div class="history-right">
          <div class="history-amount">${r.amount}${cur}</div>
          <button class="history-edit-btn"
                  onclick="openEditRedemption('${escapeHtml(pid)}','${escapeHtml(r.id)}')"
                  aria-label="Editar canje">···</button>
        </div>
      </div>`;
  }).join('');
}

/* ════════════════════════════════════════════
   RENDER — CONFIGURACIÓN
════════════════════════════════════════════ */
function renderSettings() {
  $('starValueDisplay').textContent = state.starValue;
  $('currencySelect').value         = state.currency;
}

/* ════════════════════════════════════════════
   RENDER ALL
════════════════════════════════════════════ */
function renderHome() {
  renderProfileCards();
  renderCalendar();
}

function renderAll() {
  renderProfileCards();
  renderCalendar();
  renderStats();
  renderSettings();
}

/* ════════════════════════════════════════════
   NAVEGACIÓN DE PANTALLAS
════════════════════════════════════════════ */
function switchScreen(name) {
  if (name === activeScreen) return;
  activeScreen = name;
  document.querySelectorAll('.screen').forEach(s =>
    s.classList.toggle('active', s.id === `screen-${name}`)
  );
  document.querySelectorAll('.nav-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.screen === name)
  );
  if (name === 'home')     renderHome();
  if (name === 'stats')    renderStats();
  if (name === 'settings') renderSettings();
}

document.querySelectorAll('.nav-btn').forEach(btn =>
  btn.addEventListener('click', () => switchScreen(btn.dataset.screen))
);

document.querySelectorAll('.ptab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.ptab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    activeStatsTab = tab.dataset.profile;
    renderStats();
  });
});

/* ════════════════════════════════════════════
   NAVEGACIÓN DE MESES
════════════════════════════════════════════ */
function updateMonthlyNav() {
  const now = new Date();
  const isCurrent = (calYear === now.getFullYear() && calMonth === now.getMonth());
  nextMonthBtn.style.opacity       = isCurrent ? '0.25' : '1';
  nextMonthBtn.style.pointerEvents = isCurrent ? 'none'  : '';
}

prevMonthBtn.addEventListener('click', () => {
  if (calMonth === 0) { calMonth = 11; calYear--; } else calMonth--;
  renderCalendar();
});
nextMonthBtn.addEventListener('click', () => {
  const now = new Date();
  if (calYear === now.getFullYear() && calMonth === now.getMonth()) return;
  if (calMonth === 11) { calMonth = 0; calYear++; } else calMonth++;
  renderCalendar();
});

/* ════════════════════════════════════════════
   WIZARD ÚNICO DE REGISTRO
   Mismo flujo desde Inicio y desde el calendario.

   Paso 1  ¿Quién?          (se omite si viene con perfil)
   Paso 2  ¿Hubo gasto?
     No  → guarda ya, estrella, celebración
     Sí  → Paso 3 ¿Cuánto? → Paso 4 ¿Qué fue? → guarda
   Resultado → refresca toda la app
════════════════════════════════════════════ */
let wiz = null; // { dateKey, pid, editing, prefill }

function openCheckin(dk = today(), pid = null) {
  const prefill = pid ? getDayRecord(pid, dk) : null;
  wiz = { dateKey: dk, pid, editing: !!prefill, prefill };

  $('checkinDateLabel').textContent = formatDateES(dk);
  if (pid) {
    enterSpendQuestion(pid);
  } else {
    buildCheckinProfileList();
    showCheckinStep('1');
  }
  checkinOverlay.hidden = false;
}

function closeCheckin() {
  checkinOverlay.hidden = true;
  wiz = null;
}

function showCheckinStep(step) {
  ['1', '2', 'Amount', 'Cat', 'Result'].forEach(s =>
    $(`checkinStep${s}`).hidden = (s !== step)
  );
}

function buildCheckinProfileList() {
  const list = $('checkinProfileList');
  list.innerHTML = '';

  for (const pid of PROFILE_IDS) {
    const p    = PROFILES[pid];
    const done = isRegisteredOn(pid, wiz.dateKey);

    const btn = document.createElement('button');
    btn.className = `checkin-profile-btn${done ? ' done' : ''}`;
    btn.innerHTML = `
      <span class="checkin-profile-btn-emoji">${p.emoji}</span>
      <span class="checkin-profile-btn-info">
        <span class="checkin-profile-btn-name">${p.name}</span>
        <span class="checkin-profile-btn-sub">${done ? 'Ya registrado' : 'Pendiente'}</span>
      </span>
      ${done ? '<span class="done-badge">✓ Listo</span>' : ''}
    `;
    if (!done) {
      btn.addEventListener('click', () => enterSpendQuestion(pid));
    }
    list.appendChild(btn);
  }
}

function enterSpendQuestion(pid) {
  wiz.pid = pid;
  const p = PROFILES[pid];
  $('checkinProfileBadge').textContent = p.emoji;
  $('checkinProfileName').textContent  = `${p.name} · ${formatDateES(wiz.dateKey)}`;
  showCheckinStep('2');
}

$('checkinCancel').addEventListener('click', closeCheckin);
$('checkinBack2').addEventListener('click', () => {
  if (wiz.editing || wiz.prefill !== null) { closeCheckin(); return; }
  wiz.pid = null;
  buildCheckinProfileList();
  showCheckinStep('1');
});

/* ── Paso 2 → sin gasto: guardar YA ── */
$('checkinNoGasto').addEventListener('click', () => {
  const { pid, dateKey: dk } = wiz;
  const cur = state.currency;
  const p   = PROFILES[pid];

  const before = (pid !== 'nosotros') ? computeNosotrosAutoStars() : null;
  setDayRecord(pid, dk, { spent: false });
  const after = (pid !== 'nosotros') ? computeNosotrosAutoStars() : null;

  const autoStarEarned = before && after && (after.autoStarDates.length > before.autoStarDates.length);
  const moneyBonus     = before && after
    ? round2((after.totalIndividualStars - before.totalIndividualStars) * state.starValue)
    : 0;

  spawnConfetti();
  $('checkinBurst').textContent       = '⭐';
  $('checkinResultTitle').textContent = '¡Enhorabuena! ¡Una estrella más!';
  $('checkinResultBody').textContent  = `${p.emoji} ${p.name} gana ${state.starValue}${cur}. ¡Seguís así de bien!`;

  const bonus  = $('checkinNosotrosBonus');
  const bonusI = $('checkinNosotrosBonusInner');
  if (pid !== 'nosotros') {
    bonus.hidden = false;
    const pct = Math.round(after.starProgress * 100);
    if (autoStarEarned) {
      bonusI.innerHTML = `<strong>❤️ ¡Estrella compartida conseguida!</strong>Vuestra contribución juntos alcanza el 100% — Nosotros gana una estrella completa.`;
    } else {
      bonusI.innerHTML = `<strong>❤️ +${moneyBonus}${cur} para Nosotros</strong>Vuestro progreso conjunto: ${pct}% hacia la próxima estrella compartida.`;
    }
  } else {
    bonus.hidden = true;
  }

  showCheckinStep('Result');
  renderAll();
});

/* ── Paso 2 → con gasto: preguntar cuánto ── */
$('checkinSiGasto').addEventListener('click', () => {
  $('checkinCurSym').textContent = state.currency;
  const pre = wiz.prefill;
  $('checkinAmountInput').value = (pre && pre.spent && pre.amount > 0) ? pre.amount : '';
  $('checkinAmountError').hidden = true;
  showCheckinStep('Amount');
  setTimeout(() => $('checkinAmountInput').focus(), 60);
});

$('checkinAmountBack').addEventListener('click', () => showCheckinStep('2'));
$('checkinAmountNext').addEventListener('click', () => {
  const input = parseFloat($('checkinAmountInput').value);
  const errEl = $('checkinAmountError');
  if (!Number.isFinite(input) || input <= 0) {
    errEl.textContent = 'Introduce una cantidad válida.';
    errEl.hidden = false;
    return;
  }
  errEl.hidden = true;
  wiz.amount = round2(input);

  // Preparar paso categoría + nota
  const pre = wiz.prefill;
  document.querySelectorAll('#checkinCategoryGrid .cat-btn').forEach(b =>
    b.classList.toggle('selected', !!(pre && pre.spent && b.dataset.cat === pre.category))
  );
  $('checkinNote').value = (pre && pre.spent) ? (pre.note || '') : '';
  showCheckinStep('Cat');
});

document.querySelectorAll('#checkinCategoryGrid .cat-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#checkinCategoryGrid .cat-btn')
      .forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
  });
});

$('checkinCatBack').addEventListener('click', () => showCheckinStep('Amount'));
$('checkinCatSave').addEventListener('click', () => {
  const { pid, dateKey: dk } = wiz;
  const cur = state.currency;
  const p   = PROFILES[pid];

  const selectedCat = document.querySelector('#checkinCategoryGrid .cat-btn.selected');
  const category    = selectedCat ? selectedCat.dataset.cat : '✍️ Otro';
  const note        = $('checkinNote').value.trim();

  setDayRecord(pid, dk, { spent: true, amount: wiz.amount, category, note });

  $('checkinBurst').textContent       = '💸';
  $('checkinResultTitle').textContent = 'Gasto registrado';
  const catLabel = category.split(' ').slice(1).join(' ') || 'Otro';
  $('checkinResultBody').textContent  =
    `${p.emoji} ${p.name} · ${wiz.amount}${cur} en ${catLabel}${note ? ` — “${note}”` : ''}. Mañana, ¡nueva oportunidad de estrella!`;
  $('checkinNosotrosBonus').hidden = true;

  showCheckinStep('Result');
  renderAll();
});

$('checkinContinue').addEventListener('click', () => {
  closeCheckin();
  renderHome();
});

checkinOverlay.addEventListener('click', e => {
  if (e.target === checkinOverlay) closeCheckin();
});

registerBtn.addEventListener('click', () => {
  if (allRegisteredToday()) return;
  openCheckin(today());
});

/* ════════════════════════════════════════════
   CONFETTI
════════════════════════════════════════════ */
function spawnConfetti() {
  const colors = ['#FF9500','#FFB800','#FF3B6E','#34C759','#007AFF','#AF52DE','#FF6D00'];
  const container = document.createElement('div');
  container.className = 'confetti-container';

  for (let i = 0; i < 40; i++) {
    const piece = document.createElement('div');
    piece.className = 'confetti-piece';
    piece.style.cssText = `
      left: ${Math.random() * 100}%;
      top: ${-10 - Math.random() * 30}px;
      background: ${colors[Math.floor(Math.random() * colors.length)]};
      animation-delay: ${Math.random() * 400}ms;
      animation-duration: ${1200 + Math.random() * 800}ms;
      transform: rotate(${Math.random() * 360}deg);
      border-radius: ${Math.random() > .5 ? '50%' : '2px'};
      width: ${6 + Math.random() * 6}px;
      height: ${6 + Math.random() * 6}px;
    `;
    container.appendChild(piece);
  }

  document.body.appendChild(container);
  setTimeout(() => container.remove(), 2400);
}

/* ════════════════════════════════════════════
   CALENDARIO → DETALLE DEL DÍA
   El calendario NO tiene lógica propia: sólo muestra
   Registros Diarios y abre el detalle / wizard.
════════════════════════════════════════════ */
let detailDateKey = null;

calGrid.addEventListener('click', e => {
  const cell = e.target.closest('.cal-day');
  if (!cell || cell.classList.contains('is-future') || cell.classList.contains('is-placeholder')) return;

  cell.classList.remove('tapped');
  void cell.offsetWidth;
  cell.classList.add('tapped');
  cell.addEventListener('animationend', () => cell.classList.remove('tapped'), { once: true });

  const dk = cell.dataset.key;
  // Un día se considera registrado si tiene registros directos O una
  // estrella compartida derivada — lo mostrado siempre coincide con lo tocable
  const hasAny = PROFILE_IDS.some(pid => isRegisteredOn(pid, dk));
  if (hasAny) {
    openDayDetail(dk);
  } else {
    openCheckin(dk); // día sin registros → mismo wizard
  }
});

function openDayDetail(dk) {
  detailDateKey = dk;
  renderDayDetail();
  dayDetailOverlay.hidden = false;
}
function closeDayDetail() {
  dayDetailOverlay.hidden = true;
  detailDateKey = null;
}

function renderDayDetail() {
  const dk  = detailDateKey;
  const cur = state.currency;
  $('dayDetailDateLabel').textContent = formatDateES(dk);

  const rows = PROFILE_IDS.map(pid => {
    const p   = PROFILES[pid];
    const rec = getDayRecord(pid, dk);

    let statusHtml, actionsHtml;
    if (!rec && pid === 'nosotros' && computeNosotrosAutoStars().autoStarDates.includes(dk)) {
      // Estrella compartida derivada de las estrellas individuales — no editable
      statusHtml  = `<span class="dd-status dd-status-star">⭐ Estrella compartida</span>
        <span class="dd-note">Automática, por las estrellas de María y Nacho</span>`;
      actionsHtml = '';
    } else if (!rec) {
      statusHtml  = `<span class="dd-status dd-status-none">Sin registro</span>`;
      actionsHtml = `<button class="dd-btn dd-btn-add" data-action="add" data-pid="${pid}">➕ Registrar</button>`;
    } else if (!rec.spent) {
      statusHtml  = `<span class="dd-status dd-status-star">⭐ Sin gasto</span>`;
      actionsHtml = `
        <button class="dd-btn" data-action="edit" data-pid="${pid}" aria-label="Editar">✏️</button>
        <button class="dd-btn dd-btn-del" data-action="delete" data-pid="${pid}" aria-label="Eliminar">🗑</button>`;
    } else {
      const catLabel = rec.category ? escapeHtml(rec.category) : '💸 Gasto';
      const amount   = rec.amount > 0 ? `${rec.amount}${cur}` : '';
      statusHtml = `
        <span class="dd-status dd-status-spent">💸 ${amount ? `${amount} · ` : ''}${catLabel}</span>
        ${rec.note ? `<span class="dd-note">“${escapeHtml(rec.note)}”</span>` : ''}`;
      actionsHtml = `
        <button class="dd-btn" data-action="edit" data-pid="${pid}" aria-label="Editar">✏️</button>
        <button class="dd-btn dd-btn-del" data-action="delete" data-pid="${pid}" aria-label="Eliminar">🗑</button>`;
    }

    return `
      <div class="dd-row">
        <span class="dd-emoji">${p.emoji}</span>
        <div class="dd-info">
          <div class="dd-name">${p.name}</div>
          ${statusHtml}
        </div>
        <div class="dd-actions">${actionsHtml}</div>
      </div>`;
  });

  $('dayDetailList').innerHTML = rows.join('');
}

$('dayDetailList').addEventListener('click', e => {
  const btn = e.target.closest('.dd-btn');
  if (!btn) return;
  const pid    = btn.dataset.pid;
  const action = btn.dataset.action;
  const dk     = detailDateKey;

  if (action === 'delete') {
    deleteDayRecord(pid, dk);
    renderAll();
    const stillAny = PROFILE_IDS.some(p => getDayRecord(p, dk) !== null);
    if (stillAny) renderDayDetail();
    else closeDayDetail();
    showToast('🗑 Registro eliminado');
  } else {
    // 'add' y 'edit' usan exactamente el mismo wizard
    closeDayDetail();
    openCheckin(dk, pid);
  }
});

$('dayDetailClose').addEventListener('click', closeDayDetail);
dayDetailOverlay.addEventListener('click', e => {
  if (e.target === dayDetailOverlay) closeDayDetail();
});

/* ════════════════════════════════════════════
   FLUJO DE CANJE
   Sólo modifica redemptions[]; nunca los Registros Diarios.
════════════════════════════════════════════ */
const CELEBRATION_MSGS = [
  '✨ ¡Disfrutadlo!\nEste premio os lo habéis ganado ahorrando juntos.',
  '🌟 Cada estrella tenía un propósito.\n¡Que disfrutéis vuestra recompensa!',
  '🎉 ¡Lo merecéis!\nAhorrar juntos tiene su recompensa.',
  '💫 ¡Habéis demostrado que podéis!\nAhora a disfrutar sin culpa.',
  '🥳 ¡Enhorabuena!\nCada día sin gastar os ha traído hasta aquí.'
];

// El Inicio es un panel, no una pantalla de acciones: el canje compartido
// se abre tocando el saldo de Nosotros.
$('nosotrosBalanceTap').addEventListener('click', () => {
  activeRedeemProfile = 'nosotros';
  openRedeemFlow('nosotros');
});

function openRedeemFlow(pid) {
  const { available } = computeProfileStats(pid);
  const cur = state.currency;
  const p   = PROFILES[pid];

  redeemData = { amount: 0, category: null, note: '' };
  $('redeemProfileIcon').textContent = p.emoji;

  const hintEl      = $('redeemBalanceHint');
  const recoveringEl = $('redeemRecovering');
  hintEl.textContent = `${available}${cur}`;
  hintEl.classList.toggle('balance-negative', available < 0);
  recoveringEl.hidden = available >= 0;

  $('redeemCurSym').textContent      = cur;
  $('redeemAmountInput').value       = '';
  $('redeemError').hidden            = true;
  document.querySelectorAll('#categoryGrid .cat-btn').forEach(b => b.classList.remove('selected'));
  $('redeemNote').value = '';

  showRedeemStep(1);
  redeemOverlay.hidden = false;
}
function closeRedeemFlow() { redeemOverlay.hidden = true; }

function showRedeemStep(step) {
  $('redeemStep1').hidden   = step !== 1;
  $('redeemStep2').hidden   = step !== 2;
  $('redeemStep3').hidden   = step !== 3;
  $('redeemSuccess').hidden = step !== 'success';
}

$('redeemNext1').addEventListener('click', () => {
  const input  = parseFloat($('redeemAmountInput').value);
  const errEl  = $('redeemError');

  if (!input || input <= 0) {
    errEl.textContent = 'Introduce una cantidad válida.';
    errEl.hidden = false; return;
  }
  errEl.hidden = true;
  redeemData.amount = input;
  showRedeemStep(2);
});
$('redeemCancel1').addEventListener('click', closeRedeemFlow);

document.querySelectorAll('#categoryGrid .cat-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#categoryGrid .cat-btn').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    redeemData.category = btn.dataset.cat;
    setTimeout(() => showRedeemStep(3), 180);
  });
});
$('redeemSkip2').addEventListener('click', () => { redeemData.category = null; showRedeemStep(3); });
$('redeemBack2').addEventListener('click', () => showRedeemStep(1));

$('redeemConfirm').addEventListener('click', () => {
  redeemData.note = $('redeemNote').value.trim();
  confirmRedemption();
});
$('redeemBack3').addEventListener('click', () => showRedeemStep(2));

function confirmRedemption() {
  const { amount, category, note } = redeemData;
  const cur = state.currency;

  const safeAmount = round2(parseFloat(amount) || 0);
  state[activeRedeemProfile].redemptions.push({
    id: genId(), amount: safeAmount, category: category || '🎁 Otro', note, date: today()
  });
  saveState();

  const msg = CELEBRATION_MSGS[Math.floor(Math.random() * CELEBRATION_MSGS.length)];
  $('celebrateMsg').textContent    = msg;
  $('celebrateAmount').textContent = `${safeAmount}${cur}`;
  showRedeemStep('success');

  renderProfileCards();
  renderStats();
}

$('redeemDone').addEventListener('click', () => {
  closeRedeemFlow();
  renderHome();
  showToast('🎁 ¡Recompensa canjeada con éxito!');
});

redeemOverlay.addEventListener('click', e => {
  if (e.target === redeemOverlay && !$('redeemSuccess').hidden) return;
  if (e.target === redeemOverlay) closeRedeemFlow();
});

/* ════════════════════════════════════════════
   EDITAR / ELIMINAR CANJE
════════════════════════════════════════════ */
let activeEditPid = null;
let activeEditId  = null;

const editRedeemOverlay = $('editRedeemOverlay');

function openEditRedemption(pid, id) {
  const r = state[pid].redemptions.find(r => r.id === id);
  if (!r) return;

  activeEditPid = pid;
  activeEditId  = id;

  $('editRedeemIcon').textContent   = PROFILES[pid].emoji;
  $('editRedeemCurSym').textContent = state.currency;
  $('editRedeemAmount').value       = r.amount;
  $('editRedeemNote').value         = r.note || '';
  $('editRedeemError').hidden       = true;

  document.querySelectorAll('#editCategoryGrid .cat-btn').forEach(b =>
    b.classList.toggle('selected', b.dataset.cat === r.category)
  );

  editRedeemOverlay.hidden = false;
}

function closeEditRedemption() {
  editRedeemOverlay.hidden = true;
  activeEditPid = activeEditId = null;
}

document.querySelectorAll('#editCategoryGrid .cat-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#editCategoryGrid .cat-btn')
      .forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
  });
});

$('editRedeemSave').addEventListener('click', () => {
  const input = parseFloat($('editRedeemAmount').value);
  const errEl = $('editRedeemError');

  if (!input || input <= 0) {
    errEl.textContent = 'Introduce una cantidad válida.';
    errEl.hidden = false;
    return;
  }
  errEl.hidden = true;

  const selectedCat = document.querySelector('#editCategoryGrid .cat-btn.selected');
  const category    = selectedCat ? selectedCat.dataset.cat : '🎁 Otro';
  const note        = $('editRedeemNote').value.trim();

  const idx = state[activeEditPid].redemptions.findIndex(r => r.id === activeEditId);
  if (idx !== -1) {
    state[activeEditPid].redemptions[idx] = {
      ...state[activeEditPid].redemptions[idx],
      amount: round2(input), category, note
    };
    saveState();
  }

  closeEditRedemption();
  renderHome();
  renderStats();
  showToast('✏️ Canje actualizado');
});

$('editRedeemDelete').addEventListener('click', () => {
  if (!activeEditPid || !activeEditId) return;
  state[activeEditPid].redemptions =
    state[activeEditPid].redemptions.filter(r => r.id !== activeEditId);
  saveState();

  closeEditRedemption();
  renderHome();
  renderStats();
  showToast('🗑 Canje eliminado');
});

$('editRedeemCancel').addEventListener('click', closeEditRedemption);
editRedeemOverlay.addEventListener('click', e => {
  if (e.target === editRedeemOverlay) closeEditRedemption();
});

/* ════════════════════════════════════════════
   CONFIGURACIÓN
════════════════════════════════════════════ */
$('starValueUp').addEventListener('click', () => {
  state.starValue = Math.min(state.starValue + 1, 100);
  saveState(); $('starValueDisplay').textContent = state.starValue;
  renderProfileCards(); if (activeScreen === 'stats') renderStats();
});
$('starValueDown').addEventListener('click', () => {
  state.starValue = Math.max(state.starValue - 1, 1);
  saveState(); $('starValueDisplay').textContent = state.starValue;
  renderProfileCards(); if (activeScreen === 'stats') renderStats();
});
$('currencySelect').addEventListener('change', e => {
  state.currency = e.target.value; saveState();
  renderProfileCards(); if (activeScreen === 'stats') renderStats();
  showToast(`Moneda: ${state.currency}`);
});

$('resetBtn').addEventListener('click',  () => { resetOverlay.hidden = false; });
$('resetCancel').addEventListener('click', () => { resetOverlay.hidden = true; });
$('resetConfirm').addEventListener('click', () => {
  state    = buildDefaultState();
  calYear  = new Date().getFullYear();
  calMonth = new Date().getMonth();
  Storage.clear();
  Outbox.clear();
  saveState();
  if (Cloud.available()) {
    Outbox.add('CLEAR_ALL'); // si falla, se reintenta en el próximo arranque
    Cloud.clearAll()
      .then(() => Outbox.remove('CLEAR_ALL'))
      .catch(err => {
        console.error('[Cloud] clear failed:', err);
        showToast('⚠️ Nube no borrada aún; se reintentará automáticamente');
      });
  }
  resetOverlay.hidden = true;
  renderAll();
  switchScreen('home');
  showToast('Todos los datos han sido eliminados');
});
resetOverlay.addEventListener('click', e => {
  if (e.target === resetOverlay) resetOverlay.hidden = true;
});

/* ════════════════════════════════════════════
   ESCAPE KEY
════════════════════════════════════════════ */
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!checkinOverlay.hidden)      closeCheckin();
  if (!dayDetailOverlay.hidden)    closeDayDetail();
  if (!redeemOverlay.hidden)       closeRedeemFlow();
  if (!editRedeemOverlay.hidden)   closeEditRedemption();
  if (!resetOverlay.hidden)        resetOverlay.hidden = true;
});

/* ════════════════════════════════════════════
   TOAST
════════════════════════════════════════════ */
let toastTimer;
function showToast(msg) {
  toast.textContent = msg;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2400);
}

/* ════════════════════════════════════════════
   INICIALIZACIÓN
   1) Pintado inmediato con la caché local.
   2) Carga de los Registros Diarios desde Supabase (fuente de verdad).
   3) Migración única: si la nube está vacía y hay datos locales,
      se importan; después la nube manda.
════════════════════════════════════════════ */
renderAll();

async function initCloud() {
  if (!Cloud.available()) {
    console.warn('[Cloud] Supabase no configurado; usando sólo localStorage');
    return;
  }
  try {
    // Borrado total pendiente de un reinicio anterior fallido
    if (Outbox.load().includes('CLEAR_ALL')) {
      await Cloud.clearAll();
      Outbox.remove('CLEAR_ALL');
    }

    const cloudDays  = await Cloud.fetchDays();
    const everSynced = localStorage.getItem(SYNCED_FLAG) === '1';
    const pending    = Outbox.load().filter(x => x !== 'CLEAR_ALL');

    // Fusión determinista:
    // · La nube manda para los días que conoce.
    // · Días sólo locales: si nunca hubo sincronización → migración (se suben);
    //   si ya hubo → fueron borrados en otro dispositivo (se descartan).
    // · Cambios pendientes de la bandeja de salida: SIEMPRE gana lo local
    //   (incluye ediciones hechas mientras se cargaba la nube).
    const merged = { ...cloudDays };
    const toPush = [];

    if (!everSynced) {
      let migrated = 0;
      for (const [dk, rec] of Object.entries(state.days)) {
        if (!(dk in cloudDays)) { merged[dk] = rec; toPush.push(dk); migrated++; }
      }
      if (migrated > 0) showToast('☁️ Datos importados a la nube');
    }
    for (const dk of pending) {
      if (state.days[dk]) merged[dk] = state.days[dk];
      else delete merged[dk];
      toPush.push(dk);
    }

    state.days = merged;
    localStorage.setItem(SYNCED_FLAG, '1');
    saveState();   // localStorage queda como caché de lo sincronizado
    renderAll();
    for (const dk of new Set(toPush)) syncDayToCloud(dk);
} catch (err) {
  console.error('========== CLOUD INIT FAILED ==========');
  console.error('Error completo:', err);

  if (err instanceof Error) {
    console.error('Mensaje:', err.message);
    console.error('Stack:', err.stack);
  }

  try {
    console.error('JSON:', JSON.stringify(err, null, 2));
  } catch (_) {}

  console.error('Supabase URL:', SUPABASE_URL);
  console.error(
    'Anon key:',
    SUPABASE_ANON_KEY
      ? `${SUPABASE_ANON_KEY.substring(0, 20)}...`
      : 'NO DEFINIDA'
  );

  showToast('⚠️ No se pudo conectar con la nube; usando datos locales');
}
}
initCloud();
