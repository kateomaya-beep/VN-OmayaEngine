import { expect, it } from 'vitest';
import { matchLorebook } from '../src/ai/lorebookEngine';

const e = (id: string, ...keys: string[]) => ({ id, title: id, keys, content: '', alwaysActive: false, priority: 0 });
const hit = (text: string, ...keys: string[]) => matchLorebook([e('x', ...keys)], text).length === 1;

it('ключ находит слово в падежах', () => {
  expect(hit('Они жили в Академии магии.', 'Академия')).toBe(true);
  expect(hit('Он увидел Микасу.', 'Микаса')).toBe(true);
  expect(hit('Орден Серебряного Рассвета', 'орден серебряный рассвет')).toBe(false);
});
it('короткие имена на -а/-я находятся в падежах', () => {
  for (const f of ['Мира', 'Мире', 'Миру', 'Мирой', 'Миры']) expect(hit(`Вижу ${f}.`, 'Мира')).toBe(true);
  for (const f of ['Кати', 'Катю', 'Катей']) expect(hit(`Вижу ${f}.`, 'Катя')).toBe(true);
  expect(hit('мирный договор', 'Мира')).toBe(false);
  expect(hit('аннотация', 'Анна')).toBe(false);
});
it('короткий ключ не цепляет чужие слова', () => {
  expect(hit('левый берег', 'Леви')).toBe(false);
  expect(hit('concatenate', 'cat')).toBe(false);
});
it('ключ /регэксп/ работает, битый — не роняет ход', () => {
  expect(hit('Серебряного Рассвета', '/серебрян\\S+ рассвет/i')).toBe(true);
  expect(hit('текст', '/(/')).toBe(false);
});
