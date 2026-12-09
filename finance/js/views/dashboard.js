// Главный экран. Задача — за 10–20 секунд показать состояние компании.

import { html, raw, statCard, sectionTitle, rowItem, emptyState, money, openForm, toast } from '../ui.js';
import { getState, byId } from '../store.js';
import * as store from '../store.js';
import { dashboardTotals, periodTotals, notifications, barterTotals, foundersSummary } from '../calc.js';
import { heroBlock } from './hero.js';
import { openOperation } from '../operation.js';
import { openDrawSheet } from './founders.js';
import { rangeFor, today, formatDate, monthLabel, monthKey, addDays, addMonths, monthStart, monthEnd, monthKeysBetween, daysUntil } from '../dates.js';
import { categoryLabel } from '../model.js';
import * as forms from '../forms.js';
import { refresh } from '../refresh.js';
import { go } from '../router.js';
import { quickAction, ICONS } from '../icons.js';
import { MODERN_UI } from '../brand.js';
import { formatUsdRate } from '../money.js';
import { avatar } from '../photo.js';

const PERIODS = [
  { value: 'today', label: 'Сегодня' },
  { value: 'week', label: 'Неделя' },
  { value: 'month', label: 'Месяц' },
  { value: 'half', label: '6 месяцев' },
  { value: 'year', label: 'Год' },
  { value: 'custom', label: 'Период' },
];

// В обновлённом виде — короткий переключатель, как в банковских приложениях.
// Полгода остаются в «Отчётах».
const MODERN_PERIODS = [
  { value: 'today', label: 'День' },
  { value: 'week', label: 'Неделя' },
  { value: 'month', label: 'Месяц' },
  { value: 'year', label: 'Год' },
  { value: 'custom', label: 'Период' },
];

// Выбранный период переживает перерисовку экрана.
const periodState = { preset: 'month', from: null, to: null };

export function currentRange() {
  if (periodState.preset === 'custom' && periodState.from && periodState.to) {
    return { from: periodState.from, to: periodState.to, label: `${formatDate(periodState.from, { short: true })} — ${formatDate(periodState.to, { short: true })}` };
  }
  const range = rangeFor(periodState.preset, today());
  if (periodState.preset === 'month') range.label = monthLabel(monthKey(today()));
  return range;
}

function recentOperations(state, limit = 8) {
  const incomes = state.incomes.map((item) => ({
    kind: 'income',
    id: item.id,
    date: item.date,
    title: byId('projects', item.projectId)?.name || byId('clients', item.clientId)?.name || 'Прочий доход',
    subtitle: item.comment || '',
    base: item.base,
    photo: byId('clients', item.clientId || byId('projects', item.projectId)?.clientId)?.photo,
  }));
  const expenses = state.expenses.map((item) => ({
    kind: 'expense',
    id: item.id,
    date: item.date,
    title: categoryLabel(item.category, state.settings),
    subtitle: item.comment || byId('projects', item.projectId)?.name || '',
    base: item.base,
    photo: byId('employees', item.employeeId)?.photo,
  }));
  // Коллеги взяли себе или студия вернула им долг — деньги ушли из кассы.
  // «Оплатил из своих» сюда не попадает: он уже виден как расход студии.
  // Вклад, которым учредитель оплатил расход, тоже уже виден как расход;
  // вклад деньгами в кассу показываем отдельной строкой.
  const draws = (state.draws || [])
    .filter((item) => (item.kind || 'draw') !== 'spend' && !(item.kind === 'invest' && item.expenseId))
    .map((item) => {
      const founder = byId('founders', item.founderId);
      const name = founder?.name || 'Коллега';
      const kind = item.kind || 'draw';
      return {
        kind: 'draw',
        id: item.id,
        date: item.date,
        title: kind === 'repay' ? `${name} забрал вложенное` : kind === 'invest' ? `${name} вложил в студию` : `${name} взял себе`,
        subtitle: item.comment || '',
        base: item.base,
        investment: kind === 'invest',
        photo: founder?.photo,
      };
    });
  return [...incomes, ...expenses, ...draws]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id)))
    .slice(0, limit);
}

// ------------------------------------------------ обновлённый вид главной

// Приветствие по времени суток и имени того, кто вошёл.
function greeting() {
  const name = store.getUser()?.name || '';
  if (!name) return null;
  const hour = new Date().getHours();
  const hello = hour < 5 ? 'Доброй ночи,' : hour < 12 ? 'Доброе утро,' : hour < 18 ? 'Добрый день,' : 'Добрый вечер,';
  return { hello, name };
}

// Главная цифра карточки: «осталось в студии», если учредители брали,
// вкладывали или забирали вложенное, иначе — прибыль. Сравнение и график
// считают ту же величину, что показана крупно.
function showsLeft(totals) {
  return totals.drawBase > 0 || totals.investBase > 0 || totals.repayBase > 0;
}
function shownValue(totals, left) {
  return left ? totals.leftBase : totals.profitBase;
}

// Прошлый период такой же длины — для сравнения «▲ 12% к прошлому месяцу».
function previousRange(range) {
  const preset = periodState.preset;
  const now = today();
  if (preset === 'today') {
    const day = addDays(range.from, -1);
    return { from: day, to: day, text: 'ко вчера' };
  }
  if (preset === 'week') return { from: addDays(range.from, -7), to: addDays(range.to, -7), text: 'к прошлой неделе' };
  if (preset === 'month') return { ...rangeFor('month', addDays(range.from, -1)), text: 'к прошлому месяцу' };
  if (preset === 'year') return { ...rangeFor('year', addMonths(now, -12)), text: 'к прошлому году' };
  if (preset === 'half') return { ...rangeFor('half', addMonths(now, -6)), text: 'к прошлому полугодию' };
  const length = daysUntil(range.to, range.from) + 1;
  return { from: addDays(range.from, -length), to: addDays(range.from, -1), text: 'к прошлому периоду' };
}

// Текущий период обычно ещё не закончился: сравниваем с тем же
// отрезком прошлого (1–9 декабря с 1–9 ноября), а не со всем месяцем.
function deltaHtml(state, range, totals, left) {
  const now = today();
  if (range.from > now) return '';
  const prev = previousRange(range);
  const passed = daysUntil(range.to < now ? range.to : now, range.from);
  const cut = addDays(prev.from, passed);
  const prevTo = cut < prev.to ? cut : prev.to;
  const before = shownValue(periodTotals(state, prev.from, prevTo), left);
  const current = shownValue(totals, left);
  if (!(before > 0.5)) return '';
  const percent = Math.round(((current - before) / before) * 100);
  if (!Number.isFinite(percent) || Math.abs(percent) > 999) return '';
  const tone = percent > 0 ? 'up' : percent < 0 ? 'down' : 'flat';
  const mark = percent > 0 ? '▲' : percent < 0 ? '▼' : '●';
  const value = percent === 0 ? 'без изменений' : `${Math.abs(percent)}%`;
  return html`<span class="hero__delta hero__delta--${raw(tone)}">${mark} ${value} ${prev.text}</span>`;
}

// Накопленный итог по дням (до двух месяцев) или по месяцам — линия
// показывает, как росла главная цифра за период. Будущие дни не рисуем.
function chartHtml(state, range, left) {
  const now = today();
  const end = range.to < now ? range.to : now;
  if (end < range.from) return '';
  const buckets = [];
  if (daysUntil(end, range.from) <= 62) {
    for (let day = range.from; day <= end; day = addDays(day, 1)) buckets.push([day, day]);
  } else {
    for (const key of monthKeysBetween(monthKey(range.from), monthKey(end))) {
      const from = monthStart(`${key}-01`);
      const to = monthEnd(`${key}-01`);
      buckets.push([from < range.from ? range.from : from, to > end ? end : to]);
    }
  }
  if (buckets.length < 2) return '';
  let total = 0;
  const values = buckets.map(([from, to]) => {
    total += shownValue(periodTotals(state, from, to), left);
    return total;
  });
  if (values.every((value) => Math.abs(value) < 0.005)) return '';

  const width = 300;
  const height = 64;
  const pad = 4;
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const span = max - min || 1;
  const points = values.map((value, index) => [
    (index / (values.length - 1)) * width,
    pad + ((max - value) / span) * (height - pad * 2),
  ]);
  // Плавная линия через все точки (сплайн Катмулла — Рома).
  let line = `M${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] || points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] || p2;
    // Опорные точки не выходят за рамку графика, чтобы линия не вылезала.
    const fit = (y) => Math.min(height, Math.max(0, y));
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, fit(p1[1] + (p2[1] - p0[1]) / 6)];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, fit(p2[1] - (p3[1] - p1[1]) / 6)];
    line += ` C${c1[0].toFixed(1)} ${c1[1].toFixed(1)} ${c2[0].toFixed(1)} ${c2[1].toFixed(1)} ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  const area = `${line} L${width} ${height} L0 ${height} Z`;
  return `<svg class="hero__chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="heroFill" x1="0" x2="0" y1="0" y2="1">
      <stop offset="0" stop-color="currentColor" stop-opacity=".32"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/>
    </linearGradient></defs>
    <path d="${area}" fill="url(#heroFill)"/>
    <path d="${line}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

function openCustomPeriod() {
  const range = currentRange();
  openForm({
    title: 'Произвольный период',
    viewerOk: true,
    fields: [
      { name: 'from', label: 'С какой даты', type: 'date', required: true, value: range.from },
      { name: 'to', label: 'По какую дату', type: 'date', required: true, value: range.to },
    ],
    submitLabel: 'Показать',
    onSubmit: (values) => {
      if (values.from > values.to) {
        toast('Начало периода позже конца', 'danger');
        return false;
      }
      periodState.preset = 'custom';
      periodState.from = values.from;
      periodState.to = values.to;
      refresh();
      return true;
    },
  });
}

export default function dashboard() {
  const state = getState();
  const range = currentRange();
  const totals = dashboardTotals(state, range.from, range.to);
  const alerts = notifications(state).filter((item) => item.tone === 'danger').slice(0, 2);
  const recent = recentOperations(state);
  const barters = barterTotals(state);
  const partners = foundersSummary(state);
  const left = showsLeft(totals);
  // Полгода выбирали в прежнем виде — в коротком переключателе их нет,
  // поэтому подсвечиваем «Период», чтобы было видно, что выбрано не обычное.
  const periodList = MODERN_UI ? MODERN_PERIODS : PERIODS;
  const activePeriod = periodList.some((item) => item.value === periodState.preset) ? periodState.preset : 'custom';
  const heroExtra = MODERN_UI
    ? { deltaHtml: deltaHtml(state, range, totals, left), chartHtml: chartHtml(state, range, left) }
    : {};

  const body = html`
    <div class="chips ${raw(MODERN_UI ? 'chips--segmented' : '')}" data-period>
      ${raw(periodList.map((item) => html`
        <button type="button" class="chip ${raw(item.value === activePeriod ? 'is-active' : '')}"
          data-value="${item.value}">${item.label}</button>`).join(''))}
    </div>

    <!-- Курс на виду: по нему пересчитываются все суммы, введённые в сомони. -->
    <div class="rate-bar ${raw(store.canEdit() ? '' : 'rate-bar--static')}" data-rate>
      <span class="rate-bar__label">Курс НБТ</span>
      <b class="rate-bar__value">${formatUsdRate(state.settings.usdRate)}</b>
      <span class="rate-bar__note">${state.settings.usdRateDate
        ? `на ${formatDate(state.settings.usdRateDate, { short: true })}`
        : 'введён вручную'}</span>
    </div>

    ${raw(heroBlock(totals, range.label, partners.owedBase, heroExtra))}

    <div class="stats">
      ${raw(MODERN_UI ? html`
        <a class="stat stat--good" href="#/payments/get">
          <span class="stat__icon">${raw(ICONS.income)}</span>
          <span class="stat__label">Ожидаем получить</span>
          <strong class="stat__value">${money(totals.toReceiveBase)}</strong>
          <span class="stat__hint">Долг клиентов</span>
        </a>
        <a class="stat stat--warn" href="#/payments/pay">
          <span class="stat__icon">${raw(ICONS.expense)}</span>
          <span class="stat__label">К выплате</span>
          <strong class="stat__value">${money(totals.toPayBase)}</strong>
          <span class="stat__hint">${totals.lockedPayBase > 0 ? `Ещё ${money(totals.lockedPayBase)} ждёт клиента` : 'Готово к выплате'}</span>
        </a>` : html`
      ${raw(statCard({
        label: 'Ожидается получить',
        value: money(totals.toReceiveBase),
        hint: 'Долг клиентов',
        tone: 'good',
        href: '#/payments/get',
      }))}
      ${raw(statCard({
        label: 'Ожидается выплатить',
        value: money(totals.toPayBase),
        hint: totals.lockedPayBase > 0 ? `Ещё ${money(totals.lockedPayBase)} ждёт клиента` : 'Готово к выплате',
        tone: 'warn',
        href: '#/payments/pay',
      }))}`)}
    </div>

    ${barters.leftBase > 0 ? raw(html`
      <a class="row card card--flat" href="#/barters">
        <div class="row__main">
          <span class="row__title">Взаиморасчёты</span>
          <span class="row__subtitle">квартиры и машины в счёт работ</span>
        </div>
        <div class="row__side">
          <span class="row__amount warn">${money(barters.leftBase)}</span>
          <span class="row__meta">осталось отработать</span>
        </div>
      </a>`) : ''}

    ${partners.rows.length ? raw(html`
      <a class="row card card--flat" href="#/founders">
        <div class="row__main">
          <span class="row__title">Вложения учредителей</span>
          <span class="row__subtitle">${partners.investedBase > 0
            ? 'кто сколько вложил и сколько студия должна'
            : 'записать, кто сколько вложил своих денег'}</span>
        </div>
        <div class="row__side">
          <span class="row__amount ${raw(partners.owedBase > 0 ? 'danger' : '')}">${money(partners.owedBase)}</span>
          <span class="row__meta">студия должна</span>
        </div>
      </a>`) : ''}

    ${alerts.length ? raw(html`
      <div class="card card--flat">
        ${raw(sectionTitle('Требует внимания'))}
        <div class="list">
          ${raw(alerts.map((item) => rowItem({
            title: item.title,
            subtitle: item.text,
            amount: item.amountBase ? money(item.amountBase) : '',
            amountTone: 'danger',
            href: item.href,
          })).join(''))}
        </div>
      </div>`) : ''}

    <div class="quick ${raw(MODERN_UI ? 'quick--row' : '')}">
      ${raw(quickAction({ act: 'income', icon: 'income', label: MODERN_UI ? 'Приход' : 'Добавить приход', tone: 'good', index: 0 }))}
      ${raw(quickAction({ act: 'expense', icon: 'expense', label: MODERN_UI ? 'Расход' : 'Добавить расход', tone: 'danger', index: 1 }))}
      ${raw(quickAction({ act: 'project', icon: 'project', label: MODERN_UI ? 'Проект' : 'Создать проект', index: 2 }))}
      ${raw(quickAction({ act: 'employee', icon: 'employee', label: MODERN_UI ? 'Сотрудник' : 'Добавить сотрудника', index: 3 }))}
    </div>

    <div class="card card--flat">
      ${raw(sectionTitle('Последние операции', '<a href="#/finance">Все</a>'))}
      ${recent.length ? raw(html`<div class="list">${raw(recent.map((item) => html`
        <button class="row" data-recent="${item.kind}" data-id="${item.id}" style="width:100%;text-align:left">
          ${raw(MODERN_UI ? avatar({ name: item.title, photo: item.photo, tone: item.kind === 'income' || item.investment ? 'good' : item.kind === 'draw' ? 'info' : 'danger' }) : '')}
          <div class="row__main">
            <span class="row__title">${item.title}</span>
            ${item.subtitle ? raw(html`<span class="row__subtitle">${item.subtitle}</span>`) : ''}
          </div>
          <div class="row__side">
            <span class="row__amount ${raw(item.kind === 'income' || item.investment ? 'good' : 'danger')}">${raw(item.kind === 'income' || item.investment ? '+' : '−')}${money(item.base)}</span>
            <span class="row__meta">${formatDate(item.date, { short: true, withYear: false })}</span>
          </div>
        </button>`).join(''))}</div>`)
      : raw(emptyState('Операций пока нет. Начните с прихода или расхода.'))}
    </div>`;

  return {
    title: 'Главная',
    subtitle: '',
    greeting: MODERN_UI ? greeting() : null,
    body,
    mount(root) {
      root.querySelector('[data-period]').addEventListener('click', (event) => {
        const button = event.target.closest('.chip');
        if (!button) return;
        if (button.dataset.value === 'custom') {
          openCustomPeriod();
          return;
        }
        periodState.preset = button.dataset.value;
        refresh();
      });
      // Нажатие на строку курса просит сервер сходить на сайт НБТ за свежим.
      // Курс видят все. Обновить его с сайта НБТ может только тот,
      // у кого есть право вносить изменения.
      root.querySelector('[data-rate]').onclick = async (event) => {
        if (!store.canEdit()) return;
        const bar = event.currentTarget;
        if (bar.dataset.busy) return;
        bar.dataset.busy = '1';
        bar.classList.add('is-busy');
        const result = await store.refreshUsdRate();
        delete bar.dataset.busy;
        bar.classList.remove('is-busy');
        if (!result.ok) toast(result.error || 'Сайт НБТ не ответил', 'danger');
        refresh();
      };
      // Любую операцию можно открыть прямо отсюда — исправить или удалить.
      root.querySelectorAll('[data-recent]').forEach((button) => {
        button.onclick = () => {
          const { recent: kind, id } = button.dataset;
          if (kind === 'draw') openDrawSheet(id);
          else openOperation(kind, id);
        };
      });
      root.querySelector('[data-act="income"]').onclick = () => forms.openIncomeForm({}, refresh);
      root.querySelector('[data-act="expense"]').onclick = () => forms.openExpenseForm({}, refresh);
      root.querySelector('[data-act="project"]').onclick = () => forms.openProjectForm(null, (project) => {
        go(`#/projects/${project.id}`);
      });
      root.querySelector('[data-act="employee"]').onclick = () => forms.openEmployeeForm(null, refresh);
    },
  };
}
