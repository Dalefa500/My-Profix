// Фотографии клиентов, сотрудников и коллег на кружках-аватарах.
// Фото уменьшается прямо в телефоне (квадрат 320×320, JPEG), уходит на
// сервер отдельным файлом, а в запись попадает только его имя (поле photo).

import * as store from './store.js';
import { html, raw, toast, confirmDialog } from './ui.js';
import { MODERN_UI } from './brand.js';
import { ICONS } from './icons.js';

const SIZE = 320;

export function photoUrl(id) {
  return /^[a-f0-9]{24}$/.test(String(id || '')) ? `/api/photos/${id}` : '';
}

export function initials(text) {
  const words = String(text || '').replace(/[«»"'()]/g, ' ').split(/[\s,·—-]+/).filter(Boolean);
  const letters = words.slice(0, 2).map((word) => word[0]).join('');
  return (letters || '•').toUpperCase();
}

// Кружок с фото, а если фото нет — с первыми буквами имени.
export function avatar({ name, photo, tone = 'neutral', size = '' }) {
  const url = photoUrl(photo);
  const classes = `avatar avatar--${tone}${size ? ` avatar--${size}` : ''}${url ? ' avatar--photo' : ''}`;
  return url
    ? html`<span class="${raw(classes)}"><img src="${url}" alt="" loading="lazy" decoding="async"></span>`
    : html`<span class="${raw(classes)}">${initials(name)}</span>`;
}

// Аватар для строки списка — только в обновлённом виде.
export function rowAvatar(entity, tone = 'neutral') {
  return MODERN_UI && entity ? avatar({ name: entity.name, photo: entity.photo, tone }) : '';
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Не удалось открыть фото')); };
    image.src = url;
  });
}

// Вырезает середину снимка квадратом и уменьшает до SIZE×SIZE.
async function shrink(file) {
  const image = await loadImage(file);
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  if (!side) throw new Error('Не удалось открыть фото');
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, SIZE, SIZE);
  context.drawImage(
    image,
    (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side,
    0, 0, SIZE, SIZE,
  );
  return canvas.toDataURL('image/jpeg', 0.86);
}

function chooseFile() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.style.display = 'none';
    input.onchange = () => {
      resolve(input.files?.[0] || null);
      input.remove();
    };
    document.body.append(input);
    input.click();
  });
}

// Выбрать фото с телефона и поставить его записи.
export async function pickPhoto(collection, id, onDone) {
  const file = await chooseFile();
  if (!file) return;
  try {
    const image = await shrink(file);
    const photo = await store.uploadPhoto(image);
    store.patch(collection, id, { photo });
    toast('Фото сохранено', 'good');
    onDone?.();
  } catch (error) {
    toast(error.code ? error.message : 'Не удалось загрузить фото. Проверьте интернет.', 'danger');
  }
}

export async function removePhoto(collection, id, onDone) {
  const ok = await confirmDialog('Убрать фото?', { confirmLabel: 'Убрать' });
  if (!ok) return;
  store.patch(collection, id, {}, ['photo']);
  onDone?.();
}

// Большой аватар в шапке карточки: нажатие — выбрать фото.
export function profileAvatar(entity, tone = 'neutral') {
  if (!MODERN_UI) return '';
  const editable = store.canEdit();
  const inner = avatar({ name: entity.name, photo: entity.photo, tone, size: 'lg' });
  return editable
    ? html`<button type="button" class="profile-photo" data-photo-pick aria-label="Выбрать фото">${raw(inner)}<span class="profile-photo__badge">${raw(ICONS.camera)}</span></button>`
    : html`<span class="profile-photo">${raw(inner)}</span>`;
}

// Кнопки для карточки: «Фото» и, если оно есть, «Убрать фото».
export function photoButtons(entity) {
  if (!MODERN_UI || !store.canEdit()) return '';
  return entity.photo
    ? '<button class="btn btn--sm btn--ghost" data-photo-remove>Убрать фото</button>'
    : '';
}

export function bindPhoto(root, collection, entity, onDone) {
  root.querySelector('[data-photo-pick]')?.addEventListener('click', () => pickPhoto(collection, entity.id, onDone));
  root.querySelector('[data-photo-remove]')?.addEventListener('click', () => removePhoto(collection, entity.id, onDone));
}
