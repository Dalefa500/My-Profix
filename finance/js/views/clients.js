// Клиенты: список с суммами договоров и задолженностью.

import { html, raw, money, emptyState, searchBar, plural } from '../ui.js';
import { getState } from '../store.js';
import { clientFinance, barterTotals } from '../calc.js';
import * as forms from '../forms.js';
import { refresh } from '../refresh.js';
import { rowAvatar } from '../photo.js';

const filters = { query: '' };

export default function clients() {
  const state = getState();
  const query = filters.query.trim().toLowerCase();
  const visible = state.clients.filter((client) => !query
    || [client.name, client.phone, client.email].filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(query)));

  const rows = visible.map((client) => {
    const finance = clientFinance(state, client.id);
    return html`
      <a class="row" href="#/clients/${client.id}">
        ${raw(rowAvatar(client, 'good'))}
        <div class="row__main">
          <span class="row__title">${client.name}</span>
          <span class="row__subtitle">${plural(finance.projects.length, 'проект', 'проекта', 'проектов')}${client.phone ? ` · ${client.phone}` : ''}</span>
        </div>
        <div class="row__side">
          <span class="row__amount">${money(finance.contractBase)}</span>
          <span class="row__meta ${raw(finance.toReceiveBase > 0 ? 'danger-text' : 'good-text')}">
            ${finance.toReceiveBase > 0 ? `Долг ${money(finance.toReceiveBase)}` : (finance.projects.length ? 'Оплачено' : 'Нет проектов')}</span>
        </div>
      </a>`;
  }).join('');

  const barters = barterTotals(state);
  const openBarters = barters.rows.filter((row) => !row.done).length;

  const body = html`
    <!-- Вход во взаиморасчёты — на виду, а не в глубине карточки клиента. -->
    <a class="row card card--flat" href="#/barters">
      <div class="row__main">
        <span class="row__title">Взаиморасчёты</span>
        <span class="row__subtitle">${barters.rows.length
          ? `${openBarters} в работе · квартиры и машины в счёт работ`
          : 'Клиент рассчитался квартирой или машиной — записывать здесь'}</span>
      </div>
      <div class="row__side">
        ${barters.leftBase > 0 ? raw(html`<span class="row__amount warn">${money(barters.leftBase)}</span>
          <span class="row__meta">осталось отработать</span>`) : raw('<span class="row__meta">›</span>')}
      </div>
    </a>

    ${raw(searchBar({ value: filters.query, placeholder: 'Поиск клиента' }))}
    <div class="card card--flat">
      ${visible.length ? raw(html`<div class="list">${raw(rows)}</div>`)
        : raw(emptyState('Клиентов не найдено', '<button class="btn btn--primary btn--sm" data-act="add">Добавить клиента</button>'))}
    </div>
    ${visible.length ? raw(html`<button class="btn btn--primary btn--block" data-act="add">Добавить клиента</button>`) : ''}`;

  return {
    title: 'Клиенты',
    subtitle: `${state.clients.length} всего`,
    back: '#/',
    body,
    mount(root) {
      root.querySelector('[data-search]')?.addEventListener('input', (event) => {
        filters.query = event.target.value;
        refresh();
      });
      root.querySelector('[data-act="add"]').onclick = () => forms.openClientForm(null, refresh);
    },
  };
}
